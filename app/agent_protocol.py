# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 本模块就是工具协议的**数据层**：别名表、中文标签表、
# 摘要表。工具的权限分组仍只在 app/agent_store.TOOL_GROUPS 一处（前端 isAllowed 的依据），
# 这里只补「怎么显示给人看」；两边对齐由 tests/test_e2e.py:c187 的标签覆盖断言守住。
"""AI 助手的结构化工具协议：把正文里的 ```` ```agent-tool ```` 块解析成事件流。

**为什么解析要搬到服务端**（阶段 2 的核心改动）：

以前是模型把工具块写在正文里，浏览器收到整段文本后再用正则切一遍。这带来三个
改不掉的毛病，全都会落到用户眼前：

1. 工具卡片要等整段流结束才出现——用户盯着屏幕几十秒，不知道助手到底在干什么；
2. 前端只能把 `args` / 返回值原样 `JSON.stringify` 摊在聊天记录里，一屏全是花括号；
3. 工具块混在正文里，模型偶尔夹一句「好的，我来创建节点」再跟一个块，切完文本
   就碎了（半句在前、半句在后）。

服务端边收边切就没有这三个问题：正文增量照常往下推，工具块一闭合立刻变成一条
`step` 事件，前端可以把「准备做什么」当场画成卡片，执行完再把结果填回同一张卡。

事件形状（SSE 的 `data:` 一行一条）：

    {"type": "text", "delta": "…", "choices": [{"delta": {"content": "…"}}]}
    {"type": "step", "index": 1, "tool": "node.create", "label": "新建节点",
     "brief": "新建视频节点：雨夜街头", "args": {...}}
    {"type": "done"}

`text` 事件刻意同时带一份 OpenAI 形状的 `choices`：老前端（只认
`choices[0].delta.content`）拿到同一帧也能继续跑，升级不必两边同时上线。

这个模块只依赖标准库，不 import `config` / `agent_store`——分组（read/write/delete）
由前端从 `/api/agents` 下发的那份 `tools` 自己判，避免协议层出现第二份工具表。
"""
from __future__ import annotations

import json
import re

from . import agent_conduct
from typing import Any

FENCE = "```"
TOOL_INFO = "agent-tool"
# 模型（尤其 deepseek-chat 这类把 tools 退化为文本的模型）常把工具调用写成
# ```json 代码块、甚至无语言围栏。只认 agent-tool 的结果就是用户看到一屏花括号，
# 工具一次都没执行——所以这三种围栏都先按「工具候选」扣下来，闭合后再判定。
JSON_INFO = "json"
TOOL_FENCE_INFOS = frozenset({TOOL_INFO, JSON_INFO, ""})

# 模型自带的文本工具格式（2026-12-05 实测 DeepSeek 网页版）：正文里写成
#   <tool_call>node.create<tool_sep>{"node_type": "image", ...}</tool_call>
# 这是它自家页面的工具语法，跟我们教的 ```agent-tool 围栏不是一回事。不认它，
# 页面上只会出现一段 XML 和花括号，工具一步都不执行（用户看到的「助手光说不做」）。
# 这里按**文本工具格式**兜底解析，不绑定厂商：任何模型这样写都能被接住。
TAG_OPEN = "<tool_call>"
TAG_CLOSE = "</tool_call>"
TAG_SEP = "<tool_sep>"

_TAG_RE = re.compile(re.escape(TAG_OPEN) + r"(.*?)(?:" + re.escape(TAG_CLOSE)
                     + r"|(?=" + re.escape(TAG_OPEN) + r")|$)", re.DOTALL)

# 第三个文本工具格式（2026-12-09 实测「DeepSeek 接口 / deepseek-flash」）：tools 参数
# 我们有下发，它却不用 tool_calls 字段，而是把调用写成这种标签流进正文（分隔符是
# `<` + 两个全角竖线 U+FF5C + `DSML` + 两个全角竖线，下面用 _DSML_BAR 拼，不写字面量）：
#   <　DSML　 calls>
#   <　DSML　 invoke name="canvas.stats">
#   <　DSML　 parameter name="node_id">a-xxx</　DSML　 parameter>
#   </　DSML　 invoke>
#   </　DSML　 calls>
# 不认它，界面上就是一屏尖括号、工具一步不执行 —— 和 12-05 的 <tool_call> 是同一类
# 事故，所以同样按「文本工具格式」兜底，不绑定厂商。
_DSML_BAR = "\uff5c\uff5c"
DSML_OPEN = "<" + _DSML_BAR + "DSML" + _DSML_BAR
DSML_CALLS = DSML_OPEN + " calls>"
DSML_CALLS_END = "</" + _DSML_BAR + "DSML" + _DSML_BAR + " calls>"
_DSML_INVOKE_RE = re.compile(
    r"invoke\s+name=\"([^\"]+)\"\s*>(.*?)"
    r"(?=</[^>\n]{0,24}?invoke\s*>|</[^>\n]{0,24}?calls\s*>|\Z)", re.DOTALL)
_DSML_PARAM_RE = re.compile(
    r"parameter\s+name=\"([^\"]+)\"\s*>(.*?)</[^>\n]{0,24}?parameter\s*>", re.DOTALL)
ASK_TOOL = "ui.ask"      # 确认卡：不是动作，是「先把规格问清」的一步
MAX_RAW = 400          # 坏块的原文回显上限，避免一条脏数据把界面撑爆
MAX_ASK_GROUPS = 4
MAX_ASK_OPTIONS = 12

# 原生 function calling 的事件信封（服务端执行的工具）：正文里的工具块是给前端
# 执行的，而服务端执行的工具没有正文——用私用区字符包裹一条 JSON 事件，
# parser 识别后原样透传。私用区（U+E000/U+E001）自然语言不会出现，不会误伤。
EMBED_OPEN = "\uE000"
EMBED_CLOSE = "\uE001"


def embed_event(event: dict[str, Any]) -> str:
    """把一条结构化事件打包成可走文本流的信封（provider 用，前端无感）。"""
    return EMBED_OPEN + json.dumps(event, ensure_ascii=False) + EMBED_CLOSE


_EMBED_RX = re.compile(re.escape(EMBED_OPEN) + r"(.*?)" + re.escape(EMBED_CLOSE), re.DOTALL)


def plain_text(raw: str) -> str:
    """把「正文 + 信封」的混合流还原成正文：只留 ``type=text`` 的增量。

    信封是给流式聊天界面用的（思考过程 / 步骤卡 / 审批卡）。只想要一句话结果
    的调用方——画布节点提示词框的扩写 / 润色 / 翻译——把 provider 的增量直接
    拼起来，信封就成了正文：2026-12-10 现场，推理模型的思考增量被写进提示词框，
    8000 字全是 ``{"type": "thinking", "delta": …}``，真正的改写结果被挤出了上限。
    思考/步骤事件一律丢弃；未闭合的信封（脏数据）从出现处到结尾整段截掉，
    不能留半条 JSON 让用户看到花括号。
    """
    text = str(raw or "")
    out: list[str] = []
    pos = 0
    for hit in _EMBED_RX.finditer(text):
        out.append(text[pos:hit.start()])
        pos = hit.end()
        try:
            event = json.loads(hit.group(1))
        except ValueError:
            continue        # 坏信封：内容不可信，直接丢，别当正文
        if isinstance(event, dict) and event.get("type") == "text":
            out.append(str(event.get("delta") or ""))
    out.append(text[pos:])
    merged = "".join(out)
    cut = merged.find(EMBED_OPEN)
    if cut >= 0:
        merged = merged[:cut]
    return merged.replace(EMBED_CLOSE, "")


# 常见模型会按自然语言造工具名。归一放在服务端，前端拿到的永远是协议名。
ALIASES = {
    "get_node": "node.get", "read_node": "node.get", "list_nodes": "node.list",
    "create_node": "node.create", "add_node": "node.create",
    "move_node": "node.move", "update_node_position": "node.move",
    "connect_nodes": "node.connect", "connect_node": "node.connect",
    "generate": "node.generate", "delete_node": "node.delete",
    "rename_node": "node.rename", "search_assets": "asset.search",
}

LABELS = {
    "canvas.stats": "读取画布统计", "node.list": "列出节点", "node.get": "读取节点",
    "asset.search": "搜索资产", "prompt.set": "替换提示词", "prompt.append": "追加提示词",
    "node.create": "新建节点", "node.move": "移动节点", "node.rename": "重命名节点",
    "node.connect": "连接节点", "node.focus": "聚焦节点",
    "node.generate": "触发生成", "node.delete": "删除节点",
    "node.set_params": "改生成参数", "node.copy": "复制节点",
    "node.generate_many": "批量生成",     "flow.batch": "批量建镜头",
    "node.group": "编组节点", "assets.save": "存入资产库",
    "media.op": "图片旋转翻转", "media.crop": "裁剪图片",
    "media.frame": "视频截帧", "media.interpolate": "视频插帧",
    "media.upscale": "分辨率放大",
    "sys.check": "执行端体检",
    "h3.lint": "提示稿机检",
    "ui.ask": "向用户确认",
    # 流水线：一次执行 = 从这一步跑到那一步。单步只是把终点也定在同一步，
    # 所以 start 一个工具就能表达「整跑 / 跑一段 / 只跑一步」三种意图。
    "pipeline.start": "开跑流水线",
    "pipeline.status": "查流水线进度",
    "pipeline.confirm": "确认这一步",
    # 技能包：正文不进上下文，只有索引；读原文是分页的，所以是两个只读工具。
    "skill.files": "列技能包文件", "skill.read": "读技能包原文",
    # 服务端工具（agent_server_tools，原生 function calling）——标签与前端 TOOL_LABEL 对齐
    "listening_status": "执行端体检",
    "models_list": "列模型目录",
    "generation_submit": "提交生成任务",
    "task_get": "查任务详情",
    "task_list": "列最近任务",
    "task_cancel": "取消任务",
}

# 画布工具（点号协议名）：这类工具在**浏览器内存**里执行（__cagent.runTool），
# 服务端只负责把它们转成 step 事件下发，不自己执行。与前端 global-agent.js 的
# CANVAS_TOOLS、canvas-agent.js 的 runTool case 三处对齐。
CANVAS_TOOLS = frozenset({
    "canvas.stats", "node.list", "node.get", "asset.search",
    "prompt.set", "prompt.append", "sys.check",
    "node.create", "node.move", "node.rename", "node.connect", "node.focus",
    "node.generate", "node.delete", "node.set_params", "node.copy",
    "node.generate_many", "node.group", "flow.batch", "assets.save",
    "media.op", "media.crop", "media.frame", "media.interpolate", "media.upscale",
    "h3.lint", "pipeline.start", "pipeline.status", "pipeline.confirm",
    "skill.files", "skill.read",
})

# function calling 下模型可能用下划线名（live_spec 口径，如 node_create），
# 或自然语言别名（ALIASES）。统一归一到点号协议名，前后端只认一种。
_TOOL_ALIAS_UNDERSCORE = {
    "canvas_stats": "canvas.stats", "node_list": "node.list", "node_get": "node.get",
    "asset_search": "asset.search", "prompt_set": "prompt.set", "prompt_append": "prompt.append",
    "sys_check": "sys.check", "node_create": "node.create", "node_move": "node.move",
    "node_rename": "node.rename", "node_connect": "node.connect", "node_focus": "node.focus",
    "node_generate": "node.generate", "node_delete": "node.delete",
    "node_set_params": "node.set_params", "node_copy": "node.copy",
    "node_generate_many": "node.generate_many", "node_group": "node.group",
    "flow_batch": "flow.batch", "assets_save": "assets.save",
    "media_op": "media.op", "media_crop": "media.crop", "media_frame": "media.frame",
    "media_interpolate": "media.interpolate", "media_upscale": "media.upscale",
    "h3_lint": "h3.lint",
    "pipeline_start": "pipeline.start", "pipeline_status": "pipeline.status",
    "pipeline_confirm": "pipeline.confirm",
    "link_nodes": "node.connect", "node_create_many": "node.create",
    "node_update": "node.set_params", "node_resize": "node.move",
    "node_select": "node.focus", "flow_create": "flow.batch",
}


def normalize_tool_name(name: str) -> str:
    """把模型给的工具名（点号/下划线/别名）统一成点号协议名。"""
    name = str(name or "").strip()
    if name in ALIASES:
        return ALIASES[name]
    if name in _TOOL_ALIAS_UNDERSCORE:
        return _TOOL_ALIAS_UNDERSCORE[name]
    return name


def is_canvas_tool(name: str) -> bool:
    """归一后是否是画布工具（前端执行，服务端只转发）。"""
    return normalize_tool_name(name) in CANVAS_TOOLS


def tool_call_of(raw: str) -> tuple[str, dict[str, Any]] | None:
    """一段 JSON 是「已注册工具的调用」就返回 (协议名, 参数)，否则返回 None。"""
    try:
        obj = json.loads(str(raw or "").strip())
    except (TypeError, ValueError):
        return None
    if not isinstance(obj, dict):
        return None
    name = obj.get("tool") or obj.get("name")
    if not isinstance(name, str) or not name.strip():
        return None
    name = normalize_tool_name(name)
    if name not in _KNOWN_TOOLS:
        return None
    args = obj.get("args")
    return name, (args if isinstance(args, dict) else {})


def tagged_call_of(body: str) -> tuple[str, dict[str, Any]] | None:
    """解析 `<tool_call>名字<tool_sep>{...}</tool_call>` 的**内部**。

    两种写法都收：
      * `名字<tool_sep>{参数}` —— 网页版模型的默认写法，参数就是 args 本体；
      * `{"tool": "名字", "args": {...}}` —— 有的模型会在标签里再包一层 JSON。

    名字走 `normalize_tool_name`（点号 / 下划线 / 自然语言别名都归一），
    但**不校验是否在工具清单里**：清单外的名字交给前端报「未知工具」，
    这一步只负责把「模型说了要调什么」原样翻译出来。
    """
    raw = str(body or "").strip()
    if not raw:
        return None
    if TAG_SEP in raw:
        name, _, rest = raw.partition(TAG_SEP)
        name = normalize_tool_name(name.strip().strip('"').strip("'"))
        if not name or len(name) > 64:
            return None
        try:
            obj = json.loads(rest.strip())
        except (TypeError, ValueError):
            return None
        if not isinstance(obj, dict):
            return None
        args = obj.get("args") if isinstance(obj.get("args"), dict) else obj
        return name, args
    parsed = tool_call_of(raw)
    if parsed:
        return parsed
    try:
        obj = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(obj, dict):
        return None
    name = normalize_tool_name(str(obj.get("name") or ""))
    if not name:
        return None
    args = obj.get("args")
    return name, (args if isinstance(args, dict) else {})


def dsml_calls(block: str) -> list[tuple[str, dict[str, Any]]]:
    """把一段 DSML 调用翻成 `[(工具名, args)]`。

    只做「模型说了要调什么」的翻译：名字走 `normalize_tool_name`，参数值能当 JSON
    解析就转成数字/布尔，否则保持字符串。呼叫块外层有没有 `calls` 包裹都能收，
    因为实测有的模型会省掉外层、只发 `invoke`。
    """
    out: list[tuple[str, dict[str, Any]]] = []
    for hit in _DSML_INVOKE_RE.finditer(str(block or "")):
        name = normalize_tool_name(hit.group(1).strip())
        if not name or len(name) > 64:
            continue
        args: dict[str, Any] = {}
        for p in _DSML_PARAM_RE.finditer(hit.group(2) or ""):
            key = p.group(1).strip()
            if not key:
                continue
            raw = (p.group(2) or "").strip()
            try:
                args[key] = json.loads(raw)
            except (TypeError, ValueError):
                args[key] = raw
        out.append((name, args))
    return out


KIND_TEXT = {
    "prompt": "提示词", "image": "图片", "video": "视频片段", "audio": "音色",
    "asset": "素材",
}

def _short(value: Any, limit: int = 32) -> str:
    flat = " ".join(str(value or "").split())
    if len(flat) <= limit:
        return flat
    return flat[:limit - 1] + "…"


def _brief_create(args: dict[str, Any]) -> str:
    type_id = str(args.get("type_id") or "").strip()
    if type_id:
        # 自定义类型的显示名只有页面知道（__extNodes 的声明），服务端不抄一份；
        # 步骤卡写类型 id 至少能追到是哪一类，比误报成「提示词节点」强。
        return f"新建自定义节点 {type_id}"
    kind = KIND_TEXT.get(str(args.get("node_type") or "prompt"), "提示词")
    text = _short(args.get("text"), 26)
    return f"新建{kind}节点" + (f"：{text}" if text else "")


def _brief_move(args: dict[str, Any]) -> str:
    rows = args.get("nodes")
    count = len(rows) if isinstance(rows, list) and rows else 1
    return f"移动 {count} 个节点"


def _brief_prompt(args: dict[str, Any]) -> str:
    size = len(str(args.get("text") or ""))
    return f"{size} 字的新提示词"


def _brief_query(args: dict[str, Any]) -> str:
    text = _short(args.get("query"), 22)
    return f"「{text}」" if text else ""


def _brief_params(args: dict[str, Any]) -> str:
    params = args.get("params")
    if not isinstance(params, dict) or not params:
        return ""
    return " · ".join(f"{k}={v}" for k, v in list(params.items())[:3])


def _brief_batch(args: dict[str, Any]) -> str:
    shots = args.get("shots")
    count = len(shots) if isinstance(shots, list) else 0
    return f"{count} 个镜头" if count else ""


# 摘要只回答一个问题：这一步在动什么。细节留给执行结果和执行后的字段卡。
BRIEFS = {
    "canvas.stats": lambda a: "统计节点与连线",
    "node.list": lambda a: "按条件筛选" + (_brief_query(a) or ""),
    "node.get": lambda a: "读取一个节点的详情",
    "asset.search": lambda a: "搜索素材" + (_brief_query(a) or ""),
    "prompt.set": _brief_prompt,
    "prompt.append": lambda a: "在现有提示词后追加 " + _brief_prompt(a),
    "node.create": _brief_create,
    "node.move": _brief_move,
    "node.rename": lambda a: f"改名为「{_short(a.get('name'), 18)}」",
    "node.connect": lambda a: f"{a.get('from') or '?'} → {a.get('to') or '?'}",
    "node.focus": lambda a: "把视图移到该节点",
    "node.generate": lambda a: "提交到生成队列",
    "node.delete": lambda a: "从画布移除",
    "node.set_params": _brief_params,
    "node.copy": lambda a: f"复制 {len(a.get('node_ids') or []) or 1} 个节点",
    "node.generate_many": lambda a: f"{len(a.get('node_ids') or [])} 个节点排队生成",
    "flow.batch": _brief_batch,
    "node.group": lambda a: f"把 {len(a.get('node_ids') or []) or 1} 个节点归到「{_short(a.get('name'), 14)}」",
    "assets.save": lambda a: "把节点产物存进资产库",
    "h3.lint": lambda a: f"机检 {len(str(a.get('text') or ''))} 字",
    "pipeline.start": lambda a: (f"跑「{_short(a.get('pipeline_id'), 18)}」"
                                 + (f"到「{_short(a.get('stop_after'), 12)}」止"
                                    if a.get("stop_after") else
                                    (f"只跑「{_short(a.get('only_step'), 12)}」"
                                     if a.get("only_step") else ""))),
    "pipeline.status": lambda a: ("查执行进度" if a.get("run_id") else "列最近的执行"),
    "pipeline.confirm": lambda a: (f"{'重跑' if a.get('action') == 'rerun' else '确认'}"
                                   f"「{_short(a.get('step_id'), 14)}」"),
}


def brief_of(name: str, args: dict[str, Any] | None = None) -> str:
    fn = BRIEFS.get(str(name or ""))
    if not fn:
        return ""
    try:
        return str(fn(args or {}) or "")
    except (AttributeError, TypeError, ValueError):
        return ""       # 参数字段长得不标准时别让摘要拖垮整条流


def label_of(name: str) -> str:
    return LABELS.get(str(name or ""), str(name or "工具"))


# 参数契约：name! 必填；name? 可省（省略时默认作用于当前选中节点）。
# 这份表存在的理由：模型以前只收到「画布概览 + 节点清单」，从没收到过工具说明，
# 名字和参数全靠猜 —— 猜错就报「未支持的工具」，用户看到的就是「一问就错」。
TOOL_ARGS = {
    "canvas.stats": "",
    "node.list": "query?, type?, limit?",
    "node.get": "node_id?",
    "asset.search": "query!, kind?, limit?",
    "prompt.set": "node_id?, text!",
    "prompt.append": "node_id?, text!",
    "node.create": "node_type? | type_id?, text?, name?, x?, y?, connect_from?, materials?",
    "node.move": "node_id? | node_ids?, x?, y?, dx?, dy?",
    "node.rename": "node_id?, name!",
    "node.connect": "from!, to!",
    "node.focus": "node_id?",
    "node.generate": "node_id?, wait?",
    "node.delete": "node_id?",
    "node.set_params": "node_id? | node_ids!, params!",
    "node.copy": "node_id? | node_ids?, count?, dx?, dy?",
    "node.group": "node_id? | node_ids!, name?",
    "node.generate_many": "node_id? | node_ids!",
    "flow.batch": "shots!, stages?",
    "assets.save": "node_id? | node_ids!",
    "media.op": "node_id?, op!",
    "media.crop": "node_id?, rect!",
    "media.frame": "node_id?, at?, seconds?",
    "media.interpolate": "node_id?, multiplier?",
    "media.upscale": "node_id?（仅图片节点）, scale?",
    "sys.check": "limit?",
    "h3.lint": "text!, duration?, aspect?",
    "ui.ask": "title!, note?, submit?, groups!",
    "pipeline.start": "pipeline_id!, canvas_id!, source?, only_step?, stop_after?",
    "pipeline.status": "run_id?, canvas_id?, limit?",
    "pipeline.confirm": "run_id!, step_id!, action?, edits?",
    "skill.files": "pack!",
    "skill.read": "pack!, path!, cursor?, limit?",
}

# 已知工具名 = 标签表 ∪ 参数表 ∪ 所有别名。只在**候选围栏**里认这些名字：
# 模型在普通 json 代码块里举例 {"tool": "foo"} 不该被当动作执行，
# 而真工具写成 node_get / create_node 时又必须接住。
# 放在这里是因为 TOOL_ARGS 到这一行才定义完（tool_call_of 运行时才用到）。
_KNOWN_TOOLS = frozenset(
    set(LABELS) | set(TOOL_ARGS) | set(ALIASES.values()) | set(_TOOL_ALIAS_UNDERSCORE.values()))


TOOL_USAGE = {
    "canvas.stats": "画布概况：节点数 / 连线数 / 类型分布 / 当前选中",
    "node.list": "按关键字或类型检索节点，返回 id 与名称",
    "node.get": "读一个节点的完整参数、提示词、上游输入与下游去向",
    "asset.search": "在资产库按关键字搜图片 / 视频",
    "prompt.set": "整段覆盖节点提示词（不是追加）",
    "prompt.append": "在节点提示词末尾追加一段",
    "node.create": "新建节点：type_id 取自定义类型 id（如 local.video-compose 合成台）；否则 node_type 取 prompt / image / video / audio / asset（asset 配 materials 把已有成片或音频放上画布当下游参考）",
    "node.move": "移动节点：给绝对 x/y，或相对 dx/dy",
    "node.rename": "重命名节点",
    "node.connect": "把 from 节点连到 to 节点（from 的产物成为 to 的上游）",
    "node.focus": "选中并聚焦到该节点",
    "node.generate": "触发该节点生成；要等产物就显式 wait:true",
    "node.delete": "从画布删除节点（连带它的连线）",
    "node.set_params": "改生成参数（模型 / 时长 / 画幅 / seed 等）",
    "node.copy": "复制节点，可指定份数与偏移",
    "node.group": "把若干节点归到一组",
    "node.generate_many": "多个节点一次性排队生成",
    "flow.batch": "按镜头清单批量建节点（一次最多 24 个镜头）",
    "assets.save": "把节点产物存入资产库",
    "media.op": "图片旋转 / 翻转：op 取 rot-l / rot-r / flip-h / flip-v，"
                "产物落新节点，原图不动",
    "media.crop": "按矩形裁剪图片：rect = { x, y, w, h }（原图像素坐标），产物落新节点",
    "media.frame": "视频截帧：at 取 first / last / time（time 时 seconds 必填），"
                   "产物是一张新图片节点（后端 ffmpeg 抽帧）",
    "media.interpolate": "RIFE 插帧：multiplier 取 2 或 3（帧率翻倍 / 三倍）。"
                         "返回 task_id，进度用 generation_status 查",
    "media.upscale": "VOSR2 分辨率放大（仅图片节点）：scale 取 2 或 3；"
                     "目标长边 = 原图长边 × scale（按 64 取整，夹 1024–8192）。"
                     "返回 task_id，进度用 generation_status 查，出片后新节点自动落画布",
    "sys.check": "体检执行端：队列积压、最近失败任务与修法；生成异常时先调它再下结论",
    "h3.lint": "机检一段 H3 提示稿（H1–H36）：字段集与顺序、镜行时间轴、词根污染、"
               "越轴、图槽越界、开门抢跑、分身、氛围层缺失。出稿后先自检再交付；"
               "有 FAIL 必须改完重检，不能只解释",
    "ui.ask": "开跑前把规格一次问全（勾选资产、选风格/画幅/厂商）。不产生副作用，"
              "groups 每项 {key,label,multi,options:[{value,label,desc,checked}]}；"
              "用户确认后你会收到一条「【已确认的选择】」消息，按它执行，不要再追问",
    "pipeline.start": "按配置的流程建一次执行并开跑（在后台跑，关页面不断）。"
                      "整跑不填 only_step / stop_after；只跑一步填 only_step；"
                      "跑到某步为止填 stop_after。遇到确认点会停在 awaiting，"
                      "此时把 waiting_step 的 note 与选项转述给用户，等他用 "
                      "pipeline.confirm 表态后才能继续",
    "pipeline.status": "查执行进度：每步状态、卡在等谁、失败原因、产物摘要。"
                       "用户问「跑到哪了」「为什么停了」先调这个再回答",
    "pipeline.confirm": "在停在确认点的那一步表态。approve 放行并继续；"
                        "keep 沿用旧产物（上游变了但这次不重做）；rerun 重跑这一步"
                        "并把下游标过期。edits 可带 {params:{...}} 或 {artifacts:{...}}",
    "skill.files": "列一个技能包里的全部文件（相对路径 + 字节数）。"
                   "上下文里只有索引，正文要靠它找到路径再读",
    "skill.read": "分页读技能包里的原文（.md / .txt / .json），一字不改。"
                  "返回 next_cursor 就带着它接着读，直到 complete=true；"
                  "文件被改过旧游标会失效，从头再读一遍。写产物前必须先读到该读的原文，"
                  "禁止凭印象复述规则",
}


def ask_event(args: dict[str, Any], seq: int = 1) -> dict[str, Any]:
    """把模型给的分组剪成前端能直接渲染的确认卡事件。

    剪枝不是洁癖：模型偶尔会一次给 8 组、每组 20 个选项，确认卡比聊天记录
    还长，用户直接关掉。「最多 4 组 × 12 项」是能一屏看完的上限。

    为什么是模块函数而不是解析器的私有方法：原生 function calling 那条路上
    `ui.ask` 是**函数调用**，不走正文解析，provider 要能产出同一个事件形状。
    """
    groups: list[dict[str, Any]] = []
    raw = args.get("groups")
    for group in (raw if isinstance(raw, list) else [])[:MAX_ASK_GROUPS]:
        if not isinstance(group, dict):
            continue
        options = []
        rows = group.get("options")
        for opt in (rows if isinstance(rows, list) else [])[:MAX_ASK_OPTIONS]:
            if not isinstance(opt, dict):
                continue
            options.append({
                "value": _short(opt.get("value") or opt.get("label"), 60),
                "label": _short(opt.get("label") or opt.get("value"), 60),
                "desc": _short(opt.get("desc"), 80),
                "checked": bool(opt.get("checked")),
            })
        if not options:
            continue
        groups.append({
            "key": _short(group.get("key"), 24) or f"g{len(groups) + 1}",
            "label": _short(group.get("label"), 40),
            "multi": group.get("multi") is not False,
            "options": options,
        })
    return {"type": "ask", "id": f"ask-{max(1, int(seq or 1))}",
            "title": _short(args.get("title"), 60) or "确认一下",
            "note": str(args.get("note") or "")[:800],
            "submit": _short(args.get("submit"), 20) or "确认，开始",
            "groups": groups}


def protocol_doc(groups: dict[str, str] | None = None, *, native: bool = False,
                 dual: bool = False) -> str:
    """给模型看的工具协议说明。

    `groups` 就是 `agent_store.TOOL_GROUPS`（工具名 → read/write/delete），传进来
    只用来分组展示与过滤，避免协议层自己再存一份权限表。不传则全部按 unknown 列出。
    返回值会被拼进系统提示，所以保持紧凑：一行一个工具，不铺长句。

    `native=True`：这一轮工具已经作为函数下发（原生 function calling）。此时
    **必须**去掉「只输出 ```agent-tool 围栏」那句——留着会让模型既发函数调用
    又发围栏，同一个动作执行两遍；照抄围栏名的还会去调一个不存在的 `agent-tool`。

    `dual=True`：上下文在 provider 决定「本轮到底有没有 tools」之前就拼好了，
    所以不能二选一写死。此时写一份**条件式**说明：有 tools 就函数调用，没有才用
    围栏；同时明确禁止在正文里贴 JSON 代码块/裸 JSON。2026-11-23 的现场就是
    两份相反指令同时进系统提示，模型折中成 ```json 工具块，前端原样显示成花括号。
    """
    groups = groups or {}
    order = ("read", "write", "delete")
    title = {"read": "读取（直接执行）", "write": "写入（需用户确认）",
             "delete": "删除（需用户确认）"}
    if dual:
        lines = [
            "【工具调用规则】本轮工具若已作为函数（tools）下发，就**直接发起函数调用**；"
            "只有明确没有 tools 参数时，才输出一个 ```agent-tool 围栏写 JSON。",
            "**任何情况下都不要**在正文里贴 ```json 代码块或裸 JSON 形式的工具调用"
            "（例如 `{\"tool\": \"node.get\", \"args\": {}}`）——那不会被执行，用户只会"
            "看到一堆花括号，助手也不会接着往下做。",
            "硬规则：",
            "1. 工具名只能取下面列出的（函数调用取函数清单里的名字），写了清单外的会被直接拒。",
            "2. 不确定节点 id 就先 canvas.stats / node.list 拿真实 id，不要凭记忆猜。",
            "3. 同一个工具报错后不要原样重试，先换手段（改参数或先读再写）。",
            "4. 一轮最多 4 个动作；参数里 name! 必填，name? 可省"
            "（省略时默认作用于当前选中节点）。",
            "5. 开跑前要用户拍板（勾哪些资产、什么风格/画幅、用哪个厂商/模型）时，"
            "调 ui.ask 出一张确认卡（无 tools 时用 agent-tool 围栏），"
            "等收到「【已确认的选择】」再动手；不要边做边回头问。",
            "6. 生成会花钱：第一次调 node.generate / node.generate_many /"
            " flow.batch(auto_run) / generation_submit / pipeline.start 之前，必须先用"
            " ui.ask 让用户确认「模型 + 画幅/时长」。模型选项写节点当前模型"
            "（node.get 返回的 model）与上下文里的「可用图片模型」，文生图节点只列"
            "不带 [编辑] 的模型；用户在本轮已明确指定模型和画幅时才可直接开跑。",
            "备用协议示例（仅本轮没有 tools 时用）：",
            '```agent-tool\n{"tool": "node.get", "args": {"node_id": "img_xxxx"}}\n```',
            "可用工具：",
        ]
    elif native:
        lines = [
            "【画布工具】下面这些工具已经作为函数（tools）直接提供：要做动作就直接发起"
            "函数调用。**不要**再输出 ```agent-tool 代码块——那是给不支持函数调用的"
            "运行环境准备的备用协议，当前不适用；也不要发明 `agent-tool` 这个函数名。",
            "硬规则：",
            "1. 工具名只能取下面列出的（也就是函数清单里的名字），写了清单外的会被直接拒。",
            "2. 不确定节点 id 就先 canvas.stats / node.list 拿真实 id，不要凭记忆猜。",
            "3. 同一个工具报错后不要原样重试，先换手段（改参数或先读再写）。",
            "4. 一轮最多 4 个动作；参数里 name! 必填，name? 可省"
            "（省略时默认作用于当前选中节点）。",
            "5. 开跑前要用户拍板（勾哪些资产、什么风格/画幅、用哪个厂商/模型）时，"
            "调 ui.ask 出一张确认卡，等收到「【已确认的选择】」再动手；不要边做边回头问。",
            "6. 生成会花钱：第一次调 node.generate / node.generate_many /"
            " flow.batch(auto_run) / generation_submit / pipeline.start 之前，必须先用"
            " ui.ask 让用户确认「模型 + 画幅/时长」。模型选项写节点当前模型"
            "（node.get 返回的 model）与上下文里的「可用图片模型」，文生图节点只列"
            "不带 [编辑] 的模型；用户在本轮已明确指定模型和画幅时才可直接开跑。",
            "可用工具：",
        ]
    else:
        lines = [
            "【画布工具协议】要在画布上做动作时，**只**输出一个 ```agent-tool 围栏，内容是 JSON：",
            '```agent-tool\n{"tool": "node.get", "args": {"node_id": "img_xxxx"}}\n```',
            "硬规则：",
            "1. 工具名只能取下面列出的；写了清单外的名字会直接被拒，不要自行发明。",
            "2. 不确定节点 id 就先 node.list / canvas.stats 拿真实 id，不要凭记忆猜。",
            "3. 同一个工具报错后不要原样重试，先换手段（改参数或先读再写）。",
            "4. 一轮最多 4 个工具块；参数里 name! 表示必填，name? 表示可省"
            "（省略时默认作用于当前选中节点）。",
            "5. 开跑前要用户拍板（勾哪些资产、什么风格/画幅、用哪个厂商/模型）时，"
            "先发 ui.ask 出一张确认卡，等收到「【已确认的选择】」再动手；不要边做边回头问。",
            "6. 生成会花钱：第一次调 node.generate / node.generate_many /"
            " flow.batch(auto_run) / generation_submit / pipeline.start 之前，必须先用"
            " ui.ask 让用户确认「模型 + 画幅/时长」。模型选项写节点当前模型"
            "（node.get 返回的 model）与上下文里的「可用图片模型」，文生图节点只列"
            "不带 [编辑] 的模型；用户在本轮已明确指定模型和画幅时才可直接开跑。",
            "   ui.ask 示例：",
            '```agent-tool\n{"tool": "ui.ask", "args": {"title": "开始生成前确认", '
            '"note": "已从剧本提取到 6 项资产", "submit": "确认，开始生成", "groups": ['
            '{"key": "assets", "label": "本次生成哪些资产", "multi": true, "options": '
            '[{"value": "role:su", "label": "角色·苏冷衿", "desc": "人物四视图", "checked": true}]}, '
            '{"key": "ratio", "label": "画幅", "multi": false, "options": '
            '[{"value": "1:1", "label": "1:1 1024×1024", "checked": true}]}]}}\n```',
            "可用工具：",
        ]
    buckets: dict[str, list[str]] = {key: [] for key in order}
    for name in sorted(TOOL_ARGS):
        bucket = str(groups.get(name) or "")
        if bucket not in buckets:
            continue        # 没有权限分组的名字不下发：模型看到就会去调，然后被拦
        buckets[bucket].append(f"  - {name}({TOOL_ARGS[name]})：{TOOL_USAGE.get(name, '')}")
    for key in order:
        if buckets[key]:
            lines.append(f"{title[key]}：")
            lines.extend(buckets[key])
    return "\n".join(lines)


def text_event(chunk: str) -> dict[str, Any]:
    """正文增量：新前端读 `delta`，老前端读 `choices`，一帧两用。"""
    return {"type": "text", "delta": chunk, "choices": [{"delta": {"content": chunk}}]}


def _bad_event(index: int, raw: str) -> dict[str, Any]:
    return {"type": "step", "index": index, "tool": "", "label": "工具调用没读懂",
            "brief": _short(raw, 80), "args": {}, "bad": True,
            "error": "工具块不是合法 JSON，已跳过（不影响后面的回复）"}


class ToolStreamParser:
    """流式切片器：吃任意长度的正文增量，吐出 text / step 事件。

    状态只有两个：`_buf`（还没决定归属的尾巴）和 `_block`（正在累积的工具块正文）。
    关键点是**回溯安全**：围栏是三个反引号，可能被切在两个 chunk 之间
    （前一块以 "`" 结尾），所以文本态必须把结尾的 1–2 个反引号留在缓冲区里，
    否则拼回来就不是围栏了——那是「工具卡片时有时无」的经典成因。
    """

    def __init__(self) -> None:
        self._buf = ""
        self._block: str | None = None
        self._head = ""          # 候选围栏的开头一行（不是工具时要原样还回正文）
        self._agent_block = False  # agent-tool 围栏：坏 JSON 也要报成坏步骤
        self._index = 0
        self._asks = 0

    # ---------------------------------------------------------------- 对外

    def feed(self, chunk: str) -> list[dict[str, Any]]:
        text = str(chunk or "")
        if text.startswith(EMBED_OPEN):
            return self._embed(text, final=False)
        self._buf += text
        return self._drain(final=False)

    def close(self) -> list[dict[str, Any]]:
        if self._buf.lstrip().startswith(EMBED_OPEN):
            return self._embed(self._buf, final=True)
        return self._drain(final=True)

    def _embed(self, text: str, final: bool) -> list[dict[str, Any]]:
        """信封态：provider 单独 yield 的一条嵌入事件，原样透传。

        不完整（切在两个 chunk 之间）就留在缓冲区等下一个；final 还不完整
        说明是脏数据，丢弃不产出，别把半条 JSON 撑到前端。
        """
        end = text.find(EMBED_CLOSE)
        if end < 0:
            if not final:
                self._buf = text
                return []
            self._buf = ""
            return []
        self._buf = ""
        raw = text[len(EMBED_OPEN):end]
        rest = text[end + len(EMBED_CLOSE):]
        out: list[dict[str, Any]] = []
        try:
            event = json.loads(raw)
            if isinstance(event, dict):
                out.append(event)
        except ValueError:
            pass
        if rest.strip():
            out.extend(self.feed(rest))
        return out

    # ---------------------------------------------------------------- 内部

    def _drain(self, final: bool) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        while True:
            if self._block is not None:
                if not self._step_block(out, final):
                    break
                continue
            if not self._step_text(out, final):
                break
        return out

    def _step_block(self, out: list[dict[str, Any]], final: bool) -> bool:
        """工具块态：等到闭合围栏才产出 step；`final` 时把残缺块吐成坏步骤。

        注意这里把 `_block` 和 `_buf` 拼成一个整体再找围栏：闭合围栏本身也可能
        被切在 chunk 之间（一个字符一个字符地来），只搜 `_buf` 会永远找不到它，
        表现就是「工具卡片不出来、正文也停在那里」。
        """
        whole = (self._block or "") + self._buf
        self._buf = ""
        start = max(0, len(self._block or "") - 2)      # 只回看 2 字，避免整块重扫
        end = whole.find(FENCE, start)
        if end < 0:
            self._block = whole
            if not final:
                return False
            # 没闭合的候选块：agent-tool 按坏步骤报；json/无语言围栏本来就是
            # 普通代码，原样还给正文，别把用户的一段示例 JSON 变成「工具失败」。
            if self._agent_block:
                self._emit_bad(out, whole)
            else:
                out.append(text_event(self._head + whole))
            self._block, self._head, self._agent_block = None, "", False
            return False
        body = whole[:end]
        self._buf = whole[end + len(FENCE):]
        # 闭合围栏后面的换行一律原样留着：切块位置随 chunk 大小变化，这里只要
        # 做「吃掉一个换行」这种位置相关的处理，逐字符喂和整段喂就会差出空行来。
        # 多余空行在渲染时会被 markdown 折叠，一致性比省一个 \n 重要。
        head, agent_block = self._head, self._agent_block
        self._block, self._head, self._agent_block = None, "", False
        if not agent_block and tool_call_of(body) is None:
            # 普通 json / 无语言代码块：一字不动地还给正文。
            out.append(text_event(head + body + FENCE))
            return True
        self._emit_step(out, body)
        return True

    def _step_text(self, out: list[dict[str, Any]], final: bool) -> bool:
        """文本态：返回 False 表示数据不够、等下一个 chunk。"""
        fence = self._buf.find(FENCE)
        tag = self._buf.find(TAG_OPEN)
        dsml = self._buf.find(DSML_OPEN)
        if dsml >= 0 and (fence < 0 or dsml < fence) and (tag < 0 or dsml < tag):
            return self._step_dsml(out, final, dsml)
        if tag >= 0 and (fence < 0 or tag < fence):
            return self._step_tag(out, final, tag)
        if fence < 0:
            hold = _hold_len(self._buf)
            body = self._buf[:-hold] if hold else self._buf
            self._buf = self._buf[len(body):]
            if body:
                out.append(text_event(body))
            return False
        if fence > 0:
            out.append(text_event(self._buf[:fence]))
            self._buf = self._buf[fence:]
            return True
        nl = self._buf.find("\n")
        if nl < 0:
            # 还没换行：分不清是 ```json 还是 ```agent-tool。攒到 32 字还等不到
            # 换行，就当普通文本放行，别让一道错围栏把整条回复卡住。
            if not final and len(self._buf) <= 32:
                return False
            out.append(text_event(self._buf[:len(FENCE)]))
            self._buf = self._buf[len(FENCE):]
            return True
        info = self._buf[len(FENCE):nl].strip().lower()
        head = self._buf[:nl + 1]
        self._buf = self._buf[nl + 1:]
        if info in TOOL_FENCE_INFOS:
            self._block = ""
            self._head = head
            self._agent_block = info == TOOL_INFO
            return True
        out.append(text_event(head))     # 普通代码块原样透传，摘要里的 ```python 不算工具
        return True

    def _step_tag(self, out: list[dict[str, Any]], final: bool, start: int) -> bool:
        """`<tool_call>` 标签态：闭合后才产出 step，标签前的正文先放出去。

        标签也可能被切在 chunk 之间。文本态那边靠 `_hold_len` 把结尾可能长成
        `<tool_call` 的前缀留在缓冲区，所以进到这里时 `start` 一般都是 0；
        非 0 说明前面还有正文，先吐出去，下一轮再处理标签本身。
        """
        if start > 0:
            out.append(text_event(self._buf[:start]))
            self._buf = self._buf[start:]
            return True
        end = self._buf.find(TAG_CLOSE)
        if end < 0:
            if not final:
                return False
            # 没闭合：网页版经常整轮都不写 `</tool_call>`（实测 2026-12-05），
            # 而且一轮里可能连着两个未闭合标签。按标签切开逐段解析，能救回
            # 就执行；解析不了的段原样还给正文（可能只是模型在正文里提到它）。
            return self._flush_tags(out)
        body = self._buf[len(TAG_OPEN):end]
        self._buf = self._buf[end + len(TAG_CLOSE):]
        parsed = tagged_call_of(body)
        if parsed is None:
            out.append(text_event(TAG_OPEN + body + TAG_CLOSE))
        else:
            self._emit_call(out, parsed[0], parsed[1])
        return True

    def _step_dsml(self, out: list[dict[str, Any]], final: bool, start: int) -> bool:
        """DSML 标签态：等 `calls` 收尾标签出现才结算；在此之前一字不发。

        和 `<tool_call>` 一样，收尾标签常被切在 chunk 之间，所以没等到就继续攒。
        到 `final` 还没收尾的，按「已经写出来的 invoke」尽量救 —— 12-05 的教训是
        「没闭合就整段丢」会让模型白想一轮。
        """
        if start > 0:
            out.append(text_event(self._buf[:start]))
            self._buf = self._buf[start:]
            return True
        end = self._buf.find(DSML_CALLS_END)
        if end >= 0:
            stop = end + len(DSML_CALLS_END)
            block = self._buf[:stop]
            self._buf = self._buf[stop:]
            self._emit_dsml(out, block)
            return True
        if not final:
            return False
        block, self._buf = self._buf, ""
        self._emit_dsml(out, block)
        return False

    def _emit_dsml(self, out: list[dict[str, Any]], block: str) -> None:
        """一条都翻不出来就原样还给正文：可能只是模型在正文里提到这种写法。"""
        calls = dsml_calls(block)
        if not calls:
            out.append(text_event(block))
            return
        for name, args in calls:
            self._emit_call(out, name, args)

    def _flush_tags(self, out: list[dict[str, Any]]) -> bool:
        """收尾时统一处理没闭合的 `<tool_call>`（可能多条）。

        正则按「到 `</tool_call>` 或到结尾」匹配，标签之间的正文原样保留：
        模型经常写成 `<tool_call>A<tool_sep>{...}` 换行再接 `<tool_call>B...`，
        整段当一条 JSON 解析必然失败，于是一个动作都不执行。
        """
        text = self._buf
        self._buf = ""
        pos = 0
        for hit in _TAG_RE.finditer(text):
            if hit.start() > pos:
                out.append(text_event(text[pos:hit.start()]))
            body = hit.group(1)
            parsed = tagged_call_of(body)
            if parsed is None:
                out.append(text_event(text[hit.start():hit.end()]))
            else:
                self._emit_call(out, parsed[0], parsed[1])
            pos = hit.end()
        if pos < len(text):
            out.append(text_event(text[pos:]))
        return False

    def _emit_step(self, out: list[dict[str, Any]], body: str) -> None:
        raw = str(body or "").strip()
        try:
            obj = json.loads(raw)
        except ValueError:
            self._emit_bad(out, raw)
            return
        if not isinstance(obj, dict) or not str(obj.get("tool") or "").strip():
            self._emit_bad(out, raw)
            return
        name = normalize_tool_name(str(obj.get("tool") or "").strip())
        args = obj.get("args")
        if not isinstance(args, dict):
            args = {}
        self._emit_call(out, name, args)

    def _emit_call(self, out: list[dict[str, Any]], name: str, args: dict[str, Any]) -> None:
        """两条路（围栏 / `<tool_call>` 标签）共用的一步：产出 step 事件。"""
        if name == ASK_TOOL:
            # 确认卡不是动作：不进步骤列表，也不占 step 序号
            out.append(self._ask_event(args if isinstance(args, dict) else {}))
            return
        self._index += 1
        args = args if isinstance(args, dict) else {}
        out.append({"type": "step", "index": self._index, "tool": name,
                    "label": label_of(name), "brief": brief_of(name, args), "args": args})

    def _ask_event(self, args: dict[str, Any]) -> dict[str, Any]:
        """确认卡事件：剪枝规则见模块级 `ask_event`（原生工具那条路也用它）。"""
        self._asks += 1
        return ask_event(args, self._asks)

    def _emit_bad(self, out: list[dict[str, Any]], raw: str) -> None:
        self._index += 1
        out.append(_bad_event(self._index, str(raw or "")[:MAX_RAW]))


def _hold_len(buf: str) -> int:
    """结尾有多少字符必须留给下一个 chunk 判定。

    两类回溯：反引号（0–2 个，围栏可能被切开）与文本工具格式的开头
    （`<tool_call>` / DSML —— 模型逐字吐标签时，`<tool_c`、`<` 加一个全角竖线
    这种半截不能先当正文发出去，否则拼回来就不是标签了，工具又变成「光说不动」）。
    """
    count = 0
    for ch in reversed(buf):
        if ch != "`" or count >= 2:
            break
        count += 1
    for opener in (TAG_OPEN, DSML_OPEN):
        for n in range(min(len(opener) - 1, len(buf)), count, -1):
            if buf.endswith(opener[:n]):
                return n
    return count


def result_digest(results: list[dict[str, Any]], data_budget: int = 8000,
                  step_budget: int = 1600) -> str:
    """把这一轮的工具结果拼成给模型看的一段话。

    两段式（学 dsh/DSH 的 MCP 工具循环：结果数据模型全量可见）：
      * 摘要行——人话，一眼看清哪几步成了哪几步败了；
      * 数据段——每步的返回数据紧凑 JSON。以前只回 UI 摘要，模型跑完
        node.list 看不到节点 id、跑完 asset.search 看不到匹配项、跑完
        generate 看不到产物地址，只能瞎猜或反问用户，这是“助手变傻”
        的根源。数据段截断到 step_budget，总量 data_budget，防撑爆上下文。

    人话摘要仍保留：模型对「第 2 步失败：找不到节点」的理解永远好过裸 JSON，
    数据段是补充不是替代。这些都不进会话正文，用户翻记录不受影响。
    """
    lines: list[str] = []
    data_lines: list[str] = []
    used = 0
    for i, item in enumerate(results or [], 1):
        if not isinstance(item, dict):
            continue
        label = label_of(str(item.get("tool") or ""))
        state = "成功" if item.get("ok") is not False else "失败"
        note = _short(item.get("summary") or item.get("note") or "", 160)
        lines.append(f"{i}. {label} · {state}" + (f" · {note}" if note else ""))
        payload = item.get("data")
        if payload in (None, "", {}, []):
            continue
        try:
            blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
        except (TypeError, ValueError):
            blob = str(payload)
        blob = agent_conduct.clip_middle(blob, step_budget)
        if used + len(blob) > data_budget:
            data_lines.append(f"{i}. {label}：这一步的数据整体省略了。"
                              "要细节就缩小范围重取（node.list 少取几条、skill.read 用 next_cursor 续读），"
                              "不要原样重试同一个调用")
            continue
        used += len(blob)
        data_lines.append(f"{i}. {label}：{blob}")
    if not lines:
        return ""
    out = "【上一轮工具执行结果】\n" + "\n".join(lines)
    if data_lines:
        out += "\n【返回数据（JSON，供你引用其中的 id / 地址 / 数值）】\n" + "\n".join(data_lines)
    return out + ("\n以上是已经发生的事实：成功的步骤不要重复执行，只处理失败或还没做的部分；"
                 "写着「已省略 / 已截断」的是节选，别当全文引用。")
