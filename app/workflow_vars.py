# -*- coding: utf-8 -*-
"""标准变量字典：加载、语义匹配、取值校验、单位换算。

字典本体是 workflows/_spec/standard_vars.json（唯一真相源）。本模块只做三件事：
  1. 把字典读进内存（按 mtime 失效），并给"节点输入 → 标准变量"做语义匹配；
  2. 校验外部传入的值（类型 / 范围 / 枚举 / 长度），越界直接报错不夹取；
  3. 把对外统一单位（秒、倍数）换算成节点实际要的值（帧数）。

"节点吃秒还是吃帧"由下游节点决定，见 duration_scale —— 模板普遍是
PrimitiveFloat(秒) → ComfyMathExpression(round(a*24) 对齐 17k+5) → length，
这种情形节点自己收秒，契约再换算一次会让时长跑飞。
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Optional

_CN_NOISE = re.compile(r"[\s（(].*$|[\d]+$")
_CN_TAIL = re.compile(r"(图|音频|视频|帧|秒)$")
_VARS_CACHE: dict[str, dict] = {}


class SpecError(ValueError):
    """契约违规。code 供上层翻译成 HTTP 400 的 detail.code。"""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra

    def detail(self) -> dict:
        return {"code": self.code, "message": self.message, **self.extra}


def vars_path() -> Path:
    from . import config

    return Path(config.WORKFLOW_DIR) / "_spec" / "standard_vars.json"


def _doc() -> dict:
    """字典全文（vars + profiles），按 mtime 失效缓存。"""
    path = vars_path()
    try:
        stamp = f"{path}:{path.stat().st_mtime_ns}"
    except OSError:
        raise SpecError("vars_missing", f"标准变量字典缺失：{path}")
    if stamp not in _VARS_CACHE:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        _VARS_CACHE.clear()
        _VARS_CACHE[stamp] = {
            "vars": {item["id"]: item for item in data.get("vars") or []},
            "profiles": data.get("profiles") or {},
            "rules": data.get("rules") or {},
        }
    return _VARS_CACHE[stamp]


def workflow_vars() -> dict:
    """标准变量字典，按 id 索引。"""
    return _doc()["vars"]


def slot_reads(kind: str, defn: Optional[dict] = None) -> tuple:
    """这个素材槽读得动哪些类别的文件（按落点加载节点，不按名字想象）。

    判据只住在字典的 `rules.slot_reads`；变量自己换了别的加载节点时用 `reads` 覆盖。
    audio 那一项包含 video 是有事实依据的：`LoadAudio` 走 av 解码，带音轨的 mp4 能读，
    项目里「拿上一段成片当驱动音频」就是这条路（`live_all_check` 的 `@DRV` 就是 mp4）。
    """
    own = (defn or {}).get("reads")
    if isinstance(own, list) and own:
        return tuple(str(item) for item in own)
    table = (_doc().get("rules") or {}).get("slot_reads") or {}
    return tuple(str(item) for item in (table.get(str(kind)) or (kind,)))


def profiles() -> dict:
    return _doc()["profiles"]


def profile(name: str) -> dict:
    """取开放面定义。未登记的 profile 直接报错，避免写错名字后静默全量放开。"""
    table = profiles()
    item = table.get(str(name or ""))
    if item is None:
        raise SpecError("bad_profile", f"未登记的开放面：{name}（可用：{sorted(table)}）")
    return item


KIND_CN = {"image": "图片", "video": "视频", "audio": "音频", "unknown": "未知"}
# 同一尺寸的四种说法：画幅 / 清晰度 / 宽 / 高。对外只该出现一个控件。
SIZE_VARS = ("aspect_ratio", "megapixels", "width", "height")


def kinds_of(var_id: str) -> tuple:
    """这个标准变量对哪些产物有意义（字典里的 kinds；没写=不按产物限制）。"""
    defn = workflow_vars().get(str(var_id)) or {}
    return tuple(defn.get("kinds") or ())


def applies_to(var_id: str, kind: str) -> bool:
    """`kind`（image/video/audio）能不能用这个变量。unknown / 未声明一律放行。"""
    kinds = kinds_of(var_id)
    if not kinds or not kind or kind == "unknown":
        return True
    return str(kind) in kinds


def kind_conflict(var_id: str, kind: str) -> str:
    """用不上的理由；能用返回空串。给面板与导入报告同一句话，别各写一套。"""
    if applies_to(var_id, kind):
        return ""
    defn = workflow_vars().get(str(var_id)) or {}
    label = str(defn.get("label") or var_id)
    wanted = " / ".join(KIND_CN.get(item, item) for item in kinds_of(var_id))
    return f"「{label}」只对{wanted}成立，这是出{KIND_CN.get(kind, kind)}的工作流"


def exposed(name: str) -> set[str]:
    """开放面允许暴露的标准变量集合。

    通配只认"前缀 + 数字"（ref_image_* → ref_image_1/2/3…），
    否则 ref_image_* 会把 ref_image_size 也一起放进来——它是参考图精度档，属固定项。
    """
    patterns = list(profile(name).get("expose") or [])
    if "*" in patterns:
        return set(workflow_vars())
    out: set[str] = set()
    table = workflow_vars()
    for pattern in patterns:
        if pattern.endswith("*"):
            head = pattern.rstrip("*")
            out.update(var_id for var_id in table
                       if re.fullmatch(re.escape(head) + r"\d+", var_id))
        else:
            out.add(pattern)
    return out


# ---------------------------------------------------------------- 语义匹配

def _label_key(label: str) -> str:
    text = _CN_NOISE.sub("", str(label or "").strip())
    return _CN_TAIL.sub("", text).strip()


def _class_ok(item: dict, klass: str) -> bool:
    classes = item.get("classes") or []
    return not classes or klass in classes


def match_var(node: dict, node_input: str, label: str = "") -> Optional[str]:
    """给一个节点输入找标准变量。先按中文语义（label）消歧，再按 input 名 + class_type。"""
    klass = str((node or {}).get("class_type") or "")
    name = str(node_input or "")
    table = workflow_vars()
    key = _label_key(label)
    if key:
        for var_id, item in table.items():
            if key in str(item.get("label") or "").replace(" ", "") and _class_ok(item, klass):
                return var_id
    hits = []
    for var_id, item in table.items():
        if name not in (item.get("aliases") or []):
            continue
        # 强语义名（prompt / first_frame / total_frames…）不看节点类：
        # 有的模板把提示词内联在采样节点上，没有独立文本节点。
        if name in (item.get("strong_aliases") or []) or _class_ok(item, klass):
            hits.append(var_id)
    if len(hits) == 1:
        return hits[0]
    for var_id in hits:
        hint = table[var_id].get("hint_aliases") or []
        if any(word in (label or "").lower() for word in hint):
            return var_id
    return None


# ---------------------------------------------------------------- 取值校验

_RATIO_RE = re.compile(r"(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)")
_SIZE_RE = re.compile(r"(\d+)\s*[x×*]\s*(\d+)", re.IGNORECASE)
# 倍数的四种写法：2 / x2 / ×2 / 2x / 2 倍。整串只允许「一个数字 + 可选前后缀」，
# 所以 1024x576 这种尺寸不会被误读成倍数。
_FACTOR_RE = re.compile(r"^(?:x|×|\*)?\s*(\d+(?:\.\d+)?)\s*(?:x|×|倍)?$", re.IGNORECASE)


def _enum_value(item: Any) -> Any:
    """契约里选项可能是字符串，也可能是 {value,label}；取真正要写进去的那个。"""
    if isinstance(item, dict):
        return item.get("value")
    return item


def loosen_enum(value: Any, options: list) -> Any:
    """把「同义写法」对齐到模板真实取值，语义不同的值一律不动。

    画布的画幅写作 `16:9 (Widescreen)`，导入的模板常只写 `16:9`；分辨率一边写
    `1024x576`，另一边写 `1024×576`。ComfyUI 的下拉是逐字比对，差一个字符就
    `value not in list`，而这类差异纯属写法不同，不该让用户去猜哪个字对。
    只做四档归一：逐字 → 忽略空白与大小写 → 数字比例相同 → 尺寸逐位相同。
    """
    if not options:
        return None
    values = [_enum_value(item) for item in options]
    for candidate in values:
        if candidate == value:
            return candidate
    text = re.sub(r"\s+", " ", str(value if value is not None else "")).strip().lower()
    if not text:
        return None
    for candidate in values:
        if re.sub(r"\s+", " ", str(candidate)).strip().lower() == text:
            return candidate
    ratio = _RATIO_RE.search(text)
    if ratio:
        wanted = (float(ratio.group(1)), float(ratio.group(2)))
        for candidate in values:
            hit = _RATIO_RE.search(str(candidate))
            if hit and (float(hit.group(1)), float(hit.group(2))) == wanted:
                return candidate
    size = _SIZE_RE.search(text)
    if size:
        wanted = (int(size.group(1)), int(size.group(2)))
        for candidate in values:
            hit = _SIZE_RE.search(str(candidate))
            if hit and (int(hit.group(1)), int(hit.group(2))) == wanted:
                return candidate
    # 倍数：'x2' / '×2' / '2x' / '2 倍' 与 '2' 是同一个意思。
    # 为什么加这一档：清单里曾把倍数抄成 'x2'，而应用契约只认 '2' —— 差一个前缀
    # 就整单 bad_enum（2026-12-13 现场）。数字相同、只是写法不同，不该让用户猜。
    # 只在这一个数字上比对，不跨语义（'2x' 不会被当成 '2.25x'）。
    factor = _FACTOR_RE.match(text)
    if factor:
        wanted = float(factor.group(1))
        for candidate in values:
            hit = _FACTOR_RE.match(str(candidate).strip().lower())
            if hit and float(hit.group(1)) == wanted:
                return candidate
    return None


def coerce(defn: dict, value: Any) -> Any:
    """按变量定义做类型转换与范围校验，越界即 SpecError（不静默夹取）。"""
    kind = str(defn.get("type") or "text")
    if kind in ("int", "number", "float"):
        try:
            if isinstance(value, bool):
                raise ValueError("bool 不是数字")
            num: Any = float(value)
        except (TypeError, ValueError):
            raise SpecError("bad_value", f"{defn.get('label')} 需要数字，收到 {value!r}")
        if kind == "int":
            # 5.9 静默取整成 6 会让用户以为参数生效了其实被改了：明确报错。
            # 6.0 这种整数值浮点照常接受（JSON 里分不清 int/float）。
            if not num.is_integer():
                raise SpecError(
                    "bad_value",
                    f"{defn.get('label')} 需要整数，收到 {value!r}，请改成整数再提交")
            num = int(num)
        lo, hi = defn.get("min"), defn.get("max")
        if lo is not None and num < lo:
            raise SpecError("out_of_range", f"{defn.get('label')} 不能小于 {lo}", value=num, min=lo)
        if hi is not None and num > hi:
            raise SpecError("out_of_range", f"{defn.get('label')} 不能大于 {hi}", value=num, max=hi)
        return int(num) if kind == "int" else num
    if kind == "bool":
        if isinstance(value, bool):
            return value
        if isinstance(value, str) and value.strip().lower() in ("true", "false", "1", "0"):
            return value.strip().lower() in ("true", "1")
        if isinstance(value, (int, float)):
            return bool(value)
        raise SpecError("bad_value", f"{defn.get('label')} 需要 true/false，收到 {value!r}")
    if kind == "enum":
        options = defn.get("options") or []
        if options and value not in options:
            fixed = loosen_enum(value, options)
            if fixed is None:
                raise SpecError("bad_enum", f"{defn.get('label')} 只能取 {options}",
                                got=value)
            return fixed
        return value
    if kind in ("image", "video", "audio"):
        text = str(value or "").strip()
        if not text:
            raise SpecError("bad_value", f"{defn.get('label')} 需要素材文件名")
        return text
    text = str(value if value is not None else "")
    limit = int(defn.get("max_len") or 0)
    if limit and len(text) > limit:
        raise SpecError("too_long", f"{defn.get('label')} 超过 {limit} 字")
    return text


# ---------------------------------------------------------------- 单位换算

def scale_value(scale: dict, value: Any) -> Any:
    """把对外统一单位落到节点实际要的值。"""
    kind = str((scale or {}).get("kind") or "identity")
    if kind == "identity":
        return value
    if kind == "frames_17k5":
        fps = float(scale.get("fps") or 24)
        lo = int(scale.get("min_frames") or 73)
        # 默认不设上限：用户时长无上限（longform 分段续接段长/总时长不限），
        # 只有声明里显式给 max_frames 时才收口；15 秒×24fps 向上对齐
        # 17k+5 网格正好 362 帧，H3 单模板 15 秒上限由提交同步校验拦截，
        # 不在这里静默截断（旧上限 345 会把 15 秒裁成 14.38 秒）。
        hi = int(scale["max_frames"]) if scale.get("max_frames") else None
        frames = max(lo, int(round(float(value) * fps)))
        frames += (5 - frames % 17) % 17
        while hi is not None and frames > hi:
            frames -= 17
        return max(lo, frames)
    if kind == "seconds_to_frames":
        return max(1, int(round(float(value) * float(scale.get("fps") or 24))))
    if kind == "percent":
        return max(0.0, min(1.0, float(value) / 100.0))
    if kind == "float":
        # 数值枚举（倍数 "2"/"4"）落到 FLOAT 输入（如 ImageScaleBy.scale_by）：
        # 节点校验只收数字，不转换就整条提交被 400 打回。
        try:
            return float(value)
        except (TypeError, ValueError):
            raise SpecError("bad_value", f"需要数字，收到 {value!r}")
    if kind == "sr2_factor":
        # 图像 SR2 新节点包的倍数枚举是 x1/x2/x4，对外仍用纯数字档
        mapped = {"1": "x1", "2": "x2", "4": "x4"}.get(str(value))
        if mapped is None:
            raise SpecError("bad_value", f"放大倍数只能取 1/2/4，收到 {value!r}")
        return mapped
    if kind in ("vsr_target", "vsr_scale"):
        # 视频超分的「放大倍数」一参双落点。两张表都必须与节点校验的枚举逐字一致，
        # 差一个字符就 bad_enum；查表 miss（比如对外层拦不住的 8 倍）要显式报错，
        # 静默把 None 写进节点只会换来一句难懂的 ComfyUI 报错。
        table = ({"2": "2x", "4": "4x"} if kind == "vsr_target"
                 else {"2": "2.25x", "4": "4x"})
        mapped = table.get(str(value))
        if mapped is None:
            raise SpecError("bad_value", f"放大倍数只能取 {sorted(table)}，收到 {value!r}")
        return mapped
    raise SpecError("bad_scale", f"未知的换算器：{kind}")


def downstream_class(workflow: dict, node_id: str) -> str:
    """某节点输出的第一个消费者类名。"""
    for node in workflow.values():
        if not isinstance(node, dict):
            continue
        for value in (node.get("inputs") or {}).values():
            if isinstance(value, list) and len(value) == 2 and str(value[0]) == str(node_id):
                return str(node.get("class_type") or "")
    return ""


def duration_scale(workflow: dict, node_id: str) -> dict:
    """时长槽吃秒还是吃帧，由下游决定（见模块说明）。"""
    if downstream_class(workflow, node_id) == "ComfyMathExpression":
        return {"kind": "identity"}
    return {"kind": "frames_17k5", "fps": 24}
