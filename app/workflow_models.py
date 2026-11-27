# -*- coding: utf-8 -*-
"""模型文件名占位符 → 本机实际文件名。

为什么要有这一层：
  仓库里的工作流是公开的，不能带个人模型命名（可能是私有微调、也可能触发托管平台的内容政策）。
  所以工作流文件里只写占位符，真实文件名放在 `.env`（不入库），加载时透明替换。

替换时机：
  `workflows.load()` 读工作流、`workflows._load_spec()` 读契约，两处都过一遍，
  保证 `locked` 校验比较的是替换后的同一份值。

没配置时占位符原样保留：浏览画布、排节点、存盘都正常，只有真正提交生成任务时
ComfyUI 会报「模型不存在」——这是有意为之，避免公开仓库分发私有模型线索。
"""
from __future__ import annotations

import difflib
import json
import re
from pathlib import Path
from typing import Any

from . import config

# 占位符 -> 配置名（实际环境变量是 SIMPLE_<name>）。只列常用三项，其余用 SIMPLE_MODEL_MAP。
PLACEHOLDERS: dict[str, str] = {
    "h3-base-model.safetensors": "MODEL_H3_UNET",
    "h3-single-unit-model.safetensors": "MODEL_H3_UNET_SINGLE",
    "h3-text-encoder.safetensors": "MODEL_H3_TEXT_ENCODER",
}
# placeholderize_workflows.py 生成的安全占位符也统一叫 model-*。后续新增模型时沿用这个
# 约定，就能被「提交前占位符必须映射」检查发现；否则漏配会一路到 ComfyUI 才报错。
GENERATED_PLACEHOLDER_RX = re.compile(
    r"^model-[A-Za-z0-9-]+\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx)$", re.I)


def is_placeholder(value: Any) -> bool:
    value = str(value or "")
    return value in PLACEHOLDERS or bool(GENERATED_PLACEHOLDER_RX.fullmatch(value))


def _clean(value: Any) -> str:
    return str(value or "").strip()


_DEFAULT_CACHE: dict[str, Any] = {"path": "", "mtime": -1.0, "data": None}


def _default_file() -> "object":
    return Path(config.WORKFLOW_DIR) / "_spec" / "model_map.default.json"


def defaults() -> dict[str, dict]:
    """随包默认映射（`_spec/model_map.default.json`）：{占位符: {file, role, title}}。

    为什么要有这份：安装版里 `.env` 不带（那是「这台机器」的配置，不能随包发），
    于是每个占位符都没人解——用户第一次点生成就撞「占位符没有映射到真实文件名」，
    还找不到该改哪个文件。这份表把**公开权重**的默认名字写进包里，装完能直接跑；
    本机命名不同的人再用 `.env` 的 `SIMPLE_MODEL_MAP` 覆盖（`.env` 优先级更高）。

    只读不写、坏文件当没有：它是模板数据的一部分，不该让服务起不来。
    按 mtime 缓存——冻结版升级会覆写它，缓存要能跟着变。
    """
    path = _default_file()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    cache = _DEFAULT_CACHE
    if cache["path"] == str(path) and cache["mtime"] == mtime and cache["data"] is not None:
        return cache["data"]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    entries = raw.get("entries") if isinstance(raw, dict) else None
    table: dict[str, dict] = {}
    if isinstance(entries, dict):
        for placeholder, item in entries.items():
            if not isinstance(item, dict):
                continue
            file = _clean(item.get("file"))
            if not file:
                continue
            table[str(placeholder)] = {
                "file": file,
                "role": _clean(item.get("role")),
                "title": _clean(item.get("title")),
            }
    cache.update({"path": str(path), "mtime": mtime, "data": table})
    return table


def mapping() -> dict[str, str]:
    """当前生效的占位符映射。

    优先级从低到高：随包默认表 → `SIMPLE_MODEL_*` 单项 → `SIMPLE_MODEL_MAP`。
    后者是「这台机器」的真实命名，必须能盖掉默认值——否则同一个占位符在
    两处指向不同文件时，用户改了 `.env` 却不生效。
    """
    table: dict[str, str] = {placeholder: item["file"]
                             for placeholder, item in defaults().items() if item.get("file")}
    for placeholder, key in PLACEHOLDERS.items():
        real = _clean(config.env(key))
        if real:
            table[placeholder] = real
    raw = _clean(config.env("MODEL_MAP"))
    if raw:
        try:
            extra = json.loads(raw)
        except json.JSONDecodeError:
            extra = None
        if isinstance(extra, dict):
            for placeholder, real in extra.items():
                real = _clean(real)
                if real:
                    table[str(placeholder)] = real
    return table


def title_of(placeholder: str) -> str:
    """占位符的人话名（默认表里有 title 就用它，报错时比文件名好懂）。"""
    item = defaults().get(placeholder) or {}
    return _clean(item.get("title")) or placeholder


def endpoint_mapping(endpoint_id: str) -> dict[str, str]:
    """端点专属改名表（data/model_maps.json）。没配过的端点返回空表。

    为什么单独一份：`.env` 里那张表描述的是「本机这批文件叫什么」，接到云端
    ComfyUI 时那台机器是另一套预制模型。一份表只能伺候一台机器，换端点就得改
    `.env` 重启 —— 端点表让两台机器各存各的名字。
    """
    if not endpoint_id:
        return {}
    from . import model_maps  # 延迟导入：只读 .env 的路径不该被数据层拖慢

    return model_maps.table(endpoint_id)


def current_endpoint_id() -> str:
    """任务线程当前选中的执行端点；没选中（走的全局闸门）返回空串。"""
    from . import comfy  # 延迟导入，理由同 unknown_models

    return str((comfy.current_target() or {}).get("endpoint_id") or "")


def relocalize(value: Any, endpoint_id: str = "",
               table: dict[str, str] | None = None) -> Any:
    """把「已按全局表换成本机名」的工作流，再换到某个端点认的名字。

    `workflows.load()` 已经用全局表把占位符换成了本机真实文件名，所以这里要反过来：
    本机名 → 占位符 → 端点表。端点表里直接写了本机名的（跨机器改名）先命中——
    工作流里本来就有两种写法，占位符和裸文件名混着用。
    """
    extra = endpoint_mapping(endpoint_id)
    if not extra:
        return value
    table = mapping() if table is None else table
    back = {real: placeholder for placeholder, real in table.items()}
    cache: dict[str, str] = {}

    def one(text: str) -> str:
        hit = cache.get(text)
        if hit is not None:
            return hit
        out = text
        if text in extra:
            out = extra[text]
        else:
            placeholder = back.get(text)
            if placeholder and placeholder in extra:
                out = extra[placeholder]
        cache[text] = out
        return out

    def walk(node: Any) -> Any:
        if isinstance(node, str):
            return one(node)
        if isinstance(node, list):
            return [walk(item) for item in node]
        if isinstance(node, dict):
            return {key: walk(item) for key, item in node.items()}
        return node

    return walk(value)


def _leaf(text: str) -> str:
    """模型名的末段（不分大小写）：`Moss\\x.safetensors` 与 `Moss/x` 都取 `x`。"""
    return str(text or "").replace("\\", "/").split("/")[-1].lower()


def normalize_to_pool(value: Any, pool: set[str] | None = None,
                      table: dict[str, str] | None = None) -> tuple[Any, list[dict]]:
    """把模型路径改写成**当前执行端**认的那一种写法，返回 (新结构, 改写记录)。

    为什么需要：工作流的模型名带子目录时是本机写法 `Moss\\KOOK-...safetensors`，
    而跑在 Linux 上的 ComfyUI（云端镜像）只认 `Moss/KOOK-...` —— 反斜杠在 Linux
    里不是分隔符，是一个普通字符，于是整串比对失败，用户看到的是「文件名 ComfyUI
    不认」。反过来也成立：本机 pool 给的是 `\\` 时，提交 `/` 写法一样过不去。

    为什么用「按 pool 反查」而不是「判断远端就换分隔符」：池子里混着两种偏差 ——
    分隔符不同，子目录层数也不同（`Qwen\\qwen3vl_32b...` 在云端是裸的
    `qwen3vl_32b...`，因为文件就放在 text_encoders 根）。按末段名去池子里找唯一
    命中，一次把两种偏差都修掉，而且不需要知道对面是什么系统。

    只在**末段名唯一命中**时改写：池子里有两个同名文件时宁可不动 —— 猜错目录比
    保持原样更糟（原来至少报错，猜错会静默跑另一个模型）。拿不到 pool 就原样返回，
    和 ensure_known 的「查不了不等于配错」保持一致。
    """
    from . import comfy  # 延迟导入，理由同 unknown_models
    if pool is None:
        # 这一步只是「锦上添花」的对齐：读不到清单就原样交下去，交给 ensure_known
        # 按它自己的口径判。不捕 Exception 的话，一次 object_info 异常就会让整个
        # 生成任务在提交前挂掉——本可以照常跑的工作流也不跑了。
        try:
            pool = comfy.file_options()
        except Exception as exc:  # noqa: BLE001
            from . import diag
            diag.note("normalize_to_pool", exc)
            return value, []
    if table is None:
        table = mapping()
    if not pool:
        return value, []
    exts = comfy.MODEL_EXTS

    by_leaf: dict[str, list[str]] = {}
    for item in pool:
        by_leaf.setdefault(_leaf(item), []).append(item)
    back = reverse(table)
    cache: dict[str, str] = {}
    changes: list[dict] = []

    def one(text: str) -> str:
        hit = cache.get(text)
        if hit is not None:
            return hit
        out = text
        if text not in pool:
            cands = by_leaf.get(_leaf(text)) or []
            if len(cands) == 1:
                out = cands[0]
                changes.append({"from": text, "to": out,
                                "placeholder": back.get(text, "")})
        cache[text] = out
        return out

    def walk(node: Any) -> Any:
        if isinstance(node, str):
            return one(node) if node.lower().endswith(exts) else node
        if isinstance(node, list):
            return [walk(item) for item in node]
        if isinstance(node, dict):
            return {key: walk(item) for key, item in node.items()}
        return node

    return walk(value), changes


def unresolved(value: Any, table: dict[str, str] | None = None) -> list[str]:
    """返回仍未被映射的占位符（用于提交前给出明确错误，而不是等 ComfyUI 报 Value not in list）。"""
    table = mapping() if table is None else table
    found: set[str] = set()

    def walk(node: Any) -> None:
        if isinstance(node, str):
            if is_placeholder(node) and node not in table:
                found.add(node)
        elif isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            for item in node.values():
                walk(item)

    walk(value)
    return sorted(found)


def hint(placeholders: list[str]) -> str:
    """把占位符列表变成「该配哪些环境变量」的一句话。"""
    keys = ["SIMPLE_" + PLACEHOLDERS.get(item, "MODEL_MAP") for item in placeholders]
    return "、".join(dict.fromkeys(keys))


class MissingModelMapping(RuntimeError):
    """占位符没配映射就提交了：与其让 ComfyUI 回一句 Value not in list，不如提前说清楚。"""


def ensure_resolved(value: Any) -> None:
    """占位符在默认表 + 本机表里都查不到时，报一条能照着做的错。

    报错要回答三个问题，少一个用户就得猜：缺的是什么（人话名）、该把配置写进
    哪个文件（安装版里仓库根的 `.env` 根本不存在）、照抄什么格式。所以附一段
    可以直接粘进 `.env` 的 JSON 片段，键就是缺的那几个占位符。
    """
    pending = unresolved(value)
    if not pending:
        return
    lines = []
    for item in pending:
        title = title_of(item)
        lines.append(item if title == item else "%s（%s）" % (item, title))
    snippet = json.dumps({item: "<ComfyUI 里的真实文件名>" for item in pending},
                         ensure_ascii=False)
    raise MissingModelMapping(
        "工作流里的模型占位符没有映射到真实文件名：" + "、".join(lines)
        + "。随包默认表（workflows/_spec/model_map.default.json）里没有这几个，"
        + "说明它们不是默认模板用的那一批。把下面这段写进 "
        + str(config.env_file())
        + " 的 SIMPLE_MODEL_MAP= 后面（一行，等号后直接跟 JSON），保存后重启服务：\n"
        + snippet
        + "\n也可以跑 python scripts/check_model_map.py 看这台机器上到底有哪些文件。"
    )


class ModelFileMissing(RuntimeError):
    """映射过去的文件名 ComfyUI 不认：占位符检查全绿，但跑起来必报 Value not in list。"""


class NodeMissing(RuntimeError):
    """工作流声明的节点当前执行端没装：模型名全绿，提交过去照样跑不通。"""


def reverse(table: dict[str, str] | None = None) -> dict[str, str]:
    """真实文件名 → 占位符。报错时要说清「是 .env 里哪一条配错了」。"""
    table = mapping() if table is None else table
    return {real: placeholder for placeholder, real in table.items()}


def _family(value: str) -> str:
    """文件名家族：krea2_turbo_int8 → krea2，qwen3vl_4b_fp8 → qwen3vl。

    只用来收窄「最接近的是」的候选：云端只有 H3 时，全池子做相似度会把
    `krea2_turbo` 指到 `minimax_h3_ref2va` 上 —— 那是假线索，比不说更糟。
    """
    leaf = str(value or "").replace("\\", "/").split("/")[-1].lower()
    stem = leaf.rsplit(".", 1)[0]
    return stem.split("_")[0].split("-")[0]


def unknown_models(value: Any, pool: set[str] | None = None,
                   table: dict[str, str] | None = None) -> list[dict]:
    """workflow 里「看着是模型文件、但 ComfyUI 不认」的值，带最近的候选名。

    pool 为空表示没拿到 ComfyUI 清单：这时候返回空列表 —— 查不了不等于配错了，
    不能因为一次 object_info 超时就让所有生成失败。
    """
    if not pool:
        return []
    from . import comfy  # 延迟导入：comfy 会加载 httpx 与渠道插件，别拖慢纯读取路径

    back = reverse(table)
    found: list[dict] = []
    seen: set[str] = set()

    def walk(node: Any) -> None:
        if isinstance(node, str):
            if not node.lower().endswith(comfy.MODEL_EXTS) or node in seen:
                return
            seen.add(node)
            if node in pool:
                return
            leaf = node.replace("\\", "/").split("/")[-1]
            near = [item for item in pool
                    if item.replace("\\", "/").split("/")[-1] == leaf]
            if not near:
                import difflib
                fam = _family(node)
                kin = [item for item in pool if _family(item) == fam]
                ext = node.lower().rsplit(".", 1)[-1]
                same = [item for item in kin if item.lower().rsplit(".", 1)[-1] == ext]
                near = difflib.get_close_matches(node, same or kin, n=1, cutoff=0.6)
            found.append({"value": node, "placeholder": back.get(node, ""),
                          "hint": near[0] if near else ""})
        elif isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            for item in node.values():
                walk(item)

    walk(value)
    return found


def ensure_known(value: Any, endpoint_id: str = "",
                 table: dict[str, str] | None = None) -> None:
    """提交前把「映射写错」拦在这里，别让用户去读 ComfyUI 的 Value not in list。

    `endpoint_id` 非空表示这次提交走的是某个具体执行端：报错要把端点说出来，
    并区分「名字配错」和「这台机器压根没装」——后者改 `.env` 永远修不好。
    """
    if not config.MODEL_GUARD:
        return
    from . import comfy  # 延迟导入，理由同 unknown_models

    try:
        pool = comfy.file_options()
    except comfy.ComfyError:
        return  # 读不到清单就跳过校验：不能因为查不了就不让生成
    if not pool:
        return
    table = mapping() if table is None else table
    bad = unknown_models(value, pool, table)
    if not bad:
        return
    lines = []
    for item in bad:
        line = item["value"]
        if item["placeholder"]:
            line = "%s（.env 里 %s）" % (line, item["placeholder"])
        if item["hint"]:
            line += "，最接近的是 %s" % item["hint"]
        lines.append(line)
    tail = ("改 %s 的 SIMPLE_MODEL_MAP 后重启服务；"
            "也可以跑 python scripts/check_model_map.py 一次看全部对不上的条目。"
            % config.env_file())
    base = str((comfy.current_target() or {}).get("base") or "")
    if endpoint_id:
        # 有端点表却还漏，说明这条没配；没配端点表就当整台机器都没装这些模型
        tail = ("这台执行端（%s）的候选清单只有 %d 个模型文件。"
                "如果它本来就装着别的版本，在 data/model_maps.json 里给端点 %s 配同义名；"
                "如果是云端官方镜像，它可能根本没装这些模型——改名字不会让文件长出来，"
                "换回装了模型的那台，或者把模型传到云端数据盘。"
                "体检：python scripts/check_model_map.py --endpoint %s"
                % (base or endpoint_id, len(pool), endpoint_id, endpoint_id))
    raise ModelFileMissing(
        "工作流里的模型文件名 ComfyUI 不认（改了名、漏了子目录、或复制时编码坏了）："
        + "；".join(lines)
        + "。" + tail
    )


def ensure_nodes(value: Any, endpoint_id: str = "") -> None:
    """提交前按当前执行端的节点表核对工作流用到的 class_type。

    和 ensure_known 一样是「查得到才拦」：object_info 拿不到就跳过，不能因为
    一次网络超时就判节点缺失。区别是它按 class_type 核对，模型改名不影响结果。
    """
    if not config.NODE_GUARD:
        return
    from . import comfy  # 延迟导入，理由同 unknown_models

    try:
        info = comfy.object_info()
    except comfy.ComfyError:
        return
    if not info:
        return

    wanted: set[str] = set()

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            name = node.get("class_type")
            if isinstance(name, str) and name.strip():
                wanted.add(name.strip())
            for item in node.values():
                walk(item)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(value)
    missing = sorted(wanted - set(info))
    if not missing:
        return
    base = str((comfy.current_target() or {}).get("base") or "")
    if endpoint_id:
        where = "执行端 %s（%s）" % (endpoint_id, base or "地址未知")
        remedy = ("这台执行端的节点表只有 %d 个节点。装齐节点包后重启 ComfyUI；"
                  "如果是云端官方镜像，它可能根本没装这些自定义节点——"
                  "换回装了的机器，或把节点包装到云端。"
                  "可用 /object_info 看它认得哪些节点。" % len(info))
    else:
        where = "本机 ComfyUI"
        remedy = ("本机 /object_info 里没有这些节点，装齐对应节点包后重启 ComfyUI，"
                  "或换一条不依赖它们的工作流。核对入口：python run.py --check")
    raise NodeMissing(
        "工作流用到的节点在%s没装：%s。%s"
        % (where, "、".join(missing[:8]) + (" 等 %d 个" % len(missing) if len(missing) > 8 else ""),
           remedy)
    )


def localize(value: Any, table: dict[str, str] | None = None) -> Any:
    """递归把字符串值里的占位符换成真实文件名；未配置时原样返回。"""
    table = mapping() if table is None else table
    if not table:
        return value
    if isinstance(value, str):
        return table.get(value, value)
    if isinstance(value, list):
        return [localize(item, table) for item in value]
    if isinstance(value, dict):
        return {key: localize(item, table) for key, item in value.items()}
    return value
