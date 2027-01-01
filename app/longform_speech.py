"""长视频保真检查的声音类型：保留开口对白、内心自白与画外旁白。"""
from __future__ import annotations

import re

LABELS = {"dialogue": "对白", "monologue": "自白", "narration": "旁白"}
_INNER = re.compile(r"内心独白|内心自白|自白|心声|心想|心里想|inner\s+(?:monologue|voice)|"
                    r"thinks?\s+to\s+(?:himself|herself|themselves)|\bO\.?S\.?\b", re.I)
_NARRATION = re.compile(r"旁白|画外音|画外声|voice[ -]?over|narrat(?:ion|or)|\bV\.?O\.?\b", re.I)
_UTTERANCE = re.compile(r'<d>\s*(?:\[[^\]\n]+\])?\s*(.*?)</d>|[「『“"]([^」』”"\n]+)[」』”"]', re.I | re.S)


def kind_of(cue: str) -> str:
    if _INNER.search(cue):
        return "monologue"
    return "narration" if _NARRATION.search(cue) else "dialogue"


def entries(text: str) -> list[dict]:
    """只识别明确的发声标记和角色标签；说明句不转成声音。"""
    source, out, end = str(text or ""), [], 0
    for match in _UTTERANCE.finditer(source):
        cue = re.split(r"[\n；;。！？!?]", source[max(end, match.start() - 220):match.start()])[-1].strip()
        line = (match.group(1) if match.group(1) is not None else match.group(2)).strip()
        if line:
            out.append({"kind": kind_of(cue), "line": line, "cue": cue, "position": match.start()})
        end = match.end()
    remainder = _UTTERANCE.sub(lambda m: " " * len(m[0]), source).replace("；", "\n").replace(";", "\n")
    for match in re.finditer(r"^\s*([^：:\n]{1,30})[：:][ \t]*([^\n]+)$", remainder, re.M):
        if match and match[2].strip() and (kind_of(match[1]) != "dialogue" or
                      re.fullmatch(r"[\w\u3400-\u9fff]{1,8}", match[1])):
            if match[1] not in ("画面", "镜头", "动作", "表情", "运镜", "场景", "提示词", "summary"):
                out.append({"kind": kind_of(match[1]), "line": match[2].strip(), "cue": match[1], "position": match.start()})
    return [{k: v for k, v in row.items() if k != "position"} for row in sorted(out, key=lambda row: row["position"])]


def type_changes(original: str, segments: list[dict]) -> list[dict]:
    """prompt 与声音字段分别核对，不能靠正确的字幕掩盖错误的开口提示词。"""
    changes, expected = [], {}
    for row in entries(original):
        expected.setdefault(row["line"], set()).add(row["kind"])
    for line, kinds in expected.items():
        wrong = False
        for field in ("prompt", "dialogue"):
            actual = set()
            for seg in segments:
                text = str(seg.get(field) or "") if isinstance(seg, dict) else ""
                matches = [r for r in entries(text) if r["line"] == line]
                if not matches and line in text:
                    matches = [{"kind": "dialogue"}]
                actual.update(r["kind"] for r in matches)
            wrong = wrong or bool(actual and actual != kinds)
        if wrong:
            changes.append({"line": line, "kind": sorted(kinds)[0], "label": "/".join(LABELS[k] for k in sorted(kinds))})
    return changes
