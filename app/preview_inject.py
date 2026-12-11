# -*- coding: utf-8 -*-
"""给工作流补预览出口：采样途中一帧帧的真彩色小图 + 解码完的成品帧。

为什么需要：
  H3 视频要跑几分钟，采样到第几步、画面长成什么样，用户全看不见——只有一条百分比。
  ComfyUI 其实两边都有画面可得，只是默认形态不好用：
  * 采样途中推的是 `latent2rgb` 糊色块（长边还被压到 512），H3 那种 5D latent 基本
    看不出人形；
  * 解码完到编码结束还要几秒，这几秒里画布上什么都没有。

两条出口，各自独立、都可以单独失效：

  * **采样预览**（`attach_override`）：在「MODEL → 引导器/采样器」那条边上插一个
    预览覆盖节点，它每步把 latent 解成小图推给我们（`kj_preview_override` 事件，
    由 progress_hub 接住落盘）。这是**探测式**的：先问执行端「这个节点在不在、
    输入怎么声明」，问不到就一个字都不加，退回老行为。
  * **解码预览**（`attach`）：接在 VAEDecode 后面挂一个 PreviewImage，解码完先出一帧，
    不必等 CreateVideo / SaveVideo 编码完。

只做这几件事，别的一概不碰：
  * 只对**视频**工作流动手（图片几秒就出，不值得多一次解码）；
  * 工作流里已经有同类节点就不再加，但会把它几个纯展示型旋钮归位
    （见 `_normalize_override`：帧数/帧率/长边按配置来，桌面端口径的 48 帧 ×1024
    在画布卡片上纯属白解白传）；
  * 失败一律静默：这是锦上添花，不能因为加不上预览让生成挂掉。
"""
from __future__ import annotations

from typing import Optional

from . import config

# 预览类节点：出现任意一个就当「已经有预览出口」
_PREVIEW_HINTS = ("previewimage", "previewany", "previewaudio", "vhs_videocombine", "imagecompare")
# 采样预览覆盖节点。这里写的是**平台常量**（第三方节点包固定的 class_type），
# 不是可配置项：换名字就是换节点，届时这里跟着改。
OVERRIDE_CLASS = "ModelPreviewOverrideKJ"
_OVERRIDE_HINTS = ("modelpreviewoverride",)
# 视频收尾节点的特征：有这些才认为这条工作流出的是视频
_VIDEO_HINTS = ("createvideo", "savevideo", "vhs_videocombine", "video")
# 解码节点：取第一个把 IMAGE 交出去的
_DECODE_HINTS = ("vaedecode",)
# 会吃 MODEL 的下游：优先挂到引导器上（模型从引导器进采样器，挂这里覆盖整条采样链）
_CONSUMER_HINTS = ("guider", "sampler")
_GUIDER_HINTS = ("guider",)
# 新增节点号：带前缀，撞号概率为零，也一眼能看出是自动挂的
PREVIEW_NODE_ID = "__preview_auto"
OVERRIDE_NODE_ID = "__preview_override"
# 声明里这些取值表示「不用解码器」，有别的可选时不该挑它们
_NONE_VALUES = {"none", "null", "", "off"}
# 只能靠连线填的输入：没有连线就造不出来，遇到必填的直接放弃这次注入
_LINK_TYPES = {"MODEL", "VAE", "CLIP", "IMAGE", "LATENT", "MASK", "CONDITIONING",
               "GUIDER", "SAMPLER", "SIGMAS", "NOISE", "AUDIO", "VIDEO"}


class _Missing:
    """「造不出这个输入的值」的哨兵。用它而不是 None：None 本身是合法取值。"""


_MISSING = _Missing()


def _class_of(node: dict) -> str:
    return str(node.get("class_type") or "").lower()


def _is_video(workflow: dict) -> bool:
    return any(any(hint in _class_of(node) for hint in _VIDEO_HINTS)
               for node in workflow.values() if isinstance(node, dict))


def _is_override(node: dict) -> bool:
    text = _class_of(node)
    return any(hint in text for hint in _OVERRIDE_HINTS)


def _has_override(workflow: dict) -> bool:
    return any(_is_override(node) for node in workflow.values() if isinstance(node, dict))


def _decode_node(workflow: dict) -> Optional[str]:
    """挑一个「解出 IMAGE 且真的被下游用上」的解码节点。"""
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        text = _class_of(node)
        # VAEDecodeAudio 吐的是音频，接了也没画面
        if not any(hint in text for hint in _DECODE_HINTS) or "audio" in text:
            continue
        return str(node_id)
    return None


def attach(workflow: dict) -> dict:
    """原地给视频工作流挂解码预览节点，返回同一个 dict（方便串在组图后面）。"""
    if not isinstance(workflow, dict) or not workflow:
        return workflow
    if any(any(hint in _class_of(node) for hint in _PREVIEW_HINTS)
           for node in workflow.values() if isinstance(node, dict)):
        return workflow
    if not _is_video(workflow):
        return workflow
    source = _decode_node(workflow)
    if not source or PREVIEW_NODE_ID in workflow:
        return workflow
    workflow[PREVIEW_NODE_ID] = {
        "class_type": "PreviewImage",
        "inputs": {"images": [source, 0]},
        # 标记来源，方便排查「这张图哪来的」
        "_meta": {"title": "生成过程预览（自动挂载）"},
    }
    return workflow


# ---------------------------------------------------------------- 采样预览覆盖

def _declaration() -> dict:
    """问一次执行端：这个节点在不在、输入怎么声明。拿不到返回空字典。

    单独一个函数是为了能被替换——单测不该为了「机器上装没装这个节点」去连 ComfyUI。
    """
    from . import comfy  # 延迟导入：预览是可选能力，别把 comfy 拖进纯组图路径

    try:
        payload = comfy.object_info_class(OVERRIDE_CLASS)
    except Exception:  # noqa: BLE001 - 问不到就是没装/连不上，静默降级
        return {}
    node = payload.get(OVERRIDE_CLASS) if isinstance(payload, dict) else None
    return node if isinstance(node, dict) else {}


def _consumers(workflow: dict) -> list[tuple[str, list]]:
    """谁在消费 MODEL：优先引导器，其次采样器，各自带上那条连线。

    只认「inputs 里有个叫 model 的连线」，不去核每个节点的输出声明——拿不到整份
    类型表，而 `model` 这个输入名在采样链上是共识。挂错位置的代价很小：只是白跑
    一次解码，采样结果与进度都不受影响。
    """
    found: list[tuple[int, str, list]] = []
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        text = _class_of(node)
        if not any(hint in text for hint in _CONSUMER_HINTS):
            continue
        link = (node.get("inputs") or {}).get("model")
        if not (isinstance(link, list) and len(link) == 2 and str(link[0]) in workflow):
            continue
        rank = 0 if any(hint in text for hint in _GUIDER_HINTS) else 1
        found.append((rank, str(node_id), [str(link[0]), link[1]]))
    # 同一个 rank 内保持工作流原始顺序（dict 保序），保证每次注入结果一致
    found.sort(key=lambda row: row[0])
    return [(node_id, link) for _rank, node_id, link in found]


def _options_of(spec) -> list:
    """从声明里取下拉候选：老写法是 spec[0] 直接给列表，新写法是 spec[1]["options"]。"""
    head = spec[0] if isinstance(spec, (list, tuple)) and spec else spec
    if isinstance(head, list):
        return list(head)
    meta = spec[1] if isinstance(spec, (list, tuple)) and len(spec) > 1 else {}
    options = (meta or {}).get("options") if isinstance(meta, dict) else None
    return list(options) if isinstance(options, list) else []


def _pick_tiny_vae(options: list) -> str:
    """挑一个微型 VAE 解码器：有配置用配置，否则取声明里的第一个真解码器。

    声明里的默认值常常是 `none`（= 退回 latent2rgb 糊色块），而视频模型上那样
    基本看不出人形——这个特性的意义就在于「看得出画面」，所以有得选时挑第一个
    真解码器。挑到不匹配的架构也不会崩：节点那边逐步 try/except，坏帧跳过，
    我们还有二进制预览帧兜底（见下面 `suppress_default_preview` 那条注释）。
    """
    names = [str(item).strip() for item in (options or []) if str(item).strip()]
    wanted = str(config.PREVIEW_OVERRIDE_VAE or "").strip()
    if wanted and wanted in names:
        return wanted
    for name in names:
        if name.lower() not in _NONE_VALUES:
            return name
    return "none"


def _default_of(name: str, spec) -> object:
    """一个输入该填什么：先让配置说话，再信节点自己的声明。

    值的来源只有两处，都不写死具体文件名：`.env`（用户显式指定）与执行端
    `/object_info`（这台机器上真实存在的候选与默认值）。
    """
    meta = spec[1] if isinstance(spec, (list, tuple)) and len(spec) > 1 else {}
    meta = meta if isinstance(meta, dict) else {}
    head = spec[0] if isinstance(spec, (list, tuple)) and spec else spec
    # 这四个是我们主动定值的旋钮：画布卡片只有几百像素，按原生界面的 1024 出图
    # 纯属白烧显存；帧数决定「卡片里能不能看到动作」，都由配置说话。
    if name == "max_resolution":
        return config.PREVIEW_OVERRIDE_RES
    if name == "jpeg_quality":
        return config.PREVIEW_OVERRIDE_QUALITY
    if name == "preview_frames":
        return config.PREVIEW_OVERRIDE_FRAMES
    if name == "preview_fps":
        return config.PREVIEW_OVERRIDE_FPS
    # 默认**不**掐掉核心预览：那个二进制通道是广播的，我们的 JSON 事件在个别
    # ComfyUI 版本上是定向的（发给「最近一次 POST /prompt 的客户端」）。掐掉等于
    # 在某些时刻彻底没有画面，留一条恒定可用的兜底更值；每步两次解码嫌贵的就置
    # SIMPLE_PREVIEW_OVERRIDE_SUPPRESS=1。
    if name == "suppress_default_preview":
        return bool(config.PREVIEW_OVERRIDE_SUPPRESS)
    if name == "tiny_vae":
        return _pick_tiny_vae(_options_of(spec))
    if "default" in meta:
        return meta["default"]
    options = _options_of(spec)
    if options:
        return options[0]
    if isinstance(head, str):
        kind = head.upper()
        # ComfyUI 自己对这些控件也是这么兜底的（INT 取 min，没有就 0）
        if kind == "BOOLEAN":
            return False
        if kind in ("INT", "FLOAT"):
            low = meta.get("min")
            return low if isinstance(low, (int, float)) else 0
        if kind == "STRING":
            return ""
        if kind in _LINK_TYPES or kind == "COMBO":
            return _MISSING
    return _MISSING


def _inputs_from(decl: dict, link: list) -> Optional[dict]:
    """按声明把整份输入填出来；有必填项造不出来就返回 None（放弃注入）。"""
    inputs: dict = {"model": list(link)}
    declared = decl.get("input") if isinstance(decl.get("input"), dict) else {}
    for section in ("required", "optional"):
        rows = declared.get(section) if isinstance(declared.get(section), dict) else {}
        for name, spec in rows.items():
            if name == "model":
                continue
            value = _default_of(str(name), spec)
            if value is _MISSING:
                if section == "required":
                    return None      # 必填却造不出来：这条链根本不该提交
                continue             # 可选链接型输入（vae / audio_vae）本就该留空
            inputs[str(name)] = value
    return inputs


def _normalize_override(workflow: dict) -> dict:
    """工作流自带覆盖节点：接线一个字不动，只把「画布显示不出来」的旋钮归位。

    这类节点多半是从执行端界面导出来的，默认值按桌面端调：`preview_frames` 可能是
    48、`max_resolution` 是 1024，一处口径不对整条预览就废 —— 帧数 >1 时执行端推的是
    **动图**（装了 NVENC 就是 mp4），我们收得下（卡片那层按 `kind` 换成 `<video>`），
    但 48 帧 ×1024 每步要多解一遍、传几 MB；`suppress_default_preview=true` 还会把
    二进制兜底关掉。所以只改这三个纯展示型旋钮（帧数 / 帧率 / 长边），
    接线、画质、vae 选择尊重用户原样。
    """
    for node in workflow.values():
        if not isinstance(node, dict) or not _is_override(node):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        if "preview_frames" in inputs:
            inputs["preview_frames"] = config.PREVIEW_OVERRIDE_FRAMES
        if "preview_fps" in inputs:
            inputs["preview_fps"] = config.PREVIEW_OVERRIDE_FPS
        if "max_resolution" in inputs:
            inputs["max_resolution"] = config.PREVIEW_OVERRIDE_RES
        if "suppress_default_preview" in inputs:
            inputs["suppress_default_preview"] = bool(config.PREVIEW_OVERRIDE_SUPPRESS)
    return workflow


def attach_override(workflow: dict) -> dict:
    """原地给视频工作流插采样预览节点，返回同一个 dict。

    所有可能失败的动作（探测、构造输入）都排在**改图之前**：一旦开始改，就只用
    不会抛的几个赋值，保证不会留下「节点加了但连线没接」的半截图。
    """
    if not isinstance(workflow, dict) or not workflow or not config.PREVIEW_OVERRIDE:
        return workflow
    if OVERRIDE_NODE_ID in workflow:
        return workflow
    if _has_override(workflow):
        return _normalize_override(workflow)
    if not _is_video(workflow):
        return workflow
    targets = _consumers(workflow)
    if not targets:
        return workflow
    link = targets[0][1]
    # 同一个模型的多个消费者（比如视频+音频两条采样链）共用这一个覆盖节点：
    # 它只执行一次、只加一层 wrapper，接十个人也不会多解十次。
    same = [node_id for node_id, row in targets if row == link]
    decl = _declaration()
    if not decl:
        return workflow
    inputs = _inputs_from(decl, link)
    if inputs is None:
        return workflow
    workflow[OVERRIDE_NODE_ID] = {
        "class_type": OVERRIDE_CLASS,
        "inputs": inputs,
        "_meta": {"title": "采样预览（自动挂载）"},
    }
    for node_id in same:
        workflow[node_id]["inputs"]["model"] = [OVERRIDE_NODE_ID, 0]
    return workflow


def attach_quietly(workflow: dict) -> dict:
    """attach 的安全包装：任何意外都原样返回，绝不让预览拖垮生成。"""
    try:
        return attach_override(attach(workflow))
    except Exception:  # noqa: BLE001
        return workflow
