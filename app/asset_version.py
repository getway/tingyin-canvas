# -*- coding: utf-8 -*-
"""静态资源版本戳：全站只有一个，出 HTML 时统一注入。

为什么不手工维护版本号
----------------------
``/static/`` 下带 ``?v=`` 的资源按 ``immutable`` 缓存一年（见
``main._static_cache_headers``），所以「戳必须随内容变」是硬要求。过去靠改文件的人
顺手把 ``?v=`` 加一：有人写数字（``?v=19``）、有人写日期（``?v=2026.11.15.6``），
同一份资源在十几个页面里各写各的，漏一次就是「新 HTML + 旧 JS」——旧脚本还在给新
页面里已经删掉的节点 ``addEventListener``，初始化抛 TypeError，按钮集体失灵
（2026-11-15 的 AI 应用页，AGENTS 23）。

现在只有一条规则
----------------
1. **唯一来源**：``stamp()`` 取 ``static/`` 树里最新的 mtime，格式
   ``YYYY.MM.DD.HHMM``。任何一个静态文件改过，戳就变；没人需要记得升版。
   ``SIMPLE_ASSET_VERSION`` 可覆盖（离线打包、要固定戳时用）。
2. **HTML 不写版本号**：源文件里 ``/static/...`` 一律不带 ``?v=``，出口经
   ``render()`` 给每个引用补上同一个戳，所以一个页面里不可能出现两个版本。
3. **JS 不写死版本号**：注入样式用 ``window.__ASSET_V__``（HTML 里注入的同一个戳），
   见 ``static/js/canvas-dialog.js`` 这类注入点。

检查脚本：``scripts/cache_bust_check.py``（源码里出现写死的 ``?v=`` 就报错）。
"""
from __future__ import annotations

import datetime as _dt
import os
import re
from pathlib import Path

from . import config

# 扫目录不必每个请求都做：1 秒内的多次请求共用一个戳，改完文件下个请求就能看到。
_TTL = 1.0
_cache: dict[str, float | str] = {"at": 0.0, "stamp": ""}

# /static/ 开头的引用（src/href/内联 JS 里的字符串都算）：到引号、空白、尖括号为止
_STATIC_REF = re.compile(r"(/static/[^\"'\s<>()`]+)")
# 引用里已经带的戳一律抹掉，最后统一补，避免出现 ?v=1&v=2 这种叠罗汉
_OLD_VER = re.compile(r"([?&])v=[^&\"'\s<>]*")


def _scan() -> str:
    """static/ 树里最新的 mtime → 版本戳。空目录（异常状态）退化成当天日期。"""
    newest = 0.0
    root = config.STATIC_DIR
    for base, _dirs, files in os.walk(root):
        for name in files:
            try:
                mtime = os.stat(os.path.join(base, name)).st_mtime
            except OSError:                      # 扫描期间被删/被占用的文件跳过
                continue
            if mtime > newest:
                newest = mtime
    if not newest:
        newest = _dt.datetime.now().timestamp()
    return _dt.datetime.fromtimestamp(newest).strftime("%Y.%m.%d.%H%M")


def stamp() -> str:
    """当前版本戳（带缓存）。"""
    override = config.env("ASSET_VERSION")
    if override:
        return override
    now = _dt.datetime.now().timestamp()
    if _cache["stamp"] and now - float(_cache["at"]) < _TTL:
        return str(_cache["stamp"])
    _cache["stamp"] = _scan()
    _cache["at"] = now
    return str(_cache["stamp"])


def _with_stamp(match: re.Match) -> str:
    url = match.group(1)
    ver = stamp()
    url = _OLD_VER.sub(r"\1", url).rstrip("?&")
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}v={ver}"


# HTML 里注入本页版本，JS 拼资源 URL 时读它，两边必然同戳
_TAG = '<script>window.__ASSET_V__="%s";</script>'


# 全局脚本：在统一出口注入，所有页面自动挂载，不必逐个改 HTML（R10/可维护）。
# 放在补戳之前插入，下方的 _STATIC_REF.sub 会给它们补上同一个戳（R16）。
#   - global-agent.js：AI 助手
#   - save-file.js：统一「另存为」，拦下所有 a[download] 走原生/系统对话框
#   - message-bell.js：右上角消息铃铛（只挂系统通知；任务归画布活动栏）
_GLOBAL_TAGS = (
    ('global-agent.js', '<script src="/static/js/global-agent.js" defer></script>'),
    ('save-file.js', '<script src="/static/js/save-file.js" defer></script>'),
    ('message-bell.js', '<script src="/static/js/message-bell.js" defer></script>'),
)
# 前端 API 出口（static/js/lib/api.js）：页面里的 `function api(...)` 只是它的一行别名，
# 所以它必须**早于任何页面脚本**执行 —— 放在 <head> 之后，不是 </body> 前。
_API_TAG = '<script src="/static/js/lib/api.js"></script>'
# DOM 小工具（static/js/lib/dom.js）：页面里的 `function esc(...)` 同样只是一行别名。
_DOM_TAG = '<script src="/static/js/lib/dom.js"></script>'
# 版本类型徽标样式（static/css/edition-badge.css）：内部版 / 开源版的区分，20 个页面
# 共用一份。跟上面两个脚本一样在出口注入，**不逐个改 HTML** —— 徽标标记本身由
# `app/edition_mark.py` 按包类型现填，样式必须同时到位，否则第一屏是一段裸文字。
_BADGE_CSS_TAG = '<link rel="stylesheet" href="/static/css/edition-badge.css">'
# 站内弹层样式（static/css/canvas-dialog.css）：canvas-dialog.js 在 20 个页面加载，
# 但样式过去只有 home.html 自己引 —— 别的页面调 `siteConfirm` / `siteToast` 时，
# 弹层与角标都是**裸 DOM**（浅底黑字压在深色画布上、没有遮罩层级），看着像坏了。
# JS 与样式同生共死：跟着脚本一起在出口注入，不逐个改 20 个 HTML。
_DIALOG_CSS_TAG = '<link rel="stylesheet" href="/static/css/canvas-dialog.css">'
# 历史变量名：c205 用它断言「出口注入全局助手」，保留别名免得改测试（R12）
_GLOBAL_AGENT_TAG = _GLOBAL_TAGS[0][1]


def render(page: Path, inject_globals: bool = True) -> str:
    """读一个 HTML 文件，给所有 /static/ 引用补上统一戳，并注入 __ASSET_V__。

    `inject_globals=False` 只跳过「全局挂件」（AI 助手 / 另存为 / 消息铃铛），
    版本戳、lib/api.js、lib/dom.js、徽标与弹层样式照旧注入。给谁用：`static/setup.html`
    —— 首次设置阶段远程请求还没被放行，那几个全局脚本一加载就会打一串 428，
    用户打开一个向导却先在控制台看到满屏红字。这是**唯一**的例外，别的页面不要用。
    """
    text = page.read_text(encoding="utf-8")
    for tag, name in ((_API_TAG, "lib/api.js"), (_DOM_TAG, "lib/dom.js"),
                      (_BADGE_CSS_TAG, "edition-badge.css"),
                      (_DIALOG_CSS_TAG, "canvas-dialog.css")):
        if name in text:
            continue
        text, hit = re.subn(r"(<head[^>]*>)", lambda m, tag=tag: m.group(1) + tag, text, count=1)
        if not hit:
            text = tag + text
    for name, tag in (_GLOBAL_TAGS if inject_globals else ()):
        if name in text:
            continue
        # 插到 </body> 前：DOM 就绪后 defer 执行，先于任何用户点击。
        if "</body>" in text:
            text = text.replace("</body>", tag + "\n</body>", 1)
        else:
            text += tag
    text = _STATIC_REF.sub(_with_stamp, text)
    tag = _TAG % stamp()
    if "__ASSET_V__" not in text:
        # 放在 <head> 之后：任何页面脚本都还没跑，读得到
        text, hit = re.subn(r"(<head[^>]*>)", lambda m: m.group(1) + tag, text, count=1)
        if not hit:
            text = tag + text
    return text
