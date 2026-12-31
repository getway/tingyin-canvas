# -*- coding: utf-8 -*-
"""版本更新检查：只回答「有没有新版本」，不下载、不安装、不改任何文件。

刻意做得很小，因为它是启动路径上的外部网络请求，做多了就是负担。四条边界：

  1. **只读**。整个模块不下载安装包、不写版本号、不做替换。用户看到提示后自己去
     Release 页面取 —— 自动更新的风险（半装、签名、杀不掉旧进程）远大于收益。
  2. **查询要能区分「确认最新」和「没查成」**。这两个在 UI 上是两句话：
     前者可以说「已是最新版本」，后者只能说「暂时无法检查」。把超时/404/限流
     都说成「已是最新」，等于让用户以为自己在用最新版。
  3. **失败也要缓存一小会儿**。不缓存的话，网络不通时每点一次「检查更新」都要
     再等满一次超时；缓存 5 分钟，用户点得再勤也只疼一次。
  4. **版本比较不能用字符串**。`"1.10.0" < "1.9.0"` 在字符串序里成立，会让已经
     升级的人被反复提示「有新版本」。

清单支持三种形状（都不含任何私密信息）：
  - GitHub Releases API：`{"tag_name": "v0.2.0", "body": "...", "html_url": "..."}`
  - 自建清单（老）：`{"version": "0.2.0", "notes": "...", "url": "..."}`
  - 自建清单（新）：顶层给版本，`files[]` 列每一份包，每份包再列 `urls[]`：

        {"version": "0.2.42", "channel": "stable", "notes": "...",
         "files": [{"name": "…setup.exe", "size": 50234321, "sha256": "…",
                    "urls": [{"kind": "direct",  "url": "https://…/x.exe"},
                             {"kind": "netdisk", "url": "https://pan.quark.cn/s/…",
                              "passcode": "9wnH", "folder": "…"}]}]}

  「服务器只给清单、包放网盘」时：清单里只有 `netdisk` 那一条，`sha256` 照样给 ——
  用户从网盘取回同一份文件也能核对。有直链就多一条 `direct`，客户端走自动下载。
"""
from __future__ import annotations

import json
import re
import threading
import time
from typing import Any, Optional

import httpx

from . import __version__, config, ext, proxy_env
from .update_manifest import (any_url, files_of, order_by_edition,
                              plugins_of, primary_direct)

# 查询结果的四种定性。ok 之外都不是「已是最新」，只是「这次没得到答案」。
OK = "ok"
NO_RELEASE = "no_release"     # 仓库还没发布过版本（404），属于正常状态
UNREACHABLE = "unreachable"   # 连不上 / 超时
ERROR = "error"               # 响应来了但不能用（限流、5xx、格式不对）

# 单飞锁：几个入口（状态栏、设置页、手动点）同时问，只让一个真的发请求。
# 后进来的会在锁上等，等到了直接命中刚写好的缓存。
_LOCK = threading.Lock()
_CACHE: dict[str, Any] = {"at": 0.0, "data": None}
_FAIL_TTL = 300

# 只取「数字段」：v1.2.3 / 1.2.3-beta.1 / 2026.11.15 都能吃
_VERSION_RE = re.compile(r"(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.\-]+))?")


def parse_version(text: str) -> Optional[tuple[tuple[int, ...], str]]:
    """把版本串拆成（数字段元组, prerelease 后缀）。

    解析不出来返回 None —— 宁可认为「不知道谁新」，也不猜。
    """
    raw = str(text or "").strip().lstrip("vV")
    if not raw:
        return None
    hit = _VERSION_RE.search(raw)
    if not hit:
        return None
    numbers = tuple(int(part) for part in hit.group(1).split(".") if part != "")
    if not numbers:
        return None
    return numbers, str(hit.group(2) or "")


def compare(left: str, right: str) -> int:
    """比较两个版本号：left 新于 right 返回 1，相同 0，旧 -1。

    段数不等时短的一侧补 0（"1.2" 等于 "1.2.0"）。
    prerelease 更低：1.0.0-beta < 1.0.0，这是语义化版本的规定，
    不按字典序比（否则 "beta" > "" 会得出相反结论）。
    """
    a = parse_version(left)
    b = parse_version(right)
    if a is None or b is None:
        return 0
    left_nums, right_nums = a[0], b[0]
    width = max(len(left_nums), len(right_nums))
    for index in range(width):
        x = left_nums[index] if index < len(left_nums) else 0
        y = right_nums[index] if index < len(right_nums) else 0
        if x != y:
            return 1 if x > y else -1
    left_pre, right_pre = a[1], b[1]
    if left_pre and not right_pre:
        return -1
    if right_pre and not left_pre:
        return 1
    if left_pre != right_pre:
        return 1 if left_pre > right_pre else -1
    return 0


# 自建清单可能比 GitHub 那套多给几个字段：强制更新、最低支持版本、包校验值。
# 这里列成白名单并原样透传 —— 认得它们的调用方能用上，认不得的读不到也不影响。
# 只收标量：清单是外部数据，不该让一个嵌套对象混进 `/api/update` 的结果里。
EXTRA_FIELDS = ("force", "mandatory", "min_supported", "size", "sha256",
                "published_at", "hosted", "channel", "below_floor",
                "previous_version", "rollback_url")

# 渠道：稳定版清单不该把开发版推给普通用户，反过来开发版可以收到正式版。
# 判据只有一个 —— 版本串里的预发布后缀（`0.2.42-dev.11` 的 `dev`），不另开配置：
# 另开一份「我这台是什么渠道」的开关，就会出现「包是 dev、配置写 stable」的对不上。
STABLE = "stable"
_ALLOW_UPGRADE_TO = {("", ""), (STABLE, STABLE)}


def channel_of(version: str) -> str:
    """版本串 → 渠道名。`0.2.42` 是 stable，`0.2.42-dev.11` 是 dev，`-beta.2` 是 beta。"""
    parsed = parse_version(version)
    if parsed is None:
        return ""
    pre = parsed[1].strip().lower()
    if not pre:
        return STABLE
    return pre.split(".")[0] or STABLE


def _accept_channel(remote: str, local: str) -> bool:
    """线上这条更新该不该推给本机。

    认不出任何一边就不拦（老清单没有 channel 字段，拦了等于让老用户永远收不到更新）。
    稳定的**唯一**例外：本机是 stable、线上不是 —— 这是「把开发包推给普通用户」，
    必须拦；反过来 dev 用户收到正式版是正常升级路径。
    """
    remote = str(remote or "").strip().lower()
    local = str(local or "").strip().lower()
    if not remote or not local:
        return True
    if (remote, local) in _ALLOW_UPGRADE_TO:
        return True
    if local != STABLE and remote == STABLE:
        return True
    return remote == local


def normalize(payload: Any) -> Optional[dict]:
    """把清单归一成 `{version, notes, url, ...}`；缺版本号返回 None。"""
    if not isinstance(payload, dict):
        return None
    version = str(payload.get("version") or payload.get("tag_name") or "").strip()
    if not version:
        return None
    notes = str(payload.get("notes") or payload.get("body") or "").strip()
    url = str(payload.get("url") or payload.get("html_url") or "").strip()
    if url and not url.lower().startswith(("http://", "https://")):
        # 清单里的 url 直接给用户点，只放行 http(s)：javascript: 之类的
        # 一旦进了前端 href 就是一个可点的脚注。
        url = ""
    info = {"version": version, "notes": notes[:2000], "url": url}
    for key in EXTRA_FIELDS:
        value = payload.get(key)
        if isinstance(value, (str, int, float, bool)):
            info[key] = value
    return info


def _fetch(url: str, timeout: float) -> tuple[str, Any]:
    """发一次查询，返回 `(state, payload_or_reason)`。不抛异常给上层。"""
    headers = {
        # GitHub API 不接受没有 UA 的请求（回 403），自建清单也普遍需要它
        "User-Agent": f"libtvs-simple/{__version__}",
        "Accept": "application/vnd.github+json, application/json",
    }
    try:
        with httpx.Client(timeout=httpx.Timeout(timeout), follow_redirects=True,
                          **proxy_env.httpx_kwargs(url)) as client:
            response = client.get(url, headers=headers)
    except Exception as exc:  # noqa: BLE001 - 网络问题一律归到「没查成」
        return UNREACHABLE, f"连不上更新服务（{type(exc).__name__}）"
    if response.status_code == 404:
        return NO_RELEASE, "更新服务上还没有发布过版本"
    if response.status_code in (403, 429):
        # GitHub 未登录限流是 403（不是 429），两者都按「稍后再试」处理，
        # 不能让用户以为项目没了新版本。
        return ERROR, "更新服务暂时拒绝访问（可能触发了频率限制），稍后再试"
    if response.status_code >= 400:
        return ERROR, f"更新服务返回 HTTP {response.status_code}"
    try:
        return OK, response.json()
    except (ValueError, json.JSONDecodeError):
        return ERROR, "更新服务的响应不是合法 JSON"


_ROLLBACK_HINT = ("升级前保留旧版安装包；新版异常时先关画布、装回旧版，"
                  "数据目录不动即可回滚。下载校验不通过不要安装，删包重下。")


def _edition_kind() -> str:
    import os
    if os.environ.get("SIMPLE_EDITION", "").strip().lower() == "cloud":
        return "cloud"
    return "internal" if ext.registry.has_internal_extension() else "open"


def _plugin_updates(declared: list[dict], latest: str) -> list[dict]:
    """插件小版提示：清单声明了更新的插件版本，或插件大版本落后线上主干。

    规则：主干/UI/插件统一 0.3.x、patch 可不同 —— patch 不同不提示，
    只在声明版本更高或 major.minor 落后时提示。
    """
    installed = ext.registry.list_extensions()
    by_id = {str(d.get("id")): d for d in declared}
    out = []
    for rec in installed:
        cur = str(rec.get("release_version") or rec.get("version") or "")
        if not parse_version(cur):
            continue
        want = by_id.get(str(rec.get("id") or ""))
        if want and compare(want["version"], cur) > 0:
            out.append({"id": rec.get("id"), "name": want["name"],
                        "current": cur, "latest": want["version"],
                        "url": want.get("url", ""), "sha256": want.get("sha256", "")})
            continue
        a, b = parse_version(cur), parse_version(latest)
        if a and b and a[0][:2] < b[0][:2]:
            out.append({"id": rec.get("id"), "name": rec.get("name") or rec.get("id"),
                        "current": cur, "latest": latest, "url": "", "sha256": ""})
    return out


def _blank(current: str) -> dict:
    """结果骨架。字段先摆全，前端就不必判 `undefined`。"""
    return {
        "current": current,
        "latest": "",
        "available": False,
        # force 默认 False：远端没说「必须升」时，前端只能当它是可选更新。
        # 默认写成 True 会让每一个查不到清单的客户端都被判成「必须升级」。
        "force": False,
        "notes": "",
        "url": "",
        # 包的候选地址（direct = 程序可自动下载，netdisk = 人工取、靠 sha256 核对）。
        # 清单只给地址不给包，是发布侧的选择；这里只负责如实透传。
        "files": [],
        "direct_url": "",
        "channel": "",
        "local_channel": channel_of(current),
        "blocked_by_channel": False,
        "checked_at": 0.0,
        "message": "",
        "source": "",
        "edition": _edition_kind(),
        "plugin_updates": [],
        "rollback_hint": _ROLLBACK_HINT,
    }


def _verdict(base: dict, info: dict, files: list[dict], current: str,
             declared_plugins: list[dict] | None = None) -> dict:
    """清单 + 本机版本 → 结论：有没有更新、能不能提示、说哪句话。"""
    files = order_by_edition(files)
    remote_channel = str(info.get("channel") or "").strip().lower()
    # 版本串自带 `-dev` / `-beta` 时**以版本串为准**，不信清单声明的 channel。
    # 清单是外部数据：老服务端（hub 的扁平形状）会把 `0.2.42-dev.11` 标成
    # `"channel": "stable"`，只认声明就会把开发包推给每一个稳定版用户。
    guessed = channel_of(info["version"])
    if guessed != STABLE:
        remote_channel = guessed
    base["latest"] = info["version"]
    base["notes"] = info["notes"]
    base["url"] = info["url"] or any_url(files)
    base["files"] = files
    base["direct_url"] = primary_direct(files)
    base["channel"] = remote_channel
    base["state"] = OK
    base["plugin_updates"] = _plugin_updates(declared_plugins or [], info["version"])
    if base["edition"] == "cloud" and compare(info["version"], current) > 0:
        base["message"] = (f"云端版有新镜像 {info['version']}（当前 {current}）："
                           "重开实例选新镜像即可，数据在云盘不丢")
    # 自建清单的附加语义（强制更新 / 最低支持版本 / 校验值）直接落进结果。
    # **本地不重算 force**：判定依赖服务端那条 min_supported 规则，本地没有这份
    # 知识，重算只会把「必须升级」误判成「可选升级」。
    for key in EXTRA_FIELDS:
        if key in info:
            base[key] = info[key]
    delta = compare(info["version"], current)
    if delta > 0 and not _accept_channel(remote_channel, base["local_channel"]):
        # 有更新的版本，但它不属于本机渠道：**不能说「有新版本」**，否则普通用户
        # 会被推到开发包上；也不能说「已是最新」，那是撒谎。给第三句话。
        base["blocked_by_channel"] = True
        base["message"] = (
            f"线上最新 {info['version']} 属于 {remote_channel or '未知'} 渠道，"
            f"当前是 {base['local_channel']} 渠道，不提示升级")
    elif delta > 0:
        base["available"] = True
        if base["edition"] != "cloud":
            base["message"] = f"有新版本 {info['version']}（当前 {current}）"
    elif delta == 0:
        base["message"] = f"已是最新版本（{current}）"
    else:
        # 本地版本比线上还新：多半是开发中（或用户自己改了版本号）。
        # 不提示更新，也不说「已是最新」—— 那句话在这里是错的。
        base["message"] = f"当前版本 {current} 高于线上最新 {info['version']}"
    return base


def _with_channel(url: str, channel: str) -> str:
    """按本机渠道给清单地址带上 `channel=`。

    hub 的 `/v1/latest` 是**按 channel 过滤**的（服务端默认 stable），而配置里只存
    一个基址。不带这个参数，开发版客户端永远只看到稳定渠道那一条 —— dev 包传上去
    等于没传。稳定版不加参数，保持与老服务端（不认 channel）的兼容。
    地址里已经写了 `channel=` 就原样尊重：那是人显式指定的，不该被覆盖。
    """
    if not channel or channel == STABLE or "channel=" in url:
        return url
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}channel={channel}"


def _payload(url: str = "", timeout: float = 0.0, current: str = "") -> dict:
    """真正做一次查询并组装结果（不含缓存）。"""
    url = url or config.UPDATE_URL
    current = current or __version__
    url = _with_channel(url, channel_of(current))
    base = _blank(current)
    if not url:
        base.update(state=ERROR, message="没有配置更新清单地址")
        return base

    state, payload = _fetch(url, timeout or config.UPDATE_TIMEOUT)
    source = "github" if "api.github.com" in url else "hub"
    if state != OK:
        fallback = str(getattr(config, "UPDATE_FALLBACK_URL", "") or "").strip()
        if fallback and fallback != url:
            f_state, f_payload = _fetch(fallback, timeout or config.UPDATE_TIMEOUT)
            if f_state == OK and normalize(f_payload):
                state, payload, source = OK, f_payload, "github"
        if state != OK:
            # 这里的消息不能出现「已是最新」：没查成就是没查成
            base.update(state=state, message=payload, source=source)
            return base

    info = normalize(payload)
    if not info:
        base.update(state=ERROR, message="更新清单里没有版本号", source=source)
        return base

    base["source"] = source
    return _verdict(base, info, files_of(payload), current, plugins_of(payload))


def status(force: bool = False) -> dict:
    """返回更新检查结果。命中缓存时不再发请求。

    `force=True` 用于用户手动点「检查更新」：跳过缓存，但仍然串行（单飞）。
    """
    if not config.UPDATE_CHECK:
        return {
            "current": __version__, "latest": "", "available": False,
            "notes": "", "url": "", "checked_at": 0.0, "enabled": False,
            "state": "disabled",
            "message": "更新检查已关闭（SIMPLE_UPDATE_CHECK=off）",
        }
    with _LOCK:
        cached = _CACHE.get("data")
        age = time.time() - float(_CACHE.get("at") or 0)
        ttl = config.UPDATE_TTL if (cached and cached.get("state") == OK) else _FAIL_TTL
        if cached and not force and age < ttl:
            return dict(cached, enabled=True, cached=True)
        data = _payload()
        data["checked_at"] = time.time()
        _CACHE["data"] = data
        _CACHE["at"] = time.time()
        return dict(data, enabled=True, cached=False)


def reset() -> None:
    """清空缓存（测试与「切换更新源」后使用）。"""
    with _LOCK:
        _CACHE["data"] = None
        _CACHE["at"] = 0.0
