# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 字段名与上限来自 Agent Skills 开放标准，不是端点/模型表。
"""Agent Skills 标准判定：上传的包必须是一个**别的 AI 也能直接用**的标准技能包。

为什么单独一个模块
------------------
「怎么装、怎么读」和「什么算合规」是两件事。判定规则来自开放标准
（agentskills.io），放在一起迟早有人为了装包方便去放宽判据。

只收标准包的三条理由
--------------------
1. **可移植**：目录名 = frontmatter 的 `name`、必填 `name` / `description`，
   同一个目录丢进别的 agent 的技能目录就能用，一个字都不用改。
2. **可发现**：`name` + `description` 是标准里唯一「开机必读」的元数据；
   缺 `description` 的包在别的 agent 里会被直接跳过。
3. **不装垃圾**：没有 `SKILL.md` 的目录不是技能包，装进来只会让索引里多一行
   读不出东西的入口。

判定口径（与标准一致）
----------------------
- 技能 = 一个目录，目录名必须等于 frontmatter 的 `name`；`SKILL.md` 必须在
  技能目录里（包根目录的 `SKILL.md` 不算技能）。
- `name`：1–64 字符，只用小写字母、数字、连字符；不能以连字符开头或结尾，
  不能连写两个。
- `description`：必填、非空、≤1024 字符。
- `compatibility`：给了就 ≤500 字符。
- 同一包里 `name` 不能重复；`name` / `description` 不能写两遍。
- 正文（frontmatter 之后的 Markdown）不能为空。
- **未知的顶层字段一律忽略**（标准要求向前兼容，各家 agent 的扩展字段就靠这条
  活着），不因为多了字段就拒；嵌套的 `metadata:` 也不解析。

我们**不改写**包内任何文件，装进来的目录与源目录逐字节一致 —— 这是「能拿去给
别的 AI 用」的前提。
"""
from __future__ import annotations

import re

SKILL_NAME = "SKILL.md"
MAX_NAME = 64
MAX_DESC = 1024
MAX_COMPAT = 500
MAX_DEPTH = 3                       # 技能目录最多嵌几层（与 skill_packs 同一口径）
NAME_RX = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_KEY_RX = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$")
_BLOCK_RX = re.compile(r"^[|>][+-]?\d*$")      # YAML 块标量指示符（|、>、|-、>-…）


def _lines(text: str) -> list[str]:
    return (text or "").replace("\r\n", "\n").split("\n")


def _end_of_front(lines: list[str]) -> int:
    """frontmatter 的收尾行下标；没有开头或没有收尾都回 -1。"""
    if not lines or lines[0].strip() != "---":
        return -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return i
    return -1


def parse_frontmatter(text: str) -> tuple[dict[str, str], list[str]]:
    """读**顶层**字段；返回（字段, 重复出现的字段名）。没有 frontmatter 就回空。

    只认顶格写的 `key: value`（含 `|` / `>` 块标量）；缩进的嵌套结构
    （`metadata:` 下面那些）不解析也不报错 —— 标准要求向前兼容。
    """
    lines = _lines(text)
    end = _end_of_front(lines)
    if end < 0:
        return {}, []
    fields: dict[str, str] = {}
    dupes: list[str] = []
    i = 1
    while i < end:
        line = lines[i]
        if not line or line[:1] in (" ", "\t", "#", "-"):
            i += 1
            continue
        m = _KEY_RX.match(line)
        if not m:
            i += 1
            continue
        key, raw = m.group(1).lower(), m.group(2).strip()
        i += 1
        if _BLOCK_RX.match(raw):
            parts: list[str] = []
            while i < end and (not lines[i].strip() or lines[i][:1] in (" ", "\t")):
                parts.append(lines[i].strip())
                i += 1
            value = (" " if raw[0] == ">" else "\n").join(p for p in parts if p)
        else:
            value = raw.strip().strip('"').strip("'")
        if key in fields:
            dupes.append(key)
        fields[key] = value
    return fields, dupes


def body_text(text: str) -> str:
    """frontmatter 之后的正文（去掉首尾空白）。没有 frontmatter 就整篇算正文。"""
    lines = _lines(text)
    end = _end_of_front(lines)
    if end < 0:
        return (text or "").strip()
    return "\n".join(lines[end + 1:]).strip()


def _problems_of(rel: str, text: str, seen: dict[str, str]) -> list[str]:
    out: list[str] = []
    fields, dupes = parse_frontmatter(text)
    if not fields:
        return ["%s：没有 frontmatter（开头要有一对 --- 包住 name / description）" % rel]
    folder = rel.rsplit("/", 2)[-2]
    name = fields.get("name", "")
    desc = fields.get("description", "")
    if not name:
        out.append("%s：frontmatter 缺 name" % rel)
    else:
        if len(name) > MAX_NAME or not NAME_RX.match(name):
            out.append("%s：name「%s」不合规（1–%d 字符，只用小写字母、数字、连字符，"
                       "不能以连字符开头或结尾，不能连写两个）" % (rel, name[:40], MAX_NAME))
        elif name != folder:
            out.append("%s：name「%s」与所在目录名「%s」不一致（标准要求目录名 = name）"
                       % (rel, name, folder))
        if name in seen:
            out.append("%s：name「%s」与 %s 重复" % (rel, name, seen[name]))
        else:
            seen[name] = rel
    if not desc:
        out.append("%s：frontmatter 缺 description（别的 AI 靠它决定什么时候用这个技能）" % rel)
    elif len(desc) > MAX_DESC:
        out.append("%s：description %d 字符，超过上限 %d" % (rel, len(desc), MAX_DESC))
    compat = fields.get("compatibility", "")
    if len(compat) > MAX_COMPAT:
        out.append("%s：compatibility %d 字符，超过上限 %d" % (rel, len(compat), MAX_COMPAT))
    if "name" in dupes or "description" in dupes:
        out.append("%s：frontmatter 里 name / description 写了不止一次" % rel)
    if not body_text(text):
        out.append("%s：只有 frontmatter，没有正文指令" % rel)
    return out


def check_pack(rows: list[tuple[str, bytes]]) -> list[str]:
    """按标准检查一个包（rows = [(包内相对路径, 内容)]）；返回问题清单，空 = 合规。"""
    skills = sorted(rel for rel, _data in rows if rel.rsplit("/", 1)[-1] == SKILL_NAME)
    if not skills:
        return ["包里没有 SKILL.md（标准技能包 = 一个目录，里面放着 SKILL.md）"]
    problems: list[str] = []
    seen: dict[str, str] = {}
    for rel in skills:
        if "/" not in rel:
            problems.append("包根目录直接放 SKILL.md 不算技能：技能 = 一个目录（目录名 = name），"
                            "把 SKILL.md 放进那个目录里") 
            continue
        if rel.count("/") > MAX_DEPTH:
            problems.append("%s：技能目录嵌得太深（最多 %d 层）" % (rel, MAX_DEPTH))
            continue
        text = dict(rows)[rel].decode("utf-8", errors="replace")
        problems.extend(_problems_of(rel, text, seen))
    return problems
