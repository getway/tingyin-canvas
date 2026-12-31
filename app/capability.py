"""能力契约的读写口径：从条目里读/推导 ops，把目录型号转成可登记的模型声明。

三层分工（别混）：
- `ops.py`  —— 纯数据：动作与角色的定义。
- 本模块   —— 把「条目 / 目录型号 / 用户输入」换算成契约形状，并给出结构化问题。
- 调用方   —— gen_catalog 只负责挂字段，provider_store 只负责落盘。

设计约束：本模块不 import provider_store / gen_catalog（它们反向 import 本模块），
不读盘、不发请求，全部是纯函数，便于单测直接喂 dict。
"""
from __future__ import annotations

import re
from typing import Any, Iterable

from . import ops as ops_def

# 与 provider_store.ID_RE 同口径（这里再写一份是因为本模块不能反向 import 存储层）
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")
# 目录型号名里常见的中文标注（"原生API" / "国内版"），slug 时保留成有意义的尾缀
_ASCII = re.compile(r"[^a-z0-9._-]+")

# 目录名 → 产物分类。优先级：厂商/插件声明 > 上游端点类型 > 上游模态声明
# （`architecture.modality` 等）> 型号名启发 > 连接领域 > 策略分组。
# 2026-12-23 修订（任务E）：此前只认 `supported_endpoint_types`，没给端点的目录
# 整表同一个标签（视频/音频/对话全是 image 或全是 text），用户不逐行改下拉就
# 落盘错能力+错协议。模态是上游自己说的，必须认；型号名启发只认强语义 token
# （seedance / flux / tts / t2v 这类产物词），认不出仍走领域/分组兜底并标推导，
# 用户可在界面改。声明永远压过启发——启发只是没声明时的次优解。


def caps_of(row: dict) -> dict:
    """安全取 capabilities：老条目可能没有，也可能是别的类型，一律给 dict。"""
    value = row.get("capabilities") if isinstance(row, dict) else None
    return dict(value) if isinstance(value, dict) else {}


def _media_refs(row: dict) -> tuple[bool, bool]:
    """这条模型有没有图片参考槽、有没有末帧槽（用于在推导时补 i2v / flf2v）。"""
    has_image = False
    has_last = False
    inputs = row.get("inputs") if isinstance(row.get("inputs"), dict) else {}
    for bucket in ("images", "image"):
        decl = inputs.get(bucket)
        if not isinstance(decl, dict):
            continue
        if int(decl.get("max") or 0) > 0:
            has_image = True
        for slot in decl.get("slots") or []:
            if "last" in str(slot).lower() or "尾" in str(slot):
                has_last = True
    ref_slots = caps_of(row).get("ref_slots")
    if isinstance(ref_slots, dict) and int(ref_slots.get("image") or 0) > 0:
        has_image = True
    return has_image, has_last


def ops_of(row: dict) -> dict:
    """条目的动作清单。**用户声明的优先，推导的标 derived**，永不静默二选一。

    返回五件事，前端要全拿到才能既不骗人也不吓人：
    `ops` 生效清单 / `declared` 是否写明 / `unknown` 不认识的声明 / `reason` 推导依据 /
    `source` 这句结论从哪来（user 用户写的 / profile 内置画像 / contract 按契约推断 / derived）。
    """
    caps = caps_of(row)
    declared_raw = caps.get("ops")
    if declared_raw:
        known = ops_def.normalize(declared_raw)
        if known:
            return {"ops": known, "declared": True, "unknown": ops_def.unknown(declared_raw),
                    "reason": "declared",
                    "source": str(caps.get("ops_source") or "user")}
    has_image, has_last = _media_refs(row)
    derived = ops_def.derive(
        str(row.get("capability") or ""), str(row.get("purpose") or ""),
        has_image_ref=has_image, has_last_frame=has_last)
    return {"ops": derived, "declared": False, "unknown": ops_def.unknown(declared_raw),
            "reason": "derived" if derived else "unknown", "source": "derived"}


def role_specs(row: dict) -> dict[str, dict[str, Any]]:
    """当前声明动作需要的素材角色：`{role: {label, accept, required_by}}`。

    与 `capabilities.roles` 不是一回事——那个字段在既有条目里存的是「角色 → 槽名列表」
    （`tool_links` 按它找具体槽），这里的「角色 → 规格」是给界面判断「这一槽叫什么、
    这次要不要必填」。混用会让 tool_links 把 dict 当槽名列表读，所以单开一个字段。

    只有 `ops` 有值时才给：没声明也没推出来的条目（老模板）返回空，界面退回按
    inputs 的旧口径，不凭空长出一个「待编辑原图」。
    """
    info = ops_of(row)
    return ops_def.roles_of(info["ops"])


def attach(row: dict) -> dict:
    """给目录条目补 `ops` / `ops_declared` / `ops_source`。

    调用点只有一个（`gen_catalog.enrich`），这样四类来源（h3 / comfy / 云端厂商 /
    外部与登记）走到出口时形状一致，前端不用按来源分支。
    """
    info = ops_of(row)
    row["ops"] = info["ops"]
    row["ops_declared"] = info["declared"]
    row["ops_source"] = info["source"]
    if info["unknown"]:
        row["ops_unknown"] = info["unknown"]
    return row


def summarize(row: dict) -> dict:
    """模型卡片上的一行摘要：动作中文名 + 是否需要角色 + 是否推导来的。"""
    info = ops_of(row)
    names = [ops_def.label_of(name) for name in info["ops"]]
    return {
        "ops": info["ops"],
        "labels": names,
        "declared": info["declared"],
        "source": info["source"],
        "unknown": info["unknown"],
        "text": " / ".join(names) if names else "未声明动作",
    }


# ---------------------------------------------------------------- 目录型号 → 模型声明

def slug(name: str) -> str:
    """目录型号名 → 合法模型 id 尾段。

    `Image 2.5 Sunburst` → `image-2.5-sunburst`；`Image-2.5-Sunburst-原生API` →
    `image-2.5-sunburst-api`。中文一律折成横线再压缩，不查词典、不音译，
    因为 id 要稳定且可读，翻译反而会随人变。

    长度上限跟着 `provider_store.ID_RE` 走（40）：超了存不进去，两边必须同一个数。
    截断后要**再去一次首尾分隔符**——否则截断点落在横线上，id 会以 `-` 结尾，
    看着像被谁掐掉半截（2026-12-11 实测，`…-layer-decomposition-lowprice`）。
    """
    text = str(name or "").strip().lower()
    text = text.replace("原生", "-native-").replace("国内", "-cn-").replace("官方", "-official-")
    text = _ASCII.sub("-", text)
    text = re.sub(r"-{2,}", "-", text).strip("-._")
    return text[:40].strip("-._") or "model"


def unique_slug(name: str, taken: Iterable[str]) -> str:
    """撞名就加 -2 / -3，绝不覆盖已有模型（同一条连接里两个型号可能是不同端点）。"""
    base = slug(name)
    used = {str(item) for item in taken}
    if base not in used:
        return base
    for index in range(2, 100):
        candidate = f"{base}-{index}"[:40].strip("-._")
        if candidate not in used:
            return candidate
    return base


# 型号名强语义 token → 产物。只收「名字里写明产物」的词：系列名（seedance /
# flux / cogview）与动作缩写（t2v / i2i / tts）。顺序即优先级：先视频后图片
# （`wan2.2-t2v` 与 `qwen-image` 不能互相抢），音频在文本前（`gpt-4o-audio`
# 是音频不是对话），文本兜底认对话系列名。认不出返回空串，绝不硬猜。
_NAME_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("video", ("seedance", "kling", "cogvideo", "hailuo", "vidu", "runway",
               "hunyuanvideo", "hunyuan-video", "wan-video", "video", "视频",
               "t2v", "i2v", "r2v", "flf2v", "veo-", "veo3", "sora-", "pika")),
    ("image", ("seedream", "flux", "imagen", "dall-e", "dalle", "cogview",
               "kolors", "stable-diffusion", "sdxl", "qwen-image", "gpt-image",
               "hunyuan-image", "wanx", "midjourney", "ideogram", "recraft",
               "nano-banana", "image", "img", "图片", "图像", "生图",
               "t2i", "i2i", "r2i")),
    ("audio", ("tts", "whisper", "speech", "audio", "music", "suno", "voice",
               "asr", "cosyvoice", "paraformer", "sensevoice", "语音", "音频")),
    ("text", ("chat", "instruct", "embedding", "rerank", "deepseek", "qwen",
              "glm", "kimi", "moonshot", "llama", "mistral", "claude",
              "gemini", "gpt-", "ernie", "doubao", "hunyuan", "baichuan",
              "internlm", "对话")),
)


def name_capability_hint(name: str) -> str:
    """型号名 → 产物启发（强语义 token 才算，认不出空串）。"""
    low = str(name or "").strip().lower()
    if not low:
        return ""
    for kind, tokens in _NAME_HINTS:
        if any(tok in low for tok in tokens):
            return kind
    return ""


def modality_kind(modalities: Iterable[str] | str = ()) -> str:
    """上游模态声明 → 产物。认三种写法：

    - OpenRouter `architecture.modality: "text+image->text+image"`（取箭头右边）；
    - `output_modalities: ["image"]` 数组；
    - 单值 `"image"` / `"text->video"`。
    输出含多种时按 video > image > audio > text 取生成产物（对话+出图的型号
    在画布里是生图型号；纯 text 才是对话）。
    """
    if isinstance(modalities, str):
        raw = [modalities]
    else:
        raw = [str(item or "") for item in (modalities or [])]
    outputs: set[str] = set()
    for item in raw:
        text = item.strip().lower()
        if "->" in text:
            text = text.rsplit("->", 1)[-1]
        for part in re.split(r"[+,\s/]+", text):
            if part in ("image", "video", "audio", "text"):
                outputs.add(part)
    for kind in ("video", "image", "audio", "text"):
        if kind in outputs:
            return kind
    return ""


def guess_capability(*, endpoints: Iterable[str] = (), group: str = "",
                     domains: Iterable[str] = (), name: str = "",
                     modalities: Iterable[str] | str = ()) -> str:
    """推导产物分类：上游端点 > 上游模态 > 型号名启发 > 连接领域 > 策略分组。

    端点/模态是上游自己在目录响应里说的（`image-generation`、
    `text->image`），最可信；型号名只认强语义 token（见 `_NAME_HINTS`），
    解决「目录没报端点时整表同一个标签」的一刀切（2026-12-23 任务E）。

    为什么还要看 `domains`：策略分组是**策略**的属性，不是这条连接的属性。一条
    只声明了「图片」的连接，目录里出现 `Demo Gamma` / `m1` 这种没有语义的名字时，
    按 group 兜成 text 会把它塞进 AI 助手组。只在声明**唯一且不含文本**时才
    采用，声明里有 text 或跨多个领域就仍按 group 走，不猜。
    """
    kind = ops_def.endpoint_kind(list(endpoints or []))
    if kind:
        return kind
    kind = modality_kind(modalities)
    if kind:
        return kind
    kind = name_capability_hint(name)
    if kind:
        return kind
    declared = [str(item).strip().lower() for item in (domains or [])]
    outputs = [item for item in declared if item in ("image", "video", "audio")]
    if len(outputs) == 1 and "text" not in declared:
        return outputs[0]
    if group == "对话":
        return "text"
    return "image"


def declare(name: str, *, provider: str, taken: Iterable[str] = (), group: str = "",
            label: str = "", domains: Iterable[str] = (), endpoints: Iterable[str] = (),
            preset: dict | None = None, id_name: str = "",
            modalities: Iterable[str] | str = ()) -> dict:
    """把目录里的一个型号名，转成一份可直接 `upsert_model` 的 payload。

    **只声明能确定的事**：id / 显示名 / 产物分类 / 由分类派生的动作候选。
    没有厂商声明（`preset`）时动作标 `declared=False`（推导），等用户核对后改成显式
    声明——不假装是我们验证过的。

    `preset` 是厂商预设里同名的型号条目（插件 manifest.vendor_preset 或内置厂商表）：
    它写的 `capabilities.ops` 是按厂商文档核对过的，**必须原样带过来**。以前这里
    一律按分类推导，结果「图生图 / 参考生图 / 参考生视频」在这些型号上全被压成
    「文生图 / 文生视频」，用户在接入页根本看不出区别（2026-12-10 用户口径）。

    `endpoints` 是上游目录自报的端点类型（`model_protocol` 已抽好）。分类优先级：
    声明能力 → 声明动作 → 声明产物类型 → 上游端点 → 连接领域 → 策略分组。
    """
    preset_caps = (preset or {}).get("capabilities") or {}
    declared_ops = ops_def.normalize(preset_caps.get("ops"))
    declared_kinds = [str(item).strip().lower() for item in ((preset or {}).get("kinds") or [])
                      if str(item).strip()]
    hinted = str((preset or {}).get("capability") or "").strip().lower()
    for candidate in (hinted, *declared_kinds):
        if candidate in ("image", "video", "audio", "text", "multimodal"):
            capability = candidate
            break
    else:
        capability = guess_capability(endpoints=endpoints, group=group, domains=domains,
                                      name=name, modalities=modalities)
    if declared_ops:
        # 动作是事实、分类是标签：两者不一致时跟动作走，与目录同一口径
        by_ops = ops_def.capability_of(declared_ops)
        if by_ops:
            capability = by_ops
        caps: dict = {"ops": declared_ops, "declared": True, "source": "plugin",
                      "ops_source": "plugin"}
        # 上限也一起带过来：参考图张数是同一批型号之间唯一真实的差别，
        # 丢了它「参考生图」就退化成「随便挂几张」。
        for key in ("maxImageReferences", "maxVideoReferences", "durations", "roles"):
            if key in preset_caps:
                caps[key] = preset_caps[key]
    else:
        derived = ops_def.derive(capability)
        caps = {"ops": derived, "declared": False, "source": "catalog"}
    out = {
        # `name` 是发给上游的型号名（原样保留，带渠道前缀也得原样）；`id_name` 只用于
        # 生成稳定 id 与显示名——目录里 `zzai/seedance-x` 这种前缀不该变成
        # `zzai-seedance-x` 的 id（同一型号在两个渠道下会变成两个模型）。
        "id": unique_slug(id_name or name, taken),
        "name": str(name).strip(),
        "label": str(label or (preset or {}).get("label") or (id_name or name)).strip()[:80],
        "capability": capability,
        "capabilities": caps,
    }
    kinds = [str(item) for item in ((preset or {}).get("kinds") or []) if item]
    if kinds:
        out["kinds"] = kinds
    # 型号级协议声明（preset.models[].protocol / vendor_models[].contract）必须
    # 随采纳行带出去：首建向导按它套契约，采纳丢了它就会按能力兜底套错端点
    # （ZZ Seedance 套 task-video、A2A 全套 /v1/generate，2026-12-23 P0）。
    proto_name = str((preset or {}).get("protocol")
                     or (preset or {}).get("contract") or "").strip()
    if proto_name:
        out["protocol_name"] = proto_name
    # 估价与显示名同一性质：厂商按牌价写好的门面信息，声明了就带过来。
    # 不带的话 `provider_store._row` 那格永远空着，界面只剩「厂商未提供预估」；
    # 靠 `gen_catalog` 事后按 id 匹配补也很脆（id 被 40 字上限截断就匹配失败，
    # `…-layer-decomposition-lowprice` 正是这种情况，2026-12-11 实测）。
    if isinstance((preset or {}).get("cost_estimate"), dict):
        out["cost_estimate"] = preset["cost_estimate"]
    # 说明同理：插件包里写的「能干什么 + 参数 / 起价」在采纳时带过来，
    # 否则接入页与画布上这一百多个外部型号长得一模一样（2026-12-11）。
    if str((preset or {}).get("description") or "").strip():
        out["description"] = str(preset["description"]).strip()[:240]
    # 窗口同理：插件按厂商文档写明的上下文窗口随采纳落库，助手预算就不用去查
    # 型号名表（`agent_context` 那张表只是最后兜底，数据里才允许写型号名）。
    # 上游目录自报的窗口在落盘时会覆盖这一格——那是厂商自己说的，比插件更权威。
    try:
        window = int((preset or {}).get("context_window") or 0)
    except (TypeError, ValueError):
        window = 0
    if window > 0:
        out["context_window"] = window
    return out


def adopt_plan(names: list[str], existing: Iterable[str], *, provider: str,
               group: str = "", domains: Iterable[str] = (),
               presets: dict | None = None, metas: dict | None = None,
               existing_names: Iterable[str] = ()) -> list[dict]:
    """批量预演：每个型号给出 id / 分类 / 动作 / 是否已存在，先给人看再落盘。

    与项目里 `dry_run` / `inspect_zip` 同一个口径：**先摘要，确认后才写**。
    `presets` 以型号名（不区分大小写）为键，用来带出厂商声明的动作与上限；
    `metas` 是拉目录时存下的上游元数据（端点类型等），按同名索引。
    """
    pool = {str(key).strip().lower(): value for key, value in (presets or {}).items()}
    meta_pool = {str(key).strip().lower(): value for key, value in (metas or {}).items()
                 if isinstance(value, dict)}
    taken = [str(item) for item in existing]
    known = set(taken)
    # 已登记型号的真实名字：slug 撞名改名后 id 是 `a-b-2`，光看 id 认不出
    # 「A-B 已经加过了」，会再采纳出 `a-b-3` 的幽灵副本。名字对上也算已存在。
    known_names = {str(item).strip().lower() for item in (existing_names or [])
                   if str(item).strip()}
    plan: list[dict] = []
    for raw in names:
        name = str(raw or "").strip()
        if not name:
            continue
        # 目录里两种写法都有（`seedance-2.0-t2v` 与 `zzai/seedance-2.0-t2v`），
        # 声明与元数据都按裸名索引：带前缀那批不折回裸名就查不到声明，
        # 分类会掉回「默认 image」——2026-12-11 实测 50 条里 44 条被判成图片。
        # 例外：厂商声明里就有带斜杠的真实名（硅基流动 `Qwen/Qwen3-8B`、
        # fal `fal-ai/flux/dev`），全名查得到声明时裸名只是 id 素材，
        # 不能把真实名截成 `flux` 段去查（会查错/查不到）。
        bare = name.split("/")[-1].strip().lower()
        preset = pool.get(name.lower()) or pool.get(bare)
        meta = meta_pool.get(name.lower()) or meta_pool.get(bare) or {}
        # 全名命中声明 = 斜杠是真实名的一部分（Qwen/Qwen3-8B、fal-ai/flux/dev），
        # id 用全名 slug；只有裸名命中 = 斜杠前是渠道前缀，id 用裸名。
        id_name = name if ("/" in name and name.lower() in pool) else bare
        exists = slug(id_name) in known or name.lower() in known_names
        # 已存在的就原样回报它的 id（标 exists，落盘时跳过），不参与撞名避让，
        # 否则「Image 2」会被算成 image-2-2，用户看到的是幽灵型号。
        row = declare(name, provider=provider, group=group, domains=domains,
                      endpoints=meta.get("endpoints") or (), id_name=id_name,
                      modalities=(meta.get("output_modalities")
                                  or meta.get("modality") or ()),
                      taken=[] if exists else taken, preset=preset)
        if exists:
            row["id"] = slug(id_name)
        else:
            taken.append(row["id"])
        row["exists"] = exists
        row["ops_label"] = [ops_def.label_of(op) for op in row["capabilities"]["ops"]]
        plan.append(row)
    return plan


# ---------------------------------------------------------------- 提交前预检（P0-b）

def check(op: str, refs: dict | None, caps: dict | None) -> list[dict]:
    """提交前检查：动作支不支持、必填角色有没有、超没超上限。

    只回结构化问题（code / 中文 message），不发请求、不改状态；
    调用方按 `code` 决定是拦下还是只提示。code 与 `00_规划与原型.md` §4.5 的枚举对齐。
    """
    problems: list[dict] = []
    name = str(op or "").strip().lower()
    if name not in ops_def.OPS:
        return [{"code": "unsupported_param", "message": f"不认识的动作：{op or '（空）'}"}]
    allowed = ops_def.normalize((caps or {}).get("ops")) or []
    if allowed and name not in allowed:
        labels = " / ".join(ops_def.label_of(item) for item in allowed)
        return [{"code": "unsupported_op",
                 "message": f"这个模型不支持「{ops_def.label_of(name)}」，它支持：{labels}"}]
    spec = ops_def.OPS[name]
    given = {str(key) for key, value in (refs or {}).items() if value}
    for role in spec["requires"]:
        if role not in given:
            problems.append({"code": "ref_slot_invalid",
                             "message": f"「{ops_def.label_of(name)}」需要{ops_def.ROLE_LABELS.get(role, role)}"})
    for role in given:
        if role not in spec["requires"] and role not in spec["optional"]:
            problems.append({"code": "ref_slot_invalid",
                             "message": f"「{ops_def.label_of(name)}」用不到{role}这类素材"})
    limit = (caps or {}).get("maxImageReferences")
    if isinstance(limit, int) and limit >= 0:
        count = sum(1 for role, value in (refs or {}).items()
                    if value and ops_def.ROLE_ACCEPT.get(str(role)) == "image")
        if count > limit:
            problems.append({"code": "ref_too_many",
                             "message": f"参考图最多 {limit} 张，现在 {count} 张"})
    return problems
