# -*- coding: utf-8 -*-
"""渠道插件包规范：manifest 契约、内置执行端声明、zip 安全检查与流式解包。

只放纯定义与纯校验，不碰注册表状态（状态在 ``channel_plugins.py``）。
包内不携带可执行代码：插件是数据，协议驱动全部由仓库内的可审计模块提供。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
import zipfile
from pathlib import Path
from typing import Any

from . import config, diag, http_guard, node_spec, param_std, plugin_registry, transfer
# 错误类型、命名正则、地址归一化、内置 id 下沉到叶子模块（app/plugin_base.py）：执行契约
# 与 v2 规则都要它们，而这几位互相依赖。名字照旧从这里导出，老调用方不用改。
from .plugin_base import (BUILTIN_IDS, ENV_RE, ID_RE, REGISTRY_VERSION,  # noqa: F401 - 对外沿用
                          PluginError, normalize_base)
# v2 的纯规则（app/plugin_v2_rules.py）：注册密钥那一半在 plugin_v2，它反过来依赖本模块。
from .plugin_v2_rules import (BACKEND_KEYS, MANIFEST_VERSIONS, brief, check_entries,
                              validate as v2_validate)

FORMAT = "storyboard-channel-plugin"
CONFIG_FORMAT = FORMAT + "-config"
VERSION = REGISTRY_VERSION  # 注册表 / 导出配置的格式版本；manifest 版本见 plugin_v2.MANIFEST_VERSIONS
FEATURE = "channel-plugins"
MANIFEST = "manifest.json"
SETTINGS_FILE = "settings.json"
# .html / .js 只对 manifest.version=2 开放（见 plugin_v2.check_entries）
ALLOWED_EXT = {".json", ".md", ".txt", ".svg", ".png", ".css", ".html", ".js"}
MAX_ENTRIES = 64
MAX_UNCOMPRESSED = 16 * 1024 * 1024
MAX_MANIFEST = 256 * 1024
MAX_RATIO = 200
PROTOCOLS = {"comfyui", "rest"}
CAPABILITIES = {"image", "video", "audio", "text"}
SETTING_TYPES = {"url", "text", "number", "select", "bool"}
KEY_RE = re.compile(r"^[a-z_][a-z0-9_]{0,39}$")
VENDOR_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{0,63}$")
VENDOR_OP_RE = re.compile(r"^[a-z][a-z0-9]*(?:\.[a-z0-9*_-]+){0,3}$")
VENDOR_USES = {"generate", "chat"}
VENDOR_KINDS = {"text", "image", "audio", "video"}
VENDOR_BILLING = {"free", "credits", "unknown"}
# 云端型号的素材桶：和请求体 `{{refs.images}}` / 画布上传区是同一组名字。
# 单数（`image`）或自造桶名装得进来但运行时静默不生效，一律在装包时拒。
VENDOR_BUCKETS = ("images", "videos", "audios")
VENDOR_BUCKET_KEYS = ("max", "slots", "label")
VENDOR_BUCKET_MAX = {"images": 64, "videos": 10, "audios": 10}


def _setting(key: str, label: str, kind: str, **kw: Any) -> dict:
    return {"key": key, "label": label, "type": kind, **kw}


_BASE_SETTINGS = [
    _setting("base", "接口地址", "url", required=True),
    _setting("token_env", "Token 环境变量名", "text", hint="只填变量名，值写在 .env，不落盘"),
    _setting("timeout", "超时（秒）", "number", default=20),
]

_BUILTIN: dict[str, dict] = {
    "builtin.comfyui": {
        "name": "本机 ComfyUI", "protocol": "comfyui",
        "capabilities": ["image", "video", "audio", "text"],
        "description": "直连 ComfyUI 原生 REST 端点：上传素材、提交工作流、轮询历史并下载产物。",
        "settings": _BASE_SETTINGS,
        "checks": [{"name": "执行端在线", "protocol": "comfyui", "endpoint": "/system_stats"}],
        "inject": {"models": False, "workflows": False, "group": "本机"},
    },
    "builtin.rest": {
        "name": "通用 REST 模型", "protocol": "rest",
        "capabilities": ["image", "video", "audio", "text"],
        "description": "按模板映射请求/响应，把外部 REST 模型接入统一任务表（同步返回或异步 taskId 轮询）。",
        "settings": _BASE_SETTINGS,
        "checks": [{"name": "主机可达", "protocol": "rest", "endpoint": "/"}],
        "inject": {"models": True, "workflows": False, "group": "外部 API"},
    },
}


def dir_of(pid: str) -> Path:
    return config.PLUGIN_DIR / pid


def settings_path(pid: str) -> Path:
    if pid in BUILTIN_IDS:
        return config.DATA_DIR / "channel_settings" / f"{pid}.json"
    return dir_of(pid) / SETTINGS_FILE


def _validate_settings(rows: Any) -> list[dict]:
    if not isinstance(rows, list) or len(rows) > 20:
        raise PluginError("settings 必须是数组，且不超过 20 项")
    out, seen = [], set()
    for row in rows:
        if not isinstance(row, dict):
            raise PluginError("settings 每一项必须是对象")
        key, kind = str(row.get("key") or "").strip(), str(row.get("type") or "text").lower()
        if not KEY_RE.match(key) or key in seen:
            raise PluginError(f"settings 的 key 不合法或重复：{key[:40]}")
        if kind not in SETTING_TYPES:
            raise PluginError(f"settings[{key}] 的 type 只能是 url/text/number/select/bool")
        seen.add(key)
        out.append({"key": key, "label": str(row.get("label") or key)[:60], "type": kind,
                    "required": bool(row.get("required")), "default": row.get("default"),
                    "hint": str(row.get("hint") or "")[:200],
                    "options": row.get("options") if isinstance(row.get("options"), list) else []})
    return out


def _validate_checks(rows: Any) -> list[dict]:
    if not isinstance(rows, list) or len(rows) > 8:
        raise PluginError("checks 必须是数组，且不超过 8 项")
    out = []
    for row in rows:
        if not isinstance(row, dict) or str(row.get("protocol") or "") not in PROTOCOLS:
            raise PluginError("checks 里的 protocol 必须是 comfyui / rest")
        endpoint = str(row.get("endpoint") or "/")
        if not endpoint.startswith("/") or ".." in endpoint or len(endpoint) > 120:
            raise PluginError("checks 里的 endpoint 必须是以 / 开头的站内路径")
        out.append({"name": str(row.get("name") or "连接检查")[:60],
                    "protocol": str(row["protocol"]), "endpoint": endpoint})
    return out


def _validate_nodes(rows: Any, namespace: str) -> list[dict]:
    """插件可以自带画布节点类型（manifest.nodes）。命名空间锁死在 appid 下：

    第三方接入与内置类型用同一套描述（见 app/node_spec.py），差别只有 id 前缀——
    插件声明 `image` 这类内置 id 会被拒，避免插件改写主程序语义。
    """
    if rows is None:
        return []

    if not isinstance(rows, list) or len(rows) > 40:
        raise PluginError("nodes 必须是数组，且不超过 40 项")
    out = []
    for row in rows:
        try:
            out.append(node_spec.validate(row, namespace=namespace))
        except node_spec.NodeSpecError as exc:
            raise PluginError(f"节点类型 {str(row.get('id') or '')[:40]} 不合规：{exc.message}") from exc
    return out


def _validate_models(mf: dict) -> None:
    rows = mf.get("models") or []
    if not isinstance(rows, list) or len(rows) > 40:
        raise PluginError("models 必须是数组，且不超过 40 项")
    if not rows or mf.get("protocol") != "rest":
        return
    from . import external_api
    for row in rows:
        try:
            external_api.validate({"model": row})
        except external_api.ExternalError as exc:
            raise PluginError(f"模型 {str(row.get('id') or '')[:40]} 配置有误：{exc}") from exc


def _validate_vendor(raw: Any) -> list[dict]:
    """插件可以自带厂商预设（形状与 `workflows/_spec/vendors.json` 的一条相同）。

    这就是「传上来就能用」的关键一段：装完插件，新建连接时厂商下拉里直接有这家，
    站点 / 鉴权 / 候选型号 / 用哪份契约全在包里，用户只填 Key。

    允许给数组：一个包里带几家（同一家中转的国内站 / 国际站是两个 id 时更清楚）。
    校验复用 `vendor_catalog.clean_vendor`——**不另写一套**：两套校验器的表现是
    「包装上了，但厂商下拉里没有它」，而两边都不报错。
    """
    if raw is None:
        return []
    from . import vendor_catalog

    rows = raw if isinstance(raw, list) else [raw]
    if len(rows) > 8:
        raise PluginError("vendor_preset 最多 8 条")
    out: list[dict] = []
    for item in rows:
        vendor, error = vendor_catalog.clean_vendor(item)
        if vendor is None:
            raise PluginError(f"vendor_preset 不合法：{error}")
        out.append(vendor)
    return out


def _validate_inputs(raw: Any, mid: str) -> dict:
    """型号的素材槽声明：桶名与字段都必须是约定的那几个。

    以前只校验「是对象」——`image` 少个 s、`max_ref` 拼错这类笔误装得进来，运行时
    静默不生效：界面上传位不出现，用户以为模型不支持参考图。云端型号的约定是
    `images` / `videos` / `audios`，每桶只写 `max`（能吃几张）与 `slots`（真实槽名，
    云端通常是空数组，由动作补 max）。
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise PluginError(f"模型 {mid} 的 inputs 必须是对象")
    out: dict = {}
    for bucket, decl in raw.items():
        name = str(bucket or "").strip()
        if name not in VENDOR_BUCKETS:
            raise PluginError(
                f"模型 {mid} 的 inputs.{name} 不认识；只能用 "
                f"{' / '.join(VENDOR_BUCKETS)}（云端型号按素材类别分桶，单数键会静默失效）")
        if not isinstance(decl, dict):
            raise PluginError(f"模型 {mid} 的 inputs.{name} 必须是对象")
        unknown = [str(key) for key in decl if str(key) not in VENDOR_BUCKET_KEYS]
        if unknown:
            raise PluginError(
                f"模型 {mid} 的 inputs.{name} 有未知字段：{', '.join(unknown[:4])}；"
                f"只能写 {' / '.join(VENDOR_BUCKET_KEYS)}")
        row: dict = {}
        if "max" in decl:
            try:
                value = int(decl.get("max"))
            except (TypeError, ValueError):
                raise PluginError(f"模型 {mid} 的 inputs.{name}.max 必须是整数") from None
            high = VENDOR_BUCKET_MAX.get(name, 64)
            if not (0 <= value <= high):
                raise PluginError(f"模型 {mid} 的 inputs.{name}.max 必须在 0–{high} 之间")
            row["max"] = value
        if "slots" in decl:
            slots = decl.get("slots")
            if not isinstance(slots, list) or len(slots) > 16 \
                    or any(not str(item).strip() for item in slots):
                raise PluginError(f"模型 {mid} 的 inputs.{name}.slots 必须是非空字符串数组")
            row["slots"] = [str(item) for item in slots]
        if decl.get("label"):
            row["label"] = str(decl.get("label"))[:40]
        out[name] = row
    return out


def _foreign_facet(kind: str, name: str) -> tuple[str, str]:
    """这个名字是**别的**产物类别的标准参数吗？返回 `(facet, 那个类别)`。

    `param_std.facet_of(kind, name)` 只认「本类别」的标准面：图片类别里没有 `duration`，
    所以图片型号写 `duration` 会被当成私有开关（要么报缺 label，要么挂个中文名混过去）。
    按视频模板批量登记的型号正是这样漏进来的，得反查另外两个类别才说得清。
    """
    from . import param_std

    for other in ("image", "video", "audio"):
        if other == kind:
            continue
        facet = param_std.facet_of(other, name)
        if facet:
            return str(facet.get("id") or ""), other
    return "", ""


def _check_param_scene(kind: str, names: Any, mid: str) -> None:
    """能力错配：按视频模板批量登记的型号最典型（图片型号挂时长、音频型号挂比例）。

    只拦方向明确的那几条，不做「场景白名单」——视频型号带 `negative_prompt`
    （Kling 这类真支持）是合理的，拦了反而逼作者造假声明。
    """
    bad: list[str] = []
    for name in names:
        if str(name) == "resolution":
            continue                     # 虚拟尺寸：一个值装比例 × 档位，跨类别都有
        fid, other = _foreign_facet(kind, str(name))
        if not fid:
            continue                     # 私有开关 / 本类别的标准参数
        if kind == "image" and fid == "duration":
            bad.append(f"{name}（图片模型没有时长）")
        elif kind in ("audio", "text") and fid in ("ratio", "tier", "size"):
            bad.append(f"{name}（{kind} 模型没有画幅/清晰度，这是 {other} 的参数）")
    if bad:
        raise PluginError(
            f"模型 {mid} 的参数与产物类别不符：{'、'.join(bad[:3])}；"
            f"照抄了别的产物的模板时，删掉这些参数而不是改个名字")


def _validate_contracts(raw: Any, base: str = "", protocol: str = "rest",
                        strict: bool = True) -> dict[str, dict]:
    """插件自带的接口契约（五段式协议 + 参数声明）。

    协议整份校验直接调 `model_protocol.validate()`：同源、禁密钥占位、付费不重试
    这些红线一条都不放宽。`base` 传厂商预设的第一个站点，这样插件用
    `pathMode=origin` 时也能当场验出「发去别的域名」。
    """
    if raw is None:
        return {}
    from . import model_protocol

    if not isinstance(raw, dict) or len(raw) > 24:
        raise PluginError("contracts 必须是对象，且不超过 24 条")
    if protocol != "rest":
        raise PluginError("contracts 描述的是 REST 接口，此时 manifest.protocol 必须是 rest")
    out: dict[str, dict] = {}
    for name, entry in raw.items():
        key = str(name or "").strip()
        if not ID_RE.match(key):
            raise PluginError(f"contracts 的名字只能用小写字母/数字/._-：{key[:40]}")
        if not isinstance(entry, dict):
            raise PluginError(f"contracts.{key} 必须是对象")
        cap = str(entry.get("capability") or "").strip().lower()
        if cap and cap not in CAPABILITIES:
            raise PluginError(f"contracts.{key}.capability 只能是 image / video / audio / text")
        try:
            proto = model_protocol.validate(entry.get("protocol"), base=base)
            # 参数先过标准面（`param_standard.json`）：中文名、控件类型、档位选项由
            # 标准提供，插件只能收窄；私有开关必须自带 label。装得进来就是标准的，
            # 运行期不再二次加工——否则同一个旋钮在每个入口长得都不一样。
            params = model_protocol.clean_params(
                param_std.apply(cap, entry.get("params"), where=f"contracts.{key}.params",
                                strict=strict),
                where=f"contracts.{key}.params")
        except (model_protocol.ProtocolError, ValueError) as exc:
            raise PluginError(f"接口契约 {key} 不合法：{exc}") from exc
        out[key] = {"label": str(entry.get("label") or key)[:60],
                    "capability": cap,
                    "updated": str(entry.get("updated") or "")[:16],
                    "protocol": proto, "params": params}
    return out


def _validate_vendor_models(raw: Any, contracts: dict[str, dict],
                            strict: bool = True) -> list[dict]:
    """厂商剖面 v1 的模型目录条目：声明用途 / 能力 / 契约，不写后端代码。"""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 40:
        raise PluginError("models 必须是数组，且不超过 40 项")
    from . import model_protocol

    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            raise PluginError("models 每一项必须是对象")
        mid = str(item.get("id") or "").strip()
        if not VENDOR_ID_RE.match(mid):
            raise PluginError(f"模型 id 不合法：{mid[:60]}")
        uses = item.get("uses") or []
        kinds = item.get("kinds") or []
        outputs = item.get("outputs") or kinds
        for label, rows, vocab in (("uses", uses, VENDOR_USES),
                                   ("kinds", kinds, VENDOR_KINDS),
                                   ("outputs", outputs, VENDOR_KINDS)):
            if not isinstance(rows, list) or not rows or not {str(x) for x in rows} <= vocab:
                raise PluginError(f"模型 {mid} 的 {label} 不合法")
        if [str(x) for x in uses] == ["chat"] and [str(x) for x in kinds] != ["text"]:
            raise PluginError(f"模型 {mid} 是 chat 用途，kinds 只能是 text")
        caps = item.get("capabilities") or {}
        if not isinstance(caps, dict):
            raise PluginError(f"模型 {mid} 的 capabilities 必须是对象")
        ops = caps.get("ops") or []
        from . import ops as ops_def
        if not isinstance(ops, list) or len(ops) > 16 or \
                any(not VENDOR_OP_RE.match(str(op)) for op in ops):
            raise PluginError(f"模型 {mid} 的 capabilities.ops 不合法")
        # 动作名必须是词表里的（`ops.OPS`）：只校验形状的话，`image.i2i` / `video.multi`
        # 这种自造词能装进包、运行时被静默丢掉，界面上就退回「按分类推导」的文生图 /
        # 文生视频——装包成功但模式全错，是最难查的一类（2026-12-10 方舟 / zzai 实测）。
        unknown_ops = [str(op) for op in ops if str(op).strip().lower() not in ops_def.OPS]
        if unknown_ops:
            raise PluginError(
                f"模型 {mid} 用了不认识的动作：{', '.join(unknown_ops[:4])}；"
                f"可用：{', '.join(ops_def.OPS)}")
        # 参考上限随动作一起落盘：同一批「参考生图 / 参考生视频」型号之间唯一真实的
        # 差别就是能吃几张参考素材，丢了它界面上只能显示一个笼统的模式。
        caps_out: dict = {"ops": [str(op).strip().lower() for op in ops]}
        for key, high in (("maxImageReferences", 64), ("maxVideoReferences", 10),
                          ("maxAudioReferences", 10)):
            if key not in caps:
                continue
            try:
                value = int(caps.get(key))
            except (TypeError, ValueError):
                raise PluginError(f"模型 {mid} 的 {key} 必须是整数") from None
            if not (0 <= value <= high):
                raise PluginError(f"模型 {mid} 的 {key} 必须在 0–{high} 之间")
            caps_out[key] = value
        inputs = _validate_inputs(item.get("inputs"), mid)
        contract = str(item.get("contract") or "").strip()
        if contract and contract not in contracts:
            raise PluginError(f"模型 {mid} 引用了不存在的契约：{contract[:40]}")
        try:
            # 型号层的参数按它的主用途过标准面；中文名/档位表从它所用契约继承，
            # 型号只写差异（一条型号一用途；多用途的差异写进契约层）。
            root = contracts.get(contract) or {}
            merged = {**(root.get("params") or {}), **(item.get("params") or {})}
            if strict:
                # 先判能力错配：图片型号挂 `duration` 会先被当成「私有开关缺 label」，
                # 报错指向改名字，而作者真正该做的是删掉这行。
                _check_param_scene(str(kinds[0]), merged, mid)
            params = model_protocol.clean_params(
                param_std.apply(str(kinds[0]), item.get("params") or {},
                                where=f"models[{mid}].params",
                                base=root.get("params") or {},
                                strict=strict),
                where=f"models[{mid}].params")
        except ValueError as exc:
            raise PluginError(f"模型 {mid} 的 params 不合法：{exc}") from exc
        billing = str(item.get("billing") or "unknown").lower()
        if billing not in VENDOR_BILLING:
            raise PluginError(f"模型 {mid} 的 billing 只能是 free / credits / unknown")
        try:
            estimate = http_guard.normalize_cost(
                item.get("cost_estimate") or item.get("estimate"))
        except ValueError as exc:
            raise PluginError(f"模型 {mid} 的 cost_estimate 不合法：{exc}") from exc
        # 排序口径由插件声明：`tier` 是作者对这个型号档位的一句话判断，
        # `family` 是「同一型号的不同动作」，推荐位靠它去重。两者都没有时
        # 目录按价格排、推荐位跳过它——不在后端按型号名猜（新厂商不用改代码）。
        from . import catalog_rank
        tier = str(item.get("tier") or "").strip().lower()
        if tier and tier not in catalog_rank.TIERS:
            raise PluginError(
                f"模型 {mid} 的 tier 只能是 {' / '.join(catalog_rank.TIERS)}")
        family = str(item.get("family") or "").strip()[:40]
        # 上下文窗口也由插件声明：厂商文档里写着，主代码不该维护一张型号名表
        # （上游目录肯给就用上游的，插件声明是它没有时的来源）。
        try:
            window = int(item.get("context_window") or 0)
        except (TypeError, ValueError):
            raise PluginError(f"模型 {mid} 的 context_window 必须是正整数") from None
        if window < 0 or window > 10_000_000:
            raise PluginError(f"模型 {mid} 的 context_window 必须在 0~10000000 之间")
        out.append({"id": mid, "uses": [str(x) for x in uses],
                    "kinds": [str(x) for x in kinds],
                    "outputs": [str(x) for x in outputs],
                    "capabilities": caps_out,
                    # 型号自带的显示名：上游目录里的名字（GPT Image 2.6、Nano Banana 2.1）
                    # 比 id 好认得多。空着就让下游按 id 拼，不改既有观感。
                    "label": str(item.get("label") or "")[:60],
                    # 一句话说明（能干什么 + 参数 / 起价）：插件作者最清楚这个型号
                    # 与隔壁那个的区别，写在包里比界面按数据硬拼更准。
                    "description": str(item.get("description") or "")[:240],
                    "tier": tier, "family": family, "context_window": window,
                    "inputs": inputs, "params": params, "contract": contract,
                    "billing": billing, "cost_estimate": estimate,
                    "vendor": str(item.get("vendor") or "")[:60],
                    "vendor_label": str(item.get("vendor_label") or "")[:60]})
    return out


def _validate_vendor_apps(raw: Any, contracts: dict[str, dict]) -> list[dict]:
    """厂商剖面 v1 的 AI 应用声明：契约型或包内工作流型。"""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 24:
        raise PluginError("apps 必须是数组，且不超过 24 项")
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            raise PluginError("apps 每一项必须是对象")
        aid = str(item.get("id") or "").strip()
        if not ID_RE.match(aid):
            raise PluginError(f"应用 id 不合法：{aid[:40]}")
        kind = str(item.get("type") or "").strip().lower()
        if kind not in ("contract", "workflow"):
            raise PluginError(f"应用 {aid} 的 type 只能是 contract / workflow")
        contract = str(item.get("contract") or "").strip()
        if contract and contract not in contracts:
            raise PluginError(f"应用 {aid} 引用了不存在的契约：{contract[:40]}")
        if kind == "contract" and not str(item.get("model_id") or "").strip():
            raise PluginError(f"契约型应用 {aid} 缺 model_id")
        if kind == "workflow":
            rel = str(item.get("workflow") or "")
            if not rel.startswith("config/workflows/") or ".." in rel:
                raise PluginError(f"应用 {aid} 的 workflow 必须是 config/workflows/ 下的相对路径")
        out.append({"id": aid, "type": kind, "model_id": str(item.get("model_id") or "")[:120],
                    "contract": contract, "workflow": str(item.get("workflow") or "")[:160],
                    "label": str(item.get("label") or aid)[:60]})
    return out


def validate_manifest(raw: Any, strict: bool = True) -> dict:
    """Fail-loud：写错一处就给能照着改的中文提示，绝不让坏配置静默落盘。

    v1 仍是纯声明式数据（拒绝 ui / script）；v2 允许包内纯前端资源，
    但拒绝任何后端入口字段，字段校验交给 ``plugin_v2.validate``。

    `strict=False` 只给「读已装好的包」用（`manifest_of`）：字段名那类可以改但不能
    替作者改的规矩（`ratio` → `aspect_ratio`、素材桶单数键）只在安装时拦，否则用户
    升级一次，旧包就变成「配置文件损坏」直接消失。

    严格口径只对 **version 2** 生效：v1 是早期的社区格式（连接导出也还是 v1），
    硬拦等于让存量包重装不上；v2 是当前文档教作者写的格式，必须一开始就标准。
    """
    if not isinstance(raw, dict):
        raise PluginError("manifest.json 必须是对象")
    if str(raw.get("format") or "") != FORMAT:
        raise PluginError(f"manifest.format 必须是 {FORMAT}")
    try:
        ver = int(raw.get("version") or 0)
    except (TypeError, ValueError) as exc:
        raise PluginError("manifest.version 必须是 1 或 2") from exc
    if ver not in MANIFEST_VERSIONS:
        raise PluginError("manifest.version 目前只支持 1 / 2")
    strict = bool(strict) and ver >= 2
    pid = str(raw.get("id") or "").strip()
    if not ID_RE.match(pid) or pid.startswith("builtin."):
        raise PluginError("id 只能用小写字母/数字/._-，且 builtin.* 是保留前缀")
    protocol = str(raw.get("protocol") or "")
    if protocol not in PROTOCOLS:
        raise PluginError("protocol 只能是 comfyui / rest")
    profile = str(raw.get("profile") or "").strip().lower()
    profile_version = 0
    if profile:
        if profile != "vendor":
            raise PluginError("profile 目前只支持 vendor（或留空）")
        if ver != 2:
            raise PluginError("vendor 剖面要求 manifest.version=2")
        if protocol != "rest":
            raise PluginError("vendor 插件的 protocol 必须是 rest")
        try:
            profile_version = int(raw.get("profile_version") or 0)
        except (TypeError, ValueError) as exc:
            raise PluginError("profile_version 必须是整数") from exc
        if profile_version != 1:
            raise PluginError("vendor 剖面目前只支持 profile_version=1")
    if ver == 1 and ("ui" in raw or "script" in raw):
        raise PluginError("v1 插件暂不支持前端脚本（ui / script）；请升到 version 2")
    if ver == 2:
        for key in BACKEND_KEYS:
            if key in raw:
                raise PluginError(f"v2 包不许声明后端入口 {key}；只允许纯前端资源")
    caps = raw.get("capabilities") or []
    if not isinstance(caps, list) or not set(caps) <= CAPABILITIES:
        raise PluginError("capabilities 只能是 image / video / audio / text")
    defaults = raw.get("defaults") if isinstance(raw.get("defaults"), dict) else {}
    if defaults.get("base"):
        normalize_base(defaults["base"])
    if defaults.get("token_env") and not ENV_RE.match(str(defaults["token_env"])):
        raise PluginError("defaults.token_env 只能是大写环境变量名")
    # 插件可以自带执行契约（多 URL / 并发 / 调度策略 / 四档超时）作初值。
    # 校验复用 exec_pool.normalize，包里写错照样 Fail-loud；运行期改的值落在
    # data/channel_execution/<pid>.json，升级插件包不会覆盖用户配置。
    execution: dict = {}
    if raw.get("execution") is not None:
        from . import exec_contract
        try:
            execution = exec_contract.normalize(raw.get("execution"))
        except exec_contract.ExecPoolError as exc:
            raise PluginError(f"manifest.execution 不合法：{exc}") from exc
    inject = raw.get("inject") if isinstance(raw.get("inject"), dict) else {}
    # 厂商预设先算：它的第一个站点是契约校验的 base（同源判定要用）。
    # 字段叫 vendor_preset 而不是 vendor：manifest.vendor 是包作者来源（builtin /
    # community），两者是两件事，同名会让「作者」被一个对象覆盖掉。
    vendor_presets = _validate_vendor(raw.get("vendor_preset"))
    if profile and not vendor_presets:
        raise PluginError("vendor 插件必须带 vendor_preset")
    vendor_base = str((((vendor_presets or [{}])[0].get("sites") or [{}])[0].get("base") or ""))
    contracts = _validate_contracts(raw.get("contracts"), base=vendor_base,
                                    protocol=protocol, strict=strict)
    vendor_models = _validate_vendor_models(raw.get("models"), contracts,
                                            strict=strict) if profile else []
    vendor_apps = _validate_vendor_apps(raw.get("apps"), contracts) if profile else []
    mf = {**raw, "id": pid, "version": ver, "protocol": protocol,
          "profile": profile, "profile_version": profile_version,
          "name": str(raw.get("name") or pid)[:60],
          "vendor": str(raw.get("vendor") or "community")[:40],
          "description": str(raw.get("description") or "")[:500],
          "capabilities": [c for c in caps if c in CAPABILITIES],
          "settings": _validate_settings(raw.get("settings") or []),
          "checks": _validate_checks(raw.get("checks") or []),
          "models": vendor_models if profile else (raw.get("models") or []),
          "vendor_models": vendor_models, "vendor_apps": vendor_apps,
          "nodes": _validate_nodes(raw.get("nodes"), str(raw.get("appid") or pid)),
          "inject": {"models": bool(inject.get("models")),
                     "workflows": bool(inject.get("workflows")),
                     "group": str(inject.get("group") or "未分类")[:40]},
          "contracts": contracts, "vendor_presets": vendor_presets,
          "defaults": defaults, "execution": execution}
    if not profile:
        _validate_models(mf)
    return v2_validate(mf, raw)


def builtin_manifest(pid: str) -> dict:
    spec = _BUILTIN[pid]
    return {**spec, "format": FORMAT, "version": VERSION, "id": pid,
            "vendor": "builtin", "models": [], "defaults": {},
            "contracts": {}, "vendor_presets": [], "builtin": True}


_MANIFEST_CACHE: dict[str, tuple[float, dict]] = {}


def manifest_of(pid: str) -> dict:
    """读插件目录里的 manifest；损坏只记一笔并回退成最小可用对象。

    按文件 mtime 缓存：list_plugins/resolve 在一次提交里会被调上百次
    （seed 上限逐节点查渠道），每次重读+全量校验 manifest 是秒级浪费。
    """
    if pid in BUILTIN_IDS:
        return builtin_manifest(pid)
    path = dir_of(pid) / MANIFEST
    try:
        stamp = path.stat().st_mtime
    except OSError:
        stamp = -1.0
    hit = _MANIFEST_CACHE.get(pid)
    if hit is not None and hit[0] == stamp:
        return hit[1]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        result = validate_manifest(raw, strict=False)
        _MANIFEST_CACHE[pid] = (stamp, result)
        return result
    except (OSError, ValueError, UnicodeDecodeError, PluginError) as exc:
        diag.note("plugin_spec.manifest", exc, pid)
        return {"format": FORMAT, "version": VERSION, "id": pid, "appid": pid, "name": pid,
                "protocol": "comfyui", "capabilities": [], "description": "配置文件损坏",
                "settings": [], "checks": [], "models": [], "vendor": "community",
                "nodes": [],
                "defaults": {}, "entry": "", "permissions": [], "registration": {},
                "contracts": {}, "vendor_presets": [],
                "layout": {"data": "data", "config": "user-config"}, "v2": False,
                "inject": {"models": False, "workflows": False, "group": "未分类"}}


def plugin_node_declarations() -> tuple[list[dict], list[dict], list[dict]]:
    """已启用插件在 `manifest.nodes` 里声明的节点类型（经 node_spec 校验）。

    返回 `(类型行, 问题, 警告)`。插件层任何异常都不该让画布打不开，所以整段兜底成
    一条问题。节点类型目录（node_spec）通过登记调用这里，见文件末尾那行。
    """
    rows: list[dict] = []
    problems: list[dict] = []
    warnings: list[dict] = []
    try:
        for rec in plugin_registry.read().get("plugins") or []:
            pid = str(rec.get("id") or "")
            if not pid or rec.get("removed") or not rec.get("enabled"):
                continue
            if pid in BUILTIN_IDS:
                continue
            manifest = manifest_of(pid)
            for decl in manifest.get("nodes") or []:
                try:
                    item = node_spec.validate(decl, namespace=str(manifest.get("appid") or pid))
                    item["source"] = f"plugin:{pid}"
                    rows.append(item)
                    for row in node_spec.lint(decl, item):
                        warnings.append({"source": item["source"], "id": item["id"], **row})
                except node_spec.NodeSpecError as exc:
                    problems.append({"source": f"plugin:{pid}",
                                     "id": str(decl.get("id") or "")[:64],
                                     "reason": exc.message})
    except Exception as exc:  # noqa: BLE001 - 插件层任何异常都不该让画布打不开
        problems.append({"source": "plugin", "reason": f"插件节点声明读取失败：{exc}"})
    return rows, problems, warnings


# 登记给节点类型目录（见 node_spec.register_declaration_source）：本模块已经依赖
# node_spec（校验声明要用它的 validate / lint），反过来让 node_spec import 本模块会成环。
node_spec.register_declaration_source(plugin_node_declarations)


def default_settings(pid: str, mf: dict) -> dict:
    out: dict = {}
    for row in mf.get("settings") or []:
        if row.get("default") is not None:
            out[row["key"]] = row["default"]
    if not out.get("base") and (mf.get("defaults") or {}).get("base"):
        out["base"] = normalize_base((mf.get("defaults") or {}).get("base"))
    # 任何 comfyui 协议插件没写地址时，都跟随 SIMPLE_COMFY_URL：
    # 随仓库分发的示例包因此开箱即用，不必把本机地址写死进 manifest。
    if not out.get("base") and mf.get("protocol") == "comfyui":
        out["base"] = config.COMFY_URL
    return out


# ---------------------------------------------------------------- zip 包

def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def safe_name(name: str) -> str:
    cleaned = transfer._safe_member(name)  # 复用全量 zip 导入的防穿越口径
    if not cleaned or re.match(r"^[A-Za-z]:", cleaned) or "\x00" in cleaned:
        raise PluginError(f"包内含不安全路径：{str(name)[:80]}")
    if os.path.splitext(cleaned)[1].lower() not in ALLOWED_EXT:
        raise PluginError(f"不允许的文件类型：{cleaned[:80]}")
    return cleaned


def inspect_zip(path: Path) -> tuple[dict, str, dict]:
    """只校验不落盘：给导入确认弹窗看的摘要，也挡住 zip 炸弹与路径穿越。"""
    if not zipfile.is_zipfile(path):
        raise PluginError("不是有效的 zip 包")
    size = path.stat().st_size
    if size > max(1, config.PLUGIN_MAX_ZIP_MB) * 1024 * 1024:
        raise PluginError(f"插件包超过 {config.PLUGIN_MAX_ZIP_MB} MB 上限")
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        if len(infos) > MAX_ENTRIES:
            raise PluginError("包内文件过多")
        if sum(int(i.file_size or 0) for i in infos) > MAX_UNCOMPRESSED:
            raise PluginError("包解压后体积超过限制")
        names = []
        for info in infos:
            if info.is_dir() or str(info.filename).endswith("/"):
                continue
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise PluginError("不支持符号链接")
            if int(info.file_size or 0) / max(1, int(info.compress_size or 1)) > MAX_RATIO:
                raise PluginError("压缩包压缩比异常，疑似 zip 炸弹")
            names.append(safe_name(info.filename))
        if MANIFEST not in names:
            raise PluginError("包里缺 manifest.json")
        hit = next(i for i in infos if transfer._safe_member(i.filename) == MANIFEST)
        if int(hit.file_size or 0) > MAX_MANIFEST:
            raise PluginError("manifest.json 过大")
        try:
            raw = json.loads(archive.read(hit).decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise PluginError(f"manifest.json 不是合法 JSON：{exc}") from exc
        mf = validate_manifest(raw)
    check_entries(names, mf)
    summary = {"id": mf["id"], "name": mf["name"], "version": mf["version"],
               "protocol": mf["protocol"], "capabilities": mf["capabilities"],
               "models": len(mf.get("models") or []), "files": len(names),
               "size_kb": round(size / 1024, 1), "sha256": sha256(path),
               "note": ("v2 包的前端资源会在沙箱中运行；请只安装你信任的来源。"
                        if mf.get("v2") else
                        "插件是声明式配置，本版本不会执行包内脚本；请只安装你信任的来源。")}
    # 厂商剖面 v1 的摘要：剖面名、厂商 id、契约数与目录条目数。导入预览要能一眼
    # 看出「这是一家厂商、带几份接口契约」，没有这几项就会和普通 rest 包分不清。
    if mf.get("profile"):
        summary["profile"] = str(mf["profile"])
        summary["vendor"] = str(((mf.get("vendor_presets") or [{}])[0].get("id") or ""))
        summary["contracts"] = len(mf.get("contracts") or {})
        summary["vendor_models"] = len(mf.get("vendor_models") or [])
    summary.update(brief(mf))
    return mf, summary["sha256"], summary


def unpack(path: Path) -> Path:
    incoming = config.PLUGIN_DIR / "_incoming" / uuid.uuid4().hex
    incoming.mkdir(parents=True, exist_ok=True)
    try:
        root = incoming.resolve()
        with zipfile.ZipFile(path) as archive:
            for info in archive.infolist():
                if info.is_dir() or str(info.filename).endswith("/"):
                    continue
                target = (root / safe_name(info.filename)).resolve()
                if root != target and root not in target.parents:
                    raise PluginError("路径越出插件目录")
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as source, open(target, "wb") as sink:
                    shutil.copyfileobj(source, sink)
        return incoming
    except Exception:
        shutil.rmtree(incoming, ignore_errors=True)
        raise
