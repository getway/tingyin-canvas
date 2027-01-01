# -*- coding: utf-8 -*-
"""外部 GitHub / Gitee / GitCode 技能包的拉取与一键更新。

安全边界（R2 / R6 / R8 / R13）
------------------------------
1. 只允许 `https://` 且域名在显式白名单（`github.com` / `gitee.com` / `gitcode.com`），
   路径严格匹配 `/<owner>/<repo>`，杜绝 SSRF 与命令参数注入；
2. 优先用本机 `git pull --ff-only` / `git clone --depth 1`（`shell=False` + `--` + 禁交互提示），
   无 git 或非 git 目录时退回流式 zipball 下载，严格限流 ≤ `skill_packs.MAX_TOTAL`；
3. 落盘一律走 `skill_packs.install_from_dir` / `install_from_zip`：过 Agent Skills 标准校验、
   只装文本文件不装脚本、旧版自动进 `packs/.trash` 回收站。
"""
from __future__ import annotations

import io
import os
import re
import shutil
import subprocess
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from . import agent_pipelines, skill_packs
from .skill_packs import PackError

ALLOWED_HOSTS = frozenset({"github.com", "gitee.com", "gitcode.com"})
_REPO_PATH_RE = re.compile(r"^/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$")
GIT_TIMEOUT = 45
HTTP_TIMEOUT = 35.0


def parse_repo_url(raw: str) -> dict[str, str]:
    """校验并归一化外部仓库链接，返回 `{host, owner, repo, url}`。"""
    text = str(raw or "").strip()
    if not text:
        raise PackError("请填写外部 GitHub 仓库链接")
    parsed = urlparse(text)
    if parsed.scheme.lower() != "https":
        raise PackError("只支持 https:// 仓库链接")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise PackError("仓库链接不能带凭据、查询参数或锚点，只填到仓库根即可")
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_HOSTS:
        raise PackError("仅支持从 GitHub / Gitee / GitCode 仓库拉取：%s" % host)
    match = _REPO_PATH_RE.match(parsed.path or "")
    if not match:
        raise PackError("仓库链接格式应为 https://github.com/作者/仓库名")
    owner, repo = match.group(1), match.group(2)
    if owner in (".", "..") or repo in (".", ".."):
        raise PackError("仓库路径不合法")
    clean = f"https://{host}/{owner}/{repo}"
    return {"host": host, "owner": owner, "repo": repo, "url": clean}


def _git_env() -> dict[str, str]:
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "never"
    return env


def _run_git(args: list[str], cwd: Path | None = None) -> tuple[int, str, str]:
    git = shutil.which("git")
    if not git:
        return -1, "", "本机未找到 git 命令"
    try:
        proc = subprocess.run(
            [git, *args],
            cwd=str(cwd) if cwd else None,
            env=_git_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=GIT_TIMEOUT,
        )
    except subprocess.TimeoutExpired as exc:
        raise PackError(f"git 拉取超时（超过 {GIT_TIMEOUT} 秒），请检查网络或代理", 504) from exc
    except OSError as exc:
        return -1, "", str(exc)
    return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()


def _git_rev(repo_dir: Path) -> str:
    code, out, _ = _run_git(["rev-parse", "--short", "HEAD"], cwd=repo_dir)
    return out.splitlines()[0].strip() if code == 0 and out else ""


def _archive_urls(info: dict[str, str]) -> list[str]:
    host, owner, repo = info["host"], info["owner"], info["repo"]
    if host == "github.com":
        return [
            f"https://api.github.com/repos/{owner}/{repo}/zipball",
            f"https://github.com/{owner}/{repo}/archive/refs/heads/main.zip",
            f"https://github.com/{owner}/{repo}/archive/refs/heads/master.zip",
        ]
    return [
        f"https://{host}/{owner}/{repo}/repository/archive/main.zip",
        f"https://{host}/{owner}/{repo}/repository/archive/master.zip",
    ]


def _strip_zip_wrapper(raw: bytes) -> bytes:
    """剥掉 GitHub/Gitee zipball 外层单目录（`owner-repo-sha/`），与 git clone 目录层级对齐。"""
    with zipfile.ZipFile(io.BytesIO(raw)) as zin:
        names = [i.filename for i in zin.infolist() if not i.is_dir()]
        if not names or not all("/" in n for n in names):
            return raw
        tops = {n.split("/", 1)[0] for n in names}
        if len(tops) != 1:
            return raw
        prefix = tops.pop() + "/"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                if info.is_dir() or not info.filename.startswith(prefix):
                    continue
                inner = info.filename[len(prefix):]
                if not inner:
                    continue
                zout.writestr(inner, zin.read(info))
        return buf.getvalue()


def _download_zip(info: dict[str, str]) -> bytes:
    """流式下载仓库 zip 归档，硬限体积防撑爆内存（R8）。"""
    last_err = "无法连接上游仓库"
    headers = {"User-Agent": "tingyin-canvas-skill-sync"}
    for url in _archive_urls(info):
        try:
            with httpx.stream("GET", url, headers=headers, follow_redirects=True,
                              timeout=HTTP_TIMEOUT) as resp:
                if resp.status_code != 200:
                    last_err = f"HTTP {resp.status_code}"
                    continue
                buf = bytearray()
                for chunk in resp.iter_bytes(65536):
                    buf.extend(chunk)
                    if len(buf) > skill_packs.MAX_TOTAL:
                        raise PackError("远程仓库归档超过体积上限（%d MB）"
                                        % (skill_packs.MAX_TOTAL // 1024 // 1024), 413)
                if buf:
                    return _strip_zip_wrapper(bytes(buf))
        except PackError:
            raise
        except httpx.HTTPError as exc:
            last_err = str(exc)[:120]
    raise PackError(f"无法从 {info['url']} 下载归档：{last_err}", 502)


def _clean_pack_id(pack_id: str, fallback: str) -> str:
    pid = (str(pack_id or "").strip() or fallback).lower()
    pid = re.sub(r"[^a-z0-9._-]+", "-", pid).strip("-")[:40]
    if not pid or not agent_pipelines.ID_RE.match(pid):
        raise PackError("技能包 id 不合法：%s" % str(pack_id or fallback)[:40])
    return pid


def _pull_git_source(src_dir: Path, pack_id: str) -> dict[str, Any]:
    before = _git_rev(src_dir)
    code, out, err = _run_git(["pull", "--ff-only"], cwd=src_dir)
    if code != 0:
        detail = (err or out or "git pull 失败")[:200]
        status = 409 if any(k in detail.lower() for k in ("local changes", "diverged", "not possible to fast-forward")) else 502
        raise PackError(f"拉取 {pack_id} 失败：{detail}", status)
    after = _git_rev(src_dir)
    pack = skill_packs.install_from_dir(str(src_dir), pack_id=pack_id, replace=True)
    changed = bool(before and after and before != after)
    msg = (f"已更新到 {after}（原 {before}）并重装" if changed
           else f"上游已是最新（{after or 'HEAD'}），已同步本地快照")
    return {"ok": True, "pack": pack, "via": "git-pull",
            "before": before, "after": after, "changed": changed, "message": msg}


def install_from_url(url: str, pack_id: str = "", replace: bool = False) -> dict[str, Any]:
    """从外部 GitHub/Gitee/GitCode 仓库链接拉取并安装（优先 git clone 到 skill-sources，兜底 zip）。"""
    info = parse_repo_url(url)
    pid = _clean_pack_id(pack_id, info["repo"])
    src_dir = skill_packs.source_root() / pid

    if (src_dir / ".git").is_dir():
        if not replace and (skill_packs.root() / pid).is_dir():
            raise PackError(f"已经装过 {pid}（要更新请勾选覆盖或点卡片上的「更新」）", 409)
        return _pull_git_source(src_dir, pid)

    if shutil.which("git") and not src_dir.exists():
        src_dir.parent.mkdir(parents=True, exist_ok=True)
        code, _out, err = _run_git(["clone", "--depth", "1", "--", info["url"], str(src_dir)])
        if code == 0 and src_dir.is_dir():
            rev = _git_rev(src_dir)
            try:
                pack = skill_packs.install_from_dir(str(src_dir), pack_id=pid, replace=replace)
            except PackError:
                shutil.rmtree(src_dir, ignore_errors=True)
                raise
            return {"ok": True, "pack": pack, "via": "git-clone",
                    "before": "", "after": rev, "changed": True,
                    "message": f"已从仓库克隆（{rev or 'HEAD'}）并安装"}
        if src_dir.exists():
            shutil.rmtree(src_dir, ignore_errors=True)
        # git 失败时再尝试 zip 归档下载（部分环境未配 git 代理但系统 HTTP 可通）
        try:
            raw = _download_zip(info)
        except PackError:
            raise PackError(f"克隆失败：{(err or '请检查网络')[:180]}", 502)
        pack = skill_packs.install_from_zip(raw, pack_id=pid, replace=replace)
        return {"ok": True, "pack": pack, "via": "zip-download",
                "before": "", "after": "", "changed": True,
                "message": "已通过归档包拉取并安装"}

    raw = _download_zip(info)
    pack = skill_packs.install_from_zip(raw, pack_id=pid, replace=replace)
    return {"ok": True, "pack": pack, "via": "zip-download",
            "before": "", "after": "", "changed": True,
            "message": "已通过归档包拉取并安装"}


def update_pack(pack_id: str, url: str = "") -> dict[str, Any]:
    """一键更新已安装的外部 GitHub 技能包（支持 laoli 及所有带上游仓库链接的包）。"""
    pid = str(pack_id or "").strip()
    if pid in skill_packs.BUILTIN_PACKS:
        raise PackError(f"{pid} 是内置技能包，随听音版本更新，无需从外部 GitHub 拉取", 400)
    current = skill_packs.summary(pid)
    src_dir = skill_packs.source_root() / pid
    if (src_dir / ".git").is_dir():
        return _pull_git_source(src_dir, pid)

    repo_url = str(url or "").strip() or str((current.get("attribution") or {}).get("url") or "").strip()
    if not repo_url:
        raise PackError(f"技能包 {pid} 没有关联外部 GitHub 仓库链接，无法自动拉取更新", 400)
    return install_from_url(repo_url, pack_id=pid, replace=True)


def update_all() -> dict[str, Any]:
    """批量更新全部已安装且带有外部仓库链接的第三方技能包。"""
    updated: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    for pack in skill_packs.list_packs():
        pid = pack["id"]
        if pid in skill_packs.BUILTIN_PACKS:
            continue
        has_git = (skill_packs.source_root() / pid / ".git").is_dir()
        url = str((pack.get("attribution") or {}).get("url") or "").strip()
        if not has_git and not url:
            continue
        try:
            res = update_pack(pid, url=url)
            updated.append({"id": pid, "changed": bool(res.get("changed")),
                            "via": res.get("via") or "", "after": res.get("after") or "",
                            "message": res.get("message") or ""})
        except PackError as exc:
            failed.append({"id": pid, "error": str(exc)})
    return {"ok": True, "updated": updated, "failed": failed}
