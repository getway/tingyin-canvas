# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 上限与扩展名白名单是数据，不是端点/模型表。
"""技能包：把「一个目录的规则库」装进运行数据，按需分页读原文。

为什么要有这一层
----------------
技能正文进上下文的预算只有几百字（`agent_pipelines.SKILL_IN_CONTEXT`），
而一套创作规则库动辄上百 KB：直接导入只会被截成一段残稿，模型照着残段自由
发挥，比没有技能更糟。所以包的正文**一律不进上下文**，上下文只给索引
（包名 + 技能名 + 用途 + 怎么读），正文由 `skill.read` 分页读原文。

三条规矩
--------
1. **只装文本**：`.md` / `.txt` / `.json`。包里的脚本一律不装 —— 第三方可执行
   代码不该进我们的运行数据（R6），装进来也只是「看起来能跑」的假入口。
2. **只读原文，不做摘要**：摘要会漂移，漂移的摘要排在原文之前比没有更糟。
   `read_page` 只做分页，不改一个字。
3. **游标绑内容指纹**：文件被改过之后旧游标立刻失效，不会把两版内容拼成一页。

路径安全：包内相对路径一律归一化后判定，`..`、绝对路径、盘符、符号链接越界、
扩展名不在白名单，全部拒绝并给能照着改的中文原因。
"""
from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Any

from . import agent_pipelines, config, film_lab, skill_pack_install

ALLOWED_EXT = frozenset({".md", ".txt", ".json"})
MAX_FILES = 600
MAX_TOTAL = 16 * 1024 * 1024
MAX_FILE = 1024 * 1024
PAGE_DEFAULT = 4000
PAGE_MAX = 8000
MAX_INDEX_CHARS = 1800
SKILL_NAME = "SKILL.md"
MAX_SKILL_DEPTH = 3
# 索引段的标题：只定义一处，注入方靠它判断「上下文里是不是已经有这段」，
# 两边各写一份字符串迟早失配，失配的表现是这段被拼两遍。
INDEX_HEAD = "【技能包索引"

_FM = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$")
_REPO_URL_RE = re.compile(
    r"https://(?:github\.com|gitee\.com|gitcode\.com)/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
_STARS_RE = re.compile(
    r"img\.shields\.io/github/stars/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)")
_LIC_RE = re.compile(
    r"(?:License[-:\s]+|\[)(MIT|Apache[- ]2\.0|BSD[- ]3[- ]Clause|ISC|MPL[- ]2\.0)\b", re.I)
BUILTIN_PACKS = frozenset({film_lab.PACK, "ty-shot-bridge", "tingyin-director"})


class PackError(Exception):
    """包操作不合法。自带 HTTP 状态码，接口层直接用。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def root() -> Path:
    return config.DATA_DIR / "prompt-skills" / "packs"


def trash() -> Path:
    return root() / ".trash"


def source_root() -> Path:
    """源目录：上游规则库 clone 的地方（`<SIMPLE_HOME>/skill-sources`）。

    与 `root()` 的区别：这里是**源**（能 git pull、能自己改），`packs/` 里是
    只读快照。路径只由后端枚举给界面 —— `source_dir` 能读本机任意目录的文本，
    让用户手打路径等于把「读哪里」交给输入框。
    """
    return config.HOME_ROOT / "skill-sources"


def list_sources() -> list[dict[str, Any]]:
    """源目录下的候选（每个子目录一个）；目录不存在就是空，不报错。"""
    base = source_root()
    if not base.is_dir():
        return []
    return [{"name": path.name, "path": str(path)}
            for path in sorted(base.iterdir())
            if path.is_dir() and not path.name.startswith(".")]

# ---------------------------------------------------------------- 路径判定

def _norm_rel(value: str) -> str:
    """包内相对路径归一化；一切能跳出包内的写法都在这里拒掉。"""
    raw = str(value or "").strip().replace("\\", "/")
    if not raw or "\x00" in raw:
        raise PackError("路径不能为空")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise PackError("只收包内相对路径：%s" % raw[:60])
    parts: list[str] = []
    for part in raw.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise PackError("路径不能跳出技能包：%s" % raw[:60])
        parts.append(part)
    if not parts:
        raise PackError("路径不能为空")
    return "/".join(parts)


def _skipped(rel: str) -> bool:
    """隐藏目录 / 隐藏文件一律不装（.git、.github 之类不是规则）。"""
    return any(part.startswith(".") for part in rel.split("/"))


def _pack_dir(pack_id: str) -> Path:
    pid = str(pack_id or "").strip()
    if not agent_pipelines.ID_RE.match(pid):
        raise PackError("技能包 id 不合法：%s" % pid[:40])
    target = root() / pid
    if not target.is_dir():
        raise PackError("没有这个技能包：%s" % pid, 404)
    return target


def _safe_file(pack: Path, rel: str) -> Path:
    norm = _norm_rel(rel)
    if Path(norm).suffix.lower() not in ALLOWED_EXT:
        raise PackError("只读文本文件（.md / .txt / .json）：%s" % norm[:60])
    base = pack.resolve()
    try:
        resolved = (pack / norm).resolve()
    except OSError as exc:
        raise PackError("读不到这个文件：%s" % str(exc)[:80]) from exc
    if not resolved.is_relative_to(base):
        raise PackError("路径不能跳出技能包：%s" % norm[:60])
    if not resolved.is_file():
        raise PackError("包里没有这个文件：%s" % norm[:60], 404)
    return resolved


# ---------------------------------------------------------------- 清单

def _pack_files(pack: Path) -> list[tuple[str, int]]:
    rows: list[tuple[str, int]] = []
    for path in sorted(pack.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(pack).as_posix()
        if _skipped(rel) or path.suffix.lower() not in ALLOWED_EXT:
            continue
        rows.append((rel, path.stat().st_size))
    return rows


def _front(path: Path) -> dict[str, str]:
    """只读 frontmatter 的 name / version / description / 归属字段，不读正文（R8）。"""
    try:
        head = path.read_text(encoding="utf-8", errors="replace")[:4000]
    except OSError:
        return {"name": path.parent.name, "version": "", "desc": ""}
    end = head.find("\n---", 3) if head.startswith("---") else -1
    if end < 0:
        return {"name": path.parent.name, "version": "", "desc": ""}
    front: dict[str, str] = {}
    for line in head[3:end].split("\n"):
        m = _FM.match(line.strip())
        if m:
            key = m.group(1).lower()
            val = m.group(2).strip().strip('"').strip("'")
            if val:
                front.setdefault(key, val)
    out = {"name": front.get("name") or path.parent.name,
           "version": front.get("version", ""),
           "desc": front.get("description", "")[:160]}
    for key in ("license", "author", "source", "repository", "homepage"):
        if front.get(key):
            out[key] = front[key][:200]
    return out


def _clean_repo_url(url: str) -> str:
    clean = str(url or "").strip().rstrip(".,;)]\"'")
    if clean.endswith(".git"):
        clean = clean[:-4]
    return clean if clean.startswith("https://") else ""


def _repo_from_readme(pack: Path, pack_id: str) -> tuple[str, str]:
    """从包内 README.md 提取上游仓库链接与许可标识（不修改包内任何字节）。"""
    readme = next((pack / n for n in ("README.md", "readme.md") if (pack / n).is_file()), None)
    if not readme:
        return "", ""
    try:
        text = readme.read_text(encoding="utf-8", errors="replace")[:16000]
    except OSError:
        return "", ""
    urls = [_clean_repo_url(u) for u in _REPO_URL_RE.findall(text)]
    for m in _STARS_RE.findall(text):
        urls.insert(0, "https://github.com/" + m.rstrip(".,;)]\"'"))
    pid = pack_id.lower()
    url = next((u for u in urls if u and u.lower().endswith("/" + pid)), "")
    if not url:
        url = next((u for u in urls if u and "legacy" not in u.lower()), "")
    lic_m = _LIC_RE.search(text)
    return url, (lic_m.group(1).replace(" ", "-") if lic_m else "")


def _git_remote_url(pack_id: str) -> str:
    """兜底读 skill-sources/<id>/.git/config 的 origin（只读，不存在则忽略）。"""
    cfg = source_root() / pack_id / ".git" / "config"
    if not cfg.is_file():
        return ""
    try:
        text = cfg.read_text(encoding="utf-8", errors="replace")[:4000]
    except OSError:
        return ""
    m = _REPO_URL_RE.search(text)
    return _clean_repo_url(m.group(0)) if m else ""


def _attribution(pack_id: str, pack: Path, skills: list[dict[str, Any]]) -> dict[str, str]:
    """生成技能包的来源与许可归属（内置 / 第三方开源 / 本地自建）。"""
    first = skills[0] if skills else {}
    if pack_id in BUILTIN_PACKS:
        return {"origin": "builtin", "label": "内置",
                "author": "听音", "license": first.get("license") or "Apache-2.0", "url": ""}
    url = _clean_repo_url(first.get("repository") or first.get("source") or first.get("homepage") or "")
    lic = str(first.get("license") or "")
    rm_url, rm_lic = _repo_from_readme(pack, pack_id)
    url = url or rm_url or _git_remote_url(pack_id)
    lic = lic or rm_lic
    author = str(first.get("author") or "")
    if not author and url:
        parts = url.rstrip("/").split("/")
        if len(parts) >= 2:
            author = parts[-2]
    origin = "third_party" if url else "local"
    label = "第三方开源" if origin == "third_party" else "本地规则包"
    return {"origin": origin, "label": label, "author": author, "license": lic, "url": url}


def _skills(pack: Path, rows: list[tuple[str, int]] | None = None) -> list[dict[str, Any]]:
    """包里的技能清单，按「带的规则库多少」降序 —— 总控通常是最重的那一个。"""
    rows = _pack_files(pack) if rows is None else rows
    out: list[dict[str, Any]] = []
    for rel, _size in rows:
        if Path(rel).name != SKILL_NAME or rel.count("/") > MAX_SKILL_DEPTH:
            continue
        prefix = rel.rsplit("/", 1)[0] + "/" if "/" in rel else ""
        weight = sum(1 for other, _s in rows if other.startswith(prefix))
        out.append({"path": rel, "files": weight, **_front(pack / rel)})
    out.sort(key=lambda row: (-row["files"], row["path"]))
    return out


def search(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """按意图检索技能（渐进披露的第二层）：只查 name/description/path，不读正文。

    上下文索引只给每个包一行，包多了模型不知道该读哪个；`skill_search`
    工具让它先按任务关键词找候选，再用 skill.read 读原文。中文无分词，
    用二元组（bigram）命中计分，英文按词；空查询返回全部技能（截断）。
    """
    q = str(query or "").strip().lower()
    terms = [t for t in re.split(r"[\s,，、/]+", q) if t]
    grams = {q[i:i + 2] for i in range(len(q) - 1)} if len(q) > 1 else set()
    out: list[dict[str, Any]] = []
    for pack in list_packs():
        for skill in pack["skills"]:
            hay = ("%s %s %s %s" % (pack["id"], skill.get("name", ""),
                                     skill.get("desc", ""), skill.get("path", ""))).lower()
            score = sum(3 for t in terms if t and t in hay)
            score += sum(1 for g in grams if g in hay)
            if q and score == 0:
                continue
            out.append({"pack": pack["id"], "path": skill["path"],
                        "name": skill.get("name", ""), "desc": skill.get("desc", ""),
                        "files": skill.get("files", 0), "score": score})
    out.sort(key=lambda r: (-r["score"], -r["files"], r["pack"], r["path"]))
    return out[:max(1, min(20, int(limit or 8)))]


def summary(pack_id: str) -> dict[str, Any]:
    pack = _pack_dir(pack_id)
    rows = _pack_files(pack)
    skills = _skills(pack, rows)
    return {"id": pack_id, "skills": skills, "files": len(rows),
            "bytes": sum(size for _rel, size in rows),
            "entry": skills[0]["path"] if skills else "",
            "attribution": _attribution(pack_id, pack, skills)}


def list_packs() -> list[dict[str, Any]]:
    base = root()
    if not base.is_dir():
        return []
    return [summary(path.name) for path in sorted(base.iterdir())
            if path.is_dir() and not path.name.startswith(".")]


def files(pack_id: str) -> dict[str, Any]:
    """包内文件 + 全部技能（带用途）。索引里只给入口，其余细节从这里现查。"""
    pack = _pack_dir(pack_id)
    rows = _pack_files(pack)
    return {"id": pack_id, "total": len(rows), "skills": _skills(pack, rows),
            "files": [{"path": rel, "bytes": size} for rel, size in rows[:MAX_FILES]]}


# ---------------------------------------------------------------- 读原文

def _cursor_offset(cursor: str, digest: str) -> int:
    raw = str(cursor or "").strip()
    if not raw:
        return 0
    offset, _sep, mark = raw.partition(":")
    if not offset.isdigit() or mark != digest[:12]:
        raise PackError("游标已失效（文件内容变了，或这个游标属于另一个文件）："
                        "去掉 cursor 从头再读一遍，别把旧游标换个文件接着用", 409)
    return int(offset)


def read_page(pack_id: str, path: str, cursor: str = "", limit: int = 0) -> dict[str, Any]:
    """分页读一份原文。返回的 content 一字不改，只切页。

    裸文件名兜底：模型常照着「SKILL.md」直接读，而入口往往在子目录里；包根下没有、
    包里只有一个同名文件时改读它（多个则列候选），省掉一次 404 往返。
    """
    pack = _pack_dir(pack_id)
    rel, note = _norm_rel(path), ""
    if "/" not in rel and not (pack / rel).is_file():
        hits = [other for other, _size in _pack_files(pack) if Path(other).name == rel]
        if len(hits) == 1:
            note = "包根下没有 %s，已改读包内唯一同名文件 %s" % (rel, hits[0])
            rel = hits[0]
        elif hits:
            raise PackError("包里有 %d 个 %s，请写完整相对路径：%s"
                            % (len(hits), rel, "、".join(hits[:5])), 404)
    target = _safe_file(pack, rel)
    if target.stat().st_size > MAX_FILE:
        raise PackError("这个文件超过上限（%d KB），不整读：%s"
                        % (MAX_FILE // 1024, str(path)[:60]))
    text = target.read_text(encoding="utf-8", errors="replace")
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    offset = _cursor_offset(cursor, digest)
    size = max(1, min(PAGE_MAX, int(limit or PAGE_DEFAULT)))
    chunk = text[offset:offset + size]
    nxt = offset + len(chunk)
    done = nxt >= len(text)
    return {"id": pack_id, "path": rel, "content": chunk,
            "offset": offset, "chars": len(text), "complete": done,
            "next_cursor": "" if done else "%d:%s" % (nxt, digest[:12]),
            "note": note, "sha256": digest}


MARK_HEAD = "【用户本轮点名的技能】"
MAX_MARKS = 3


def _mark_items(items: Any) -> list[dict[str, Any]]:
    """前端给的 `{pack, path, name?}` → 洗干净的条目；包或文件不在盘上就丢掉。

    宽容而非报错：包的删除与聊天是两条独立的路，用户装包、聊到一半把包卸了，
    这条历史消息不该把整轮对话卡成 400。丢掉之后清单为空，模型就退回到
    「只有索引」的原状，不会对着一个不存在的 path 硬读。
    """
    if not isinstance(items, list) or not items:
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items[: MAX_MARKS * 3]:
        if not isinstance(raw, dict):
            continue
        pack_id = str(raw.get("pack") or "").strip()
        rel = str(raw.get("path") or "").strip()
        if not pack_id or not rel:
            continue
        try:
            pack = _pack_dir(pack_id)
            _safe_file(pack, rel)          # 扩展名白名单 + 包内解析 + 必须存在
        except PackError:
            continue
        norm = _norm_rel(rel)
        key = "%s/%s" % (pack_id, norm)
        if key in seen:
            continue
        seen.add(key)
        out.append({"pack": pack_id, "path": norm,
                    "name": str(raw.get("name") or "").strip() or Path(norm).parent.name})
        if len(out) >= MAX_MARKS:
            break
    return out


def skill_digest(items: Any) -> str:
    """本轮被点名的技能 → 一段“先读原文再动手”的清单；空/全非法返回空串。

    为什么不直接把正文拼进来：正文预算只有几百字（见模块头），而这一层存在的
    意义正是「不撑爆上下文」。所以清单只给 `pack` 与 `path`（`skill.read` 的两个
    必填参数原样给出，模型不用翻译），正文仍由它自己分页读。
    """
    rows = _mark_items(items)
    if not rows:
        return ""
    lines = [MARK_HEAD + "（动手前先用 skill.read 读下面这些 path 的原文，"
                         "禁止凭印象复述规则；同一包的其余文件用 skill.files 查）"]
    for row in rows:
        lines.append("- 技能「%s」（包 %s，path=%s）：skill.read(pack=\"%s\", path=\"%s\")"
                     % (row["name"][:60], row["pack"], row["path"],
                        row["pack"], row["path"]))
    return "\n".join(lines)


def index_doc() -> str:
    """拼进上下文的那一段：只给索引与读法，不给正文。"""
    rows = list_packs()
    if not rows:
        return ""
    lines = [INDEX_HEAD + " · 正文不在上下文里】",
             "用 skill.files(pack) 列包内文件与全部技能，用 skill.read(pack, path, cursor) 分页读原文；"
             "禁止凭印象复述规则，必须读到原文再动笔。"]
    used = sum(len(line) + 1 for line in lines)
    for pack in rows:
        skill = (pack["skills"] or [{}])[0]
        version = (" v" + str(skill.get("version"))) if skill.get("version") else ""
        line = "- %s（%s%s）：%s｜入口 %s｜共 %d 个技能 / %d 个文件" % (
            pack["id"], skill.get("name", ""), version, str(skill.get("desc") or "")[:100],
            pack["entry"] or "（包里没有 SKILL.md）", len(pack["skills"]), pack["files"])
        if used + len(line) + 1 > MAX_INDEX_CHARS:
            break                      # 整行取舍：宁可少一个包，也不把一行切成半句
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


# ---------------------------------------------------------------- 装与卸
PROBLEM_LIMIT = skill_pack_install.PROBLEM_LIMIT

def install_from_dir(source: str, pack_id: str = "", replace: bool = False) -> dict[str, Any]:
    return skill_pack_install.install_from_dir(
        source, pack_id, replace, allowed_ext=ALLOWED_EXT, max_file=MAX_FILE,
        max_files=MAX_FILES, max_total=MAX_TOTAL, skipped_fn=_skipped,
        root_dir=root(), trash_dir=trash(), summary_fn=summary, err_cls=PackError)

def install_from_zip(raw: bytes, pack_id: str = "", replace: bool = False) -> dict[str, Any]:
    return skill_pack_install.install_from_zip(
        raw, pack_id, replace, allowed_ext=ALLOWED_EXT, max_file=MAX_FILE,
        max_files=MAX_FILES, max_total=MAX_TOTAL, skipped_fn=_skipped,
        root_dir=root(), trash_dir=trash(), summary_fn=summary, err_cls=PackError)

def uninstall(pack_id: str) -> dict[str, Any]:
    return {"ok": True, "id": pack_id, "trashed": skill_pack_install.retire(_pack_dir(pack_id), trash())}
