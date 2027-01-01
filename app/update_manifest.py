# -*- coding: utf-8 -*-
"""清单里的「包在哪」：把外部 JSON 归一成可判断的字段。

单独成模块的理由只有一个 —— 版本检查（`update_check`）已经装不下它了：
那份文件管的是「比版本、缓存、说哪句话」，这里管的是「地址能不能用、哈希像不像、
两份包该挑哪一份」。两件事分开之后，`update_check` 才能回到它自己的 400 行以内（R11）。

四条规矩（都是被外部数据逼出来的）：
  1. **只收 http(s)**：清单里的地址会被前端直接点，`javascript:` 放进来就是脚注。
  2. **哈希只认 64 位十六进制**：前端会拿它跟本地算的值比，形状不对就当没有。
  3. **老形状照读**：顶层 `url` / `file` / `size` / `sha256` 归一成 `files` 里唯一一条。
  4. **`netdisk` 不是 `direct`**：只有直链能由程序代下，网盘分享页给不了字节流。
"""
from __future__ import annotations

import re
from typing import Any

_HEX64 = re.compile(r"^[0-9a-f]{64}$")

# 网盘分享页的域名。**只用来判断「能不能由程序代下」**，不做任何业务分流：
# 分享页给的是 HTML 不是安装包，按直链去下会拿到一页网页再报「校验不通过」，
# 用户看到的是「下载失败」，真正的原因却在清单写法上。清单里写没写 `kind` 都以
# 事实为准 —— 声明是外部数据，域名不是。
_NETDISK_RX = re.compile(
    r"//(?:[\w.-]*\.)?(?:pan\.quark\.cn|pan\.baidu\.com|aliyundrive\.com|alipan\.com"
    r"|115\.com|123pan\.com|cloud\.189\.cn|lanzou[a-z]*\.com)/", re.I)


def _is_netdisk(url: str) -> bool:
    return bool(_NETDISK_RX.search(url))


def sha256(text: Any) -> str:
    """校验值只接受 64 位十六进制；其余一律当「没给」。"""
    value = str(text or "").strip().lower()
    return value if _HEX64.match(value) else ""


def _urls(raw: Any) -> list[dict]:
    """归一 `urls[]`：只留 http(s)，附加字段按白名单收（提取码 / 目录 / 说明）。"""
    out: list[dict] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url.lower().startswith(("http://", "https://")):
            continue
        kind = str(item.get("kind") or "direct").strip().lower() or "direct"
        if kind == "direct" and _is_netdisk(url):
            # 标成直链但地址是分享页：以地址为准降级，别让后端去下一页网页
            kind = "netdisk"
        entry = {"kind": kind, "url": url}
        for key in ("passcode", "folder", "note"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                entry[key] = value.strip()
        out.append(entry)
    return out


def _size(value: Any) -> int:
    text = str(value or "0")
    return int(text) if text.isdigit() else 0


def _edition_of_name(name: str) -> str:
    low = name.lower()
    for kind in ("internal", "cloud", "open"):
        if kind in low:
            return kind
    return ""


def _github_assets(payload: dict) -> list[dict]:
    """GitHub Release assets[] → files[]：digest 是 `sha256:<hex>`，直链可代下。"""
    out = []
    for item in payload.get("assets") or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        url = str(item.get("browser_download_url") or "").strip()
        if not name or not url.lower().startswith(("http://", "https://")):
            continue
        digest = str(item.get("digest") or "").strip().lower()
        out.append({"name": name, "size": _size(item.get("size")),
                    "sha256": sha256(digest.removeprefix("sha256:")),
                    "edition": _edition_of_name(name),
                    "urls": [{"kind": "direct", "url": url}]})
    return out


def plugins_of(payload: dict) -> list[dict]:
    """清单 plugins[]：插件小版（0.3.x）独立于主干 patch 发布时的声明。"""
    out = []
    for item in (payload.get("plugins") if isinstance(payload, dict) else None) or []:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip()
        ver = str(item.get("version") or item.get("release_version") or "").strip()
        if not pid or not ver:
            continue
        url = str(item.get("url") or "").strip()
        out.append({"id": pid, "name": str(item.get("name") or pid).strip(),
                    "version": ver,
                    "url": url if url.lower().startswith(("http://", "https://")) else "",
                    "sha256": sha256(item.get("sha256"))})
    return out


def files_of(payload: dict) -> list[dict]:
    """把「包在哪」归一成 `files[]`，老形状当作唯一一条。

    为什么要这层：清单是发布侧手写/脚本生成的，格式演进不能连带客户端一起改。
    老的 `{"version","url","sha256"}` 今天仍然要能读，读出来就是只有一条 direct 的
    `files`；新形状只是多给了「备选地址」「网盘提取码」和「这是哪一版」。
    """
    files: list[dict] = []
    raw = payload.get("files") if isinstance(payload, dict) else None
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        urls = _urls(item.get("urls"))
        if not urls and item.get("url"):
            urls = _urls([{"url": item.get("url"), "kind": item.get("kind") or "direct"}])
        name = str(item.get("name") or item.get("file") or "").strip()
        if not name and not urls:
            continue
        files.append({
            "name": name,
            "size": _size(item.get("size")),
            "sha256": sha256(item.get("sha256")),
            # 内部版与开源版同版本号、不同安装包：清单靠这个字段区分，缺省是「不分版本」
            "edition": str(item.get("edition") or "").strip().lower(),
            "urls": urls,
        })
    if files:
        return files
    if isinstance(payload, dict):
        assets = _github_assets(payload)
        if assets:
            return assets
    if not isinstance(payload, dict):
        return files
    legacy = _urls(payload.get("urls"))
    if not legacy and payload.get("url"):
        legacy = _urls([{"url": payload.get("url"), "kind": payload.get("kind") or "direct"}])
    if not legacy and not payload.get("sha256"):
        return []
    return [{
        "name": str(payload.get("file") or "").strip(),
        "size": _size(payload.get("size")),
        "sha256": sha256(payload.get("sha256")),
        "edition": "",
        "urls": legacy,
    }]


def primary_direct(files: list[dict]) -> str:
    """自动下载用的那条地址：只认 `direct`（网盘分享页给程序下不了）。"""
    for item in files or []:
        for link in item.get("urls") or []:
            if link.get("kind") == "direct":
                return str(link.get("url") or "")
    return ""


def any_url(files: list[dict]) -> str:
    """给人点的那条地址：优先直链，没有再退回网盘（侧栏胶囊用这个，不该空着）。"""
    direct = primary_direct(files)
    if direct:
        return direct
    for item in files or []:
        for link in item.get("urls") or []:
            url = str(link.get("url") or "")
            if url:
                return url
    return ""


def order_by_edition(files: list[dict]) -> list[dict]:
    """把「本机这一版」的包排到最前。

    内部版与开源版同版本号、不同安装包（`productName` 不同）。清单里两份都列时，
    开源版用户点下载必须拿到开源包 —— 装成内部版等于凭空多出一套应用。
    没标 `edition` 的条目视为「通用」，排在后面当兜底。
    """
    rows = [f for f in (files or []) if isinstance(f, dict)]
    try:
        from . import edition
        kind = str(edition.mark().get("kind") or "")
    except Exception:                            # noqa: BLE001 - 判定不出来就不挑
        kind = ""
    if not kind:
        return rows
    mine = [f for f in rows if str(f.get("edition") or "") == kind]
    generic = [f for f in rows if not str(f.get("edition") or "")]
    # 他版包直接滤掉：开源版不该能下载内部包，云端版不装本地包（只提示镜像更新）
    if kind == "cloud":
        return []
    return mine + generic
