# -*- coding: utf-8 -*-
"""把「内部版 / 开源版」写进页面：注入点只有 `main._html()` 一个。

为什么不在 19 份 HTML 里各写一个徽标
------------------------------------
开源树是内部树的**剔除产物**（`app/edition.py` 的清单），两份页面文件完全一样。
徽标要是写进 HTML，就得在 19 个文件里各写一遍 —— 改一句文案要动 19 处，
而漏一处就是「首页说开源版、设置页说内部版」。所以标记只留两个模板位置
（`<html>` 的属性、品牌区那枚 `<i>`），由这里按包类型现填。

样式也不在这儿：`static/css/edition-badge.css` 由统一出口（`asset_version.render`）
挂进每个页面，颜色只按 `html[data-edition]` 走，不按页面走。

判据只看模块在不在，见 `edition.internal()` —— 开源包里 `pack.kind` 必然是 `open`。
"""
from __future__ import annotations

import re

# 两个品牌位：自建页是 `.brand-name`，画布页是 `.h3-side-name`（基线里不能改，R3），
# 同一页只会命中其中一个。徽标贴在产品名后面，跟品牌图形一起常驻侧栏。
_BRAND = re.compile(r'(<div class="(?:brand-name|h3-side-name)">)([^<]+)(</div>)')
# `<html lang="zh-CN">` 这类开标签：属性插在里面，不新造一层包裹
_HTML_TAG = re.compile(r"<html\b([^>]*)>", re.I)
# 已经注入过的标记（重复 decorate 不叠第二枚徽标）
_OURS = re.compile(r"<html\b[^>]*data-edition=", re.I)


def decorate(html: str, pack: dict | None) -> str:
    """给一页 HTML 打上版本类型：`<html data-edition>` + 品牌区徽标。

    `pack` 来自 `edition.mark()`（`{kind, label, note}`）。`kind` 不是
    `internal/open` 就原样返回 —— 宁可页面上没有徽标，也不猜一个。
    """
    pack = pack if isinstance(pack, dict) else {}
    kind = str(pack.get("kind") or "").strip().lower()
    label = str(pack.get("label") or "").strip()
    if kind not in ("internal", "open") or not label:
        return html
    note = str(pack.get("note") or "").strip()
    out = _tag_html(html, kind, label)
    badge = ('<i class="ed-badge ed-%s" title="%s">%s</i>'
             % (kind, _attr(note), _text(label)))
    return _BRAND.sub(lambda m: m.group(0) if "ed-badge" in m.group(0)
                      else m.group(1) + m.group(2) + badge + m.group(3), out)


def _tag_html(html: str, kind: str, label: str) -> str:
    """`<html>` 上挂 `data-edition` / `data-edition-label`：CSS 与排障都用它。"""
    if _OURS.search(html):
        return html
    attrs = 'data-edition="%s" data-edition-label="%s"' % (kind, _attr(label))
    return _HTML_TAG.sub(lambda m: "<html%s %s>" % (m.group(1) or "", attrs), html, count=1)


def _attr(value: str) -> str:
    return (value.replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def _text(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
