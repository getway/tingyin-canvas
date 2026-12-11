# -*- coding: utf-8 -*-
"""安装包从哪下载：网站与桌面版共用的**唯一**配置源。

为什么要有这个文件：安装包不在仓库里，也不在 HTTP 服务器上（签名与体积都不适合
塞进静态目录），实际是放在网盘共享目录里的。以前「最新安装包在哪」只散落在
README、发布记录和人的记忆里，于是每换一次包就要改若干处文案，还容易漏。

两条规矩：

  1. **改文件不改代码**。默认值写在 `DEFAULTS`（跟着代码走，保证新装的机器一开机
     就有正确的下载入口），实际生效的是 `<数据目录>/distribution.json`。那份文件
     首次读取时自动生成，之后用户（或发布流程）只改它，前端刷新即生效。
  2. **只做只读下发**。这个模块不发网络请求、不校验签名、不下载任何东西。
     「版本核对」是 `scripts/dist_check.py` 的活，它会在发布前跑。

配置形状（`<数据目录>/distribution.json`）::

    {
      "windows": {
        "share_url": "https://pan.quark.cn/s/xxxxxxxx",
        "passcode": "<你的提取码>",
        "folder": "听音画布-分享版/windows安装包",
        "latest": {"version": "0.2.3", "file": "TingyinCanvas_0.2.3_x64-setup.exe",
                   "size": 50377163, "sha256": "…", "released_at": "2026-11-22 12:25"},
        "archive": [{"version": "0.2.2", "file": "…", "size": 50379823}],
        "notes": ""
      }
    }

`share_url` 只放行 http(s)：它最终会变成前端一个可点的链接，`javascript:` 之类的
一旦漏进去就是一个可点的脚注。
"""
from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qs, urlsplit

from . import __version__, config, update_check

ROOT = config.ROOT
FILE_NAME = "distribution.json"

# 安装包实际落脚处（发布构建的产物目录）。冻结版后端里没有这个目录 —— 它只在
# 打包机上存在，`status()` 会如实报 present=False，这不是错误。
BUNDLE_DIR = config.ROOT / "desktop" / "src-tauri" / "target" / "release" / "bundle" / "nsis"

DEFAULTS: dict[str, Any] = {
    "windows": {
        # 真实分享地址与提取码只放 <数据目录>/distribution.json（用户数据，不进仓库）。
        # 这里只留一个显然不可用的占位地址，开源后不能把作者的网盘链接写进代码里。
        "share_url": "https://pan.quark.cn/s/xxxxxxxx",
        "passcode": "",
        "folder": "听音画布-分享版/windows安装包",
        # size / sha256 留空表示「未知」：写死在代码里会和真实产物差几十字节
        # （改这几行本身就会改变包内容），于是永远对不上。发版后用
        # `scripts/dist_check.py --write` 把真实值写进 data/distribution.json（用户数据，
        # 不进包），代码里只保证「版本 + 文件名」永远跟着 app.__version__ 走。
        "latest": {
            # 跟着 app.__version__ 走，不再手改：这一版漏改过一次（代码 0.2.6、
            # 默认值还写着 0.2.5），设置页就会挂着一份对不上的包。
            "version": __version__,
            "file": f"TingyinCanvas_{__version__}_x64-setup.exe",
            "size": 0,
            "sha256": "",
            "released_at": "",
        },
        "archive": [
            {"version": "0.2.3", "file": "TingyinCanvas_0.2.3_x64-setup.exe", "size": 50377163},
            {"version": "0.2.2", "file": "TingyinCanvas_0.2.2_x64-setup.exe", "size": 50379823},
            {"version": "0.2.1", "file": "TingyinCanvas_0.2.1_x64-setup.exe", "size": 50321382},
        ],
        "notes": "",
    },
    # 内部版从哪拿（目前只有豆包这一项要内部版）。开源仓库里这几个字段留空：
    # 真实获取页与联系方式只在发布流程或 hub 后台里写，代码里不出现个人联系方式
    # （R14）。空值时界面退回内置常量，不显示空行，也不编一个号码。
    "internal": {
        "url": "",
        "contact": "",
        "note": "",
    },
}


def path() -> Path:
    """配置文件位置。放数据目录而不是仓库：升级冲不掉，用户也好找。"""
    return Path(config.DATA_DIR) / FILE_NAME


def defaults() -> dict:
    return deepcopy(DEFAULTS)


def _merge(base: Any, extra: Any) -> Any:
    """深合并：字典逐键覆盖，其它（含列表）整体替换。

    用「覆盖」而不是「追加」：用户把 archive 里旧包删掉，就该真的删掉，
    不能被代码里的默认值又补回来。
    """
    if isinstance(base, dict) and isinstance(extra, dict):
        out = dict(base)
        for key, value in extra.items():
            out[key] = _merge(base[key], value) if key in base else value
        return out
    return deepcopy(extra)


def release_file() -> Path:
    """随包发布的分发配置（dev/私有打包时由发布流程写真实链接进去）。

    仓库里没有这份文件（进 .gitignore，开源仓库不能带作者的网盘链接）；
    冻结打包时 `desktop/scripts/build_backend.py` 会把仓库根那份（若有）复制进
    `_internal`，于是新装的机器第一次打开设置页看到的也是真实下载入口，
    而不是代码里的占位符。源码环境 ROOT 就是仓库根，行为一致。
    """
    return ROOT / "distribution.release.json"


def _read_json(target: Path) -> Optional[dict]:
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None


def load(where: Optional[Path] = None) -> dict:
    """读配置。合并顺序：代码默认 < 随包发布配置 < 用户数据目录那份。

    文件不存在或坏了都跳过对应一层 —— 下载入口不该因为一个坏 JSON 消失。
    """
    data = defaults()
    release = _read_json(release_file())
    if release:
        data = _merge(data, release)
    if where is None:
        user = _read_json(path())
        if user:
            data = _merge(data, user)
        return data
    raw = _read_json(Path(where))
    if raw:
        data = _merge(data, raw)
    return data


def ensure_file(where: Optional[Path] = None) -> Path:
    """把生效配置落成一份可编辑的文件（已存在则不动，绝不覆盖用户的修改）。

    落盘的是 `load()` 的结果（含随包发布层），不是裸 DEFAULTS：新装机器上
    第一次生成用户文件时就该是真实链接，用户后续直接改这一份即可。
    """
    target = Path(where) if where else path()
    if target.exists():
        return target
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(load(), ensure_ascii=False, indent=2) + "\n",
                          encoding="utf-8")
    except OSError:
        # 数据目录只读（比如装在 Program Files 里）：不写文件也要能跑，用默认值顶着
        pass
    return target


def _safe_url(url: Any) -> str:
    text = str(url or "").strip()
    return text if text.lower().startswith(("http://", "https://")) else ""


def _is_placeholder(url: Any) -> bool:
    """代码默认的占位地址（开源仓库不带私人网盘链接，见 DEFAULTS 注释）。"""
    return "xxxxxxxx" in str(url or "")


def _hub_download_url() -> str:
    """从自建更新服务（UPDATE_URL，oneops.top/hub）取最新版的下载地址。

    与公告 `/api/notices` 同源同纪律：失败不抛、不缓存到磁盘。这里拿到的是
    hub `releases` 表里登记的 `url`（托管包走 `/hub/files/<文件名>`，外链走
    登记的网盘地址），换下载渠道只在 hub 后台改一条记录，所有客户端生效。

    先读 `update_check` 的常规缓存（成功 6h / 失败 5min），缓存里的地址不可用
    才 force 一次 —— `/api/dist` 是设置页每次打开都会请求的接口，不能每次都
    等一个 5s 的外网往返。
    """
    data: dict = {}
    try:
        data = update_check.status()  # 走缓存
    except Exception:  # noqa: BLE001 - 下载入口不该因为更新检查挂掉
        return ""
    if not _usable(data):
        try:
            data = update_check.status(force=True)  # 缓存不可用才打一次真请求
        except Exception:  # noqa: BLE001
            return ""
    if not _usable(data):
        return ""
    return _safe_url(data.get("url"))


def _usable(data: dict) -> bool:
    state = str(data.get("state") or "")
    return state in (update_check.OK, update_check.NO_RELEASE)


def build_link(win: dict) -> str:
    """给用户的完整链接：`share_url` + 提取码（网盘提取码既在 URL 里也在页面上）。

    URL 里已经带了 `pwd` 就以 URL 为准（那是用户手贴的原文），不再重复拼一次；
    提取码为空同样不加，避免拼出 `?pwd=` 这种空参数。

    本地配置只有占位符（新装机器 / 开源构建）时回源 hub 取真实地址 ——
    这正是代码里放 `xxxxxxxx` 占位的原因：真实链接跟着更新服务走，不在包里。
    """
    share = _safe_url(win.get("share_url"))
    code = str(win.get("passcode") or "").strip()
    if share and not _is_placeholder(share):
        if not code:
            return share
        query = urlsplit(share).query
        if "pwd" in parse_qs(query):
            return share
        return share + ("&" if query else "?") + "pwd=" + code
    hub = _hub_download_url()
    if hub:
        return hub
    return share  # hub 也没查成：维持原样（可能还是占位），上层按「没有链接」处理


def status() -> dict:
    """给前端/脚本用的一份快照：配置 + 本机版本 + 本机构建产物是否对得上。

    `stale=True` 表示配置文件里的最新安装包比本机版本旧 —— 这几乎总是「发了新版本
    忘了传包 / 忘了改这一行」，属于必须在发布前修掉的偏差，所以单独标出来。
    """
    cfg = load()
    win = dict(cfg.get("windows") or {})
    latest = dict(win.get("latest") or {})
    version = str(latest.get("version") or "").strip()
    win["link"] = build_link(win)

    delta = update_check.compare(version, __version__) if version else 0
    stale = delta < 0          # 包比本机旧
    ahead = delta > 0          # 包比本机新（本机没跟上，或刚发完还没升版本号）

    bundle = BUNDLE_DIR / str(latest.get("file") or "")
    local = {
        "path": str(bundle),
        "present": bundle.exists(),
        "size": bundle.stat().st_size if bundle.exists() else 0,
    }
    if local["present"] and latest.get("size"):
        local["size_ok"] = int(local["size"]) == int(latest["size"])

    return {
        "windows": win,
        "config_path": str(path()),
        "current": __version__,
        "stale": stale,
        "ahead": ahead,
        "local": local,
    }
