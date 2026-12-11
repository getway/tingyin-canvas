# -*- coding: utf-8 -*-
"""插件型号参数 → 对外参数标准（`param_standard.json`）。

为什么需要这一层：协议 v2 型号的参数是**直接进请求体模板**的，没有工作流那层
「比例+档位 → 宽高、秒 → 帧」的换算。插件作者照上游文档抄字段名，同一个旋钮在
画布上就长出三种样子：

    ark:  resolution(480p/720p) + ratio(「画幅」) + seconds(「时长（秒）」)
    zzai: resolution(自由文本) + ratio(「画幅」) + seconds(自由文本)
    内置: resolution(像素) 拆成「画面比例」+「清晰度」，时长是 duration_seconds

用户看到的是「参数没有标准化」，实质是**同一件事在三个包里有三个叫法与三种控件**。
`param_standard.json` 早就是「应用页 / 接口只认这几项」的唯一清单（`gen_standard
.facets()` 是它的机器可读形态），这里把它接到型号声明上：

- **命中标准参数**（`ratio` / `tier` / `duration` / `count` / `seed` …）：中文名、
  控件类型、档位选项全部由标准面提供，插件只能收窄（少几档、上下界更紧），不能改名
  改义；档位名必须是标准里的那几个，不许自造 `4k`、不许把「画面比例」写成「画幅」。
- **字段名必须标准**：插件里写 `ratio` / `seconds` / `n` / `batch_size` /
  `duration_seconds` 装包时直接拒（`LEGACY`），并告诉作者改成 `aspect_ratio` /
  `duration` / `count`。能跑通不是理由——同一颗旋钮在两家挂两个名字，界面就要按包分叉。
- **私有参数**（`watermark` / `generate_audio` 这种厂商独有的开关）：必须自带中文
  `label`，否则安装时就红——裸英文键就是「没标准化」的来源。
- **不是旋钮的两个**：`size`（比例×档位算出来的派生值）与 `prompt`（走节点提示词框）
  一律拒绝声明，避免和标准面/节点重复一套入口。

三个调用点，各管一段：`plugin_spec` 装包时用 `apply()` 拦新包；`provider_store`
写盘时用 `normalize()` 补老数据的档位与中文名、用 `align()` 把「参数名 + 请求体
引用」成对改到标准名；`model_protocol.build()` 用 `alias_values()` 兜住「模板与
声明来自不同年份快照」的那一对（否则渲染时静默少字段）。
"""
from __future__ import annotations

import copy
import re
from typing import Any

from . import gen_standard

# 有标准面的产物类型；text（对话）没有对外参数面，只校验私有参数带不带 label。
KINDS = ("image", "video", "audio")

# 前端控件只认这几种 type（见 `canvas-model-menu.js::paramFieldHtml`）。
CONTROL = {"ratio": "select", "enum": "select", "int": "int", "number": "number",
           "text": "text", "bool": "bool", "wh": "size", "media": "media"}

# 「同一个档只能叫同一个名」：比例与档位必须是枚举，不许退回自由文本；时长/种子
# 允许 int/number/**text**——「时长必须是字符串」是既有的厂商口径（`_coerce_params`
# 对 text 一律不转），但档位数与比例值不许这么放。未列出的参数（私有开关）不锁。
TYPE_LOCK = {"ratio": ("select",), "tier": ("select",),
             "duration": ("int", "number", "text"), "seed": ("int", "number", "text"),
             "count": ("int", "number")}

# 不是旋钮的几类：派生尺寸（比例×档位算出来的）、素材（走节点连线）、提示词
# （走节点/应用页的输入框）。判定按标准面的 facet 语义做，不列名字清单——
# 列清单就会随标准面增删而失效。
def _not_a_knob(fid: str, control: str) -> str:
    if control == "wh":
        return "输出尺寸是「比例 × 档位」算出来的派生值，不是旋钮；要选档位请用 tier"
    if control == "media":
        return "素材走节点连线（refs.images / refs.audios），不要声明成参数"
    if fid == "prompt":
        return "提示词由节点/应用页的提示词框提交（{{prompt}}），不要再声明成参数"
    return ""

# 同一件事的两种标准写法：画布认的标准变量名（`aspect_ratio` / `duration_seconds`，
# 见 `standard_vars.json`、`canvas-model-menu.js::declaredPanelOf`）与标准面 id
# （`ratio` / `duration`）。**只补全、不改名**——模板里写的是哪个字面量，参数就得
# 叫哪个名字；改名会让 `{{params.ratio}}` 静默变空。新包优先用左列（画布能把
# `aspect_ratio` 摆成比例格子，不是一颗普通下拉）。
ALIAS = {"aspect_ratio": "ratio", "duration_seconds": "duration"}

# 插件包里**不许再出现**的上游字段名 → 标准名。它们能跑通（`param_standard.json`
# 的 aliases 认它们），但同一个旋钮在两家就长了两个名字，界面又要按包分叉：
# 这正是「参数不统一」的来源。装包时拒；登记数据读的时候容忍（老包、老连接仍在用），
# 写盘与迁移走 `align()` 连引用一起改——单改键名会让 `{{params.ratio}}` 静默变空。
LEGACY = {"ratio": "aspect_ratio", "seconds": "duration", "n": "count",
          "batch_size": "count", "duration_seconds": "duration"}


def _aliases() -> dict[str, str]:
    """标准面里的同义写法（数据：`param_standard.json.aliases`）+ 本模块兜底。

    以前只有 `ALIAS` 两个键，`batch_size` / `n` 在数据层是认识的、在这里不认识，
    于是同一个「张数」在装包时被判成私有参数、在面板里又被归成 count——两处口径
    不一致。现在以数据为准，兜底只补文件缺失时最要紧的两个。
    """
    table = gen_standard.spec().get("aliases") or {}
    out = {str(k): str(v) for k, v in table.items() if isinstance(v, str)}
    out.update(ALIAS)
    return out


def _int_or_none(value: Any) -> Any:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def facets(kind: str) -> dict[str, dict]:
    """这一产物类型的标准参数表；没有标准面时返回空表。"""
    if kind not in KINDS:
        return {}
    return {str(f.get("id")): f for f in gen_standard.facets(kind)}


def facet_of(kind: str, name: str) -> dict:
    """一个参数名对应的标准 facet（认 `aspect_ratio` → `ratio` 这类别名）。

    私有参数（`watermark` 之类）返回空。装包校验用它判「这颗旋钮在标准面里是哪一项」，
    不必再抄一份别名表。
    """
    table = facets(kind)
    return table.get(name) or table.get(_aliases().get(name, "")) or {}


# ---------------------------------------------------------------- 改名（成对）

# 参数名与请求体引用是**一对**：`params.ratio` 配 `{{params.ratio}}`。
# 只改一边等于让请求体丢值——`render()` 取不到值就整字段省略，上游收到的是少字段的
# 请求，报错还只指向别的字段。所以改名一律走 `align()`，不许对着 json 各自 sed。
REF_RX = re.compile(r"\{\{\s*params\.([A-Za-z0-9_]+)\s*\}\}")


def rename_of(name: str) -> str:
    """这个参数名应收敛到的标准写法（不是老字段名就原样返回）。"""
    text = str(name or "").strip()
    return LEGACY.get(text, text)


def _rename_refs(node: Any, mapping: dict[str, str]) -> Any:
    """把字符串值里的 `{{params.老名}}` 换成新名；**字典键一律不动**。

    键名是上游字段（`"seconds": "{{params.duration}}"` 里那个 `seconds` 是厂商
    要的），改了就会被 400 拒；只有引用名是本项目的口径。
    """
    if isinstance(node, dict):
        return {key: _rename_refs(value, mapping) for key, value in node.items()}
    if isinstance(node, list):
        return [_rename_refs(item, mapping) for item in node]
    if isinstance(node, str):
        return REF_RX.sub(
            lambda m: "{{params.%s}}" % mapping.get(m.group(1), m.group(1)), node)
    return node


def align(params: Any, protocol: Any) -> tuple[dict, Any, dict]:
    """参数名与请求体引用**成对**改到标准名，返回 `(params, protocol, 改名表)`。

    为什么必须成对：老数据里 `ratio` 既是控件键也是 `{{params.ratio}}` 的引用；
    只把控件键改成 `aspect_ratio`，渲染时那个字段会因为「取不到值」被整段省略——
    界面上明明填了比例，发出去的请求里却没有。

    跳过规则：标准名已经存在（两条声明并存）时不动，绝不覆盖用户自己写的键。
    没命中 `LEGACY` 时原样返回（`protocol` 仍是深拷贝，调用方可以随手改）。
    """
    current = params if isinstance(params, dict) else {}
    mapping = {str(name): LEGACY[str(name)] for name in current
               if str(name) in LEGACY and LEGACY[str(name)] not in current}
    if not mapping:
        return dict(current), copy.deepcopy(protocol), {}
    out: dict[str, Any] = {}
    for name, decl in current.items():
        out[mapping.get(str(name), str(name))] = copy.deepcopy(decl)
    return out, _rename_refs(protocol, mapping), mapping


def alias_values(values: Any) -> dict[str, Any]:
    """参数值再挂一份同义键：老模板 `{{params.ratio}}` 也取得到 `aspect_ratio` 的值。

    给执行侧兜底（`model_protocol.build`）：模板与参数声明来自不同年份的快照时
    （老快照写 `{{params.seconds}}` + 新声明只认 `duration`），不补这一层就是静默
    少字段。只补空缺——模板/用户自己写的键优先。
    """
    out = dict(values or {})
    groups: dict[str, list[str]] = {}
    for alias, target in _aliases().items():
        groups.setdefault(target, []).append(alias)
    for name, value in list(out.items()):
        for alias in groups.get(_aliases().get(name, ""), []):
            out.setdefault(alias, value)
    return out


def _standard_decl(facet: dict) -> dict:
    """标准 facet → 控件声明（默认值/档位/上下界都从标准面取）。"""
    fid = str(facet.get("id"))
    control = CONTROL.get(str(facet.get("type") or "text"), "text")
    row: dict[str, Any] = {"label": str(facet.get("label") or fid).strip()[:60], "type": control}
    hint = str(facet.get("hint") or "").strip()
    if str(facet.get("unit") or "").strip() and control in ("int", "number"):
        # 「时长（秒）」而不是「时长」：单位写进名字，面板一行就说得清。
        row["label"] = f"{row['label']}（{str(facet['unit']).strip()}）"[:60]
        hint = hint or f"单位：{str(facet['unit']).strip()}"
    if hint:
        row["hint"] = hint[:200]
    if control == "select":
        row["options"] = [{"value": str(o.get("value")), "label": str(o.get("label"))}
                          for o in facet.get("options") or []]
        default = str(facet.get("default") or "").strip()
        if not default and row["options"]:
            default = row["options"][0]["value"]
        if default:
            row["default"] = default
    else:
        for bound in ("min", "max", "default"):
            number = _int_or_none(facet.get(bound))
            if number is not None:
                row[bound] = int(number) if control == "int" else number
    return row


def _merge_options(name: str, base: list[dict], raw: Any, where: str) -> list[dict]:
    """分钟只许收窄档位，且档名与叫法都跟标准走（不自造 4k、不重命名 720p）。"""
    names = {str(o["value"]): str(o["label"]) for o in base}
    if raw is None:
        return base
    if not isinstance(raw, list) or not raw:
        raise ValueError(f"{where}.{name}.options 必须是非空数组")
    picked: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        value = str((item or {}).get("value") if isinstance(item, dict) else item).strip()
        if value not in names:
            raise ValueError(
                f"{where}.{name} 的档位 {value!r} 不在标准表里；"
                f"只能从 {'/'.join(names) or '（无）'} 里选")
        if value in seen:
            continue
        seen.add(value)
        picked.append({"value": value, "label": names[value]})
    return picked


def _merge_standard(fid: str, name: str, facet: dict, decl: dict, where: str) -> dict:
    row = _standard_decl(facet)
    want = str(decl.get("type") or "").strip().lower()
    allowed = TYPE_LOCK.get(fid, (str(row["type"]),))
    if want and want not in allowed:
        raise ValueError(
            f"{where}.{name} 的类型只能是 {'/'.join(allowed)}（{row['label']}），"
            f"不能用 {want}；上游要字符串就声明 text 并让模板包一层")
    if want:
        row["type"] = want
    hint = str(decl.get("hint") or "").strip()
    if hint:
        row["hint"] = hint[:200]
    if row["type"] == "select":
        row["options"] = _merge_options(name, row.get("options") or [], decl.get("options"), where)
        default = str(decl.get("default") or "").strip()
        if default:
            values = {o["value"] for o in row["options"]}
            if default not in values:
                raise ValueError(f"{where}.{name}.default {default!r} 不在它自己的档位里")
            row["default"] = default
        elif str(row.get("default") or "") not in {o["value"] for o in row["options"]}:
            row.pop("default", None)
    else:
        if row["type"] == "text":
            # 上游要字符串的那些（`duration: "5"`）：默认值原样保留。走下面的数字
            # 分支会把它变成 5.0，请求体里的 "5" 悄悄变 5.0 —— 正是 `TYPE_LOCK`
            # 允许 text 想避免的事。
            raw = decl.get("default")
            if raw is not None and str(raw).strip() != "":
                row["default"] = str(raw)
        else:
            for bound in ("min", "max"):
                if decl.get(bound) is not None:
                    number = _int_or_none(decl.get(bound))
                    if number is None:
                        raise ValueError(f"{where}.{name}.{bound} 必须是数字")
                    row[bound] = int(number) if row["type"] == "int" else number
            if row.get("min") is not None and row.get("max") is not None \
                    and float(row["max"]) < float(row["min"]):
                raise ValueError(f"{where}.{name} 的 min 大于 max")
            if decl.get("default") is not None and str(decl.get("default")).strip() != "":
                number = _int_or_none(decl.get("default"))
                if number is None:
                    raise ValueError(f"{where}.{name}.default 必须是数字")
                lo, hi = _int_or_none(row.get("min")), _int_or_none(row.get("max"))
                if (lo is not None and number < lo) or (hi is not None and number > hi):
                    raise ValueError(f"{where}.{name}.default 超出上下界")
                row["default"] = int(number) if row["type"] == "int" else number
    send = str(decl.get("send") or "").strip().lower()
    if send and str(row["type"]) != "select":
        raise ValueError(f"{where}.{name}.send 只对档位型参数有意义")
    return row


def _private_decl(name: str, decl: dict, where: str) -> dict:
    """厂商私有开关：必须自带中文 label，类型必须显式写清。"""
    label = str(decl.get("label") or "").strip()
    if not label:
        raise ValueError(
            f"{where}.{name} 不是标准参数，必须自带中文 label"
            "（标准参数见 param_standard.json；私有开关如 watermark / generate_audio 也一样）")
    kind = str(decl.get("type") or "").strip().lower()
    if not kind:
        raise ValueError(f"{where}.{name} 必须写 type（text / int / number / bool / select）")
    row: dict[str, Any] = {"label": label[:60], "type": kind}
    if decl.get("default") is not None:
        row["default"] = decl.get("default")
    if decl.get("hint"):
        row["hint"] = str(decl.get("hint"))[:200]
    for bound in ("min", "max", "step"):
        if decl.get(bound) is not None:
            row[bound] = decl.get(bound)
    if kind == "select":
        options = decl.get("options")
        if not isinstance(options, list) or not options:
            raise ValueError(f"{where}.{name}.options 必须是非空数组")
        # 选项里的附加字段（`aspect_value` / `tier` / `mp`）是画布把「比例 × 清晰度」
        # 分组渲染的依据，不能在这里拍平成 value/label 两个键。
        row["options"] = [dict(o) if isinstance(o, dict) else {"value": str(o), "label": str(o)}
                          for o in options]
        for opt in row["options"]:
            opt.setdefault("label", str(opt.get("value")))
    send = str(decl.get("send") or "").strip().lower()
    if send:
        row["send"] = send
    return row


def apply(kind: str, params: Any, where: str = "params", base: Any = None,
          strict: bool = True) -> dict[str, dict]:
    """把一份型号参数声明过成标准面；不合规直接 `ValueError`（装包时就红）。

    `base` 是同一型号所用**契约**的参数声明：型号层只写差异（少几档、默认值不同），
    中文名与档位表从契约层继承——否则每条型号都得把 label 抄一遍，抄漏一条就装不上。

    `strict=False` 只给「读已装好的包」用（`plugin_spec.manifest_of`）：老包里写着
    `ratio` / `seconds` 的仍然能跑，不至于升级一次就变成「配置损坏」；新装包一律
    `strict=True`，字段名必须标准。
    """
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise ValueError(f"{where} 必须是对象（参数名 → 声明）")
    table = facets(kind)
    inherited = base if isinstance(base, dict) else {}
    alias = _aliases()
    out: dict[str, dict] = {}
    for key, raw in params.items():
        name = str(key or "").strip()
        if strict and name in LEGACY:
            raise ValueError(
                f"{where}.{name} 是上游字段名，请改用标准名 {LEGACY[name]}"
                f"（同步改请求体里的 {{{{params.{name}}}}}）；"
                f"标准名见 param_standard.json 与插件规范 §5.3")
        decl = raw if isinstance(raw, dict) else {}
        parent = inherited.get(name)
        if isinstance(parent, dict):
            decl = {**parent, **decl}
        facet = table.get(name) or table.get(alias.get(name, ""))
        if facet is None:
            reason = _not_a_knob(name, "")
            if reason:
                raise ValueError(f"{where}.{name}：{reason}")
            out[name] = _private_decl(name, decl, where)
            continue
        reason = _not_a_knob(str(facet.get("id")), CONTROL.get(str(facet.get("type") or ""), ""))
        if reason:
            raise ValueError(f"{where}.{name}：{reason}")
        out[name] = _merge_standard(str(facet.get("id")), name, facet, decl, where)
    # 面板顺序也统一：按标准面的 facet 顺序排（比例 → 档位 → 时长 → 种子），
    # 私有开关一律排在最后。不按包作者的书写顺序——否则同一件事在两家排两处。
    ordered: dict[str, dict] = {}
    for fid in table:
        for src, target in alias.items():
            if target == fid and src in out:
                ordered[src] = out.pop(src)
                break
        if fid in out:
            ordered[fid] = out.pop(fid)
    ordered.update(out)
    return ordered

# 历史/已登记数据的口径：能转标准就转，转不了原样留着。
# 「登记」是个汇口——界面手填、向导、目录采纳、插件安装四条路都往 `providers.json` 写，
# 只有装包那一条过了上面那套校验（2026-12-09 用户在目录里采纳 6 条方舟型号，
# params 长成 `ratio/tier/duration` 且中文名就是键名，正是这条路）。所以写盘前再统一一次：
# 命中 facet 的补中文名与档位；认不出的私有参数**原样保留**——不能因为不标准就把用户的
# 型号改坏，也不能把 `prompt` 这类控件剔掉（对话与音频型号靠它拿正文）。


def normalize(kind: str, params: Any) -> dict[str, dict]:
    if not isinstance(params, dict) or not params:
        return {}
    out: dict[str, dict] = {}
    for name, decl in params.items():
        key = str(name or "").strip()
        row = decl if isinstance(decl, dict) else {"label": key, "type": "text"}
        try:
            out.update(apply(kind, {key: row}, "params", strict=False))
            continue
        except ValueError:
            pass
        # 老数据把枚举写成 `text` 的（`ratio` / `tier` 当年没有档位表）：类型让标准面重定，
        # 值本身仍是 "16:9" / "720p"，线上一字不改。时长不这样做——「时长要字符串」
        # 是有厂商真需要的，改成 int 会悄悄换掉线上类型。
        relaxed = dict(row)
        if key in ("ratio", "aspect_ratio", "tier"):
            relaxed.pop("type", None)
        try:
            out.update(apply(kind, {key: relaxed}, "params", strict=False))
        except ValueError:
            out[key] = row
    return out


# --------------------------------------------------------------------------
# 目录采纳的型号（`/v1/models` 批量登记那条路）没走 `apply()`，参数长成
# `resolution: {type:"text", hint:"如 480p / 1080p；留空用型号默认"}`——
# 应用页就是一个空输入框、占位符「按模板默认」，用户既不知道能填什么，填错就 400。
# 这里做两件只影响**界面**的事，线上的提交值与类型一个不动：
#   1. `suggest`：从 hint 里把「白名单值」抠出来（hint 是登记时照上游文档写的人话，
#      480p / 768p / 1440p、1k / 2k、jpeg / png、16:9 / 9:16 都在里面），前端把它摆成
#      「下拉 + 自定义…」，选得到、也还能手填。
#   2. 比例 / 档位写成 text 的老数据：标准面本来就有档位表（`facets()`），按标准面
#      摆成枚举（`normalize()` 同口径），值仍是原来那个字面量。
#     `seconds` / `duration` 不碰：「时长要字符串」是有厂商真需要的（见 PRESET_PARAMS 注释）。
SUGGEST_KEYS = ("resolution", "tier", "ratio", "aspect_ratio", "output_format",
                "format", "quality", "voice_id", "sample_rate")
_VALUE_TOKEN = re.compile(
    r"(?<![\w.])(?:\d{3,4}p|\d(?:\.\d)?k|jpe?g|png|webp|mp3|wav|pcm|flac|ogg_opus"
    r"|\d{1,2}\s*[:：]\s*\d{1,2})(?![\w.])", re.I)


def suggest_values(name: str, decl: Any) -> list[str]:
    """hint 里写到的白名单值，按出现顺序去重；没有就返回空表。"""
    if not isinstance(decl, dict) or name not in SUGGEST_KEYS:
        return []
    if str(decl.get("type") or "text").lower() != "text":
        return []                                   # select 自己就有 options
    hint = str(decl.get("hint") or "")
    if not hint:
        return []
    out: list[str] = []
    seen = set()
    for token in _VALUE_TOKEN.findall(hint):
        value = token.replace("：", ":").strip()
        key = value.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(value)
    return out
