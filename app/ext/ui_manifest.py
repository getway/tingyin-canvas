# -*- coding: utf-8 -*-
"""扩展前端清单与页面注入标签构造（从 ext/registry 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

from typing import Any


def build_ui_manifest(reg: Any) -> dict[str, Any]:
    navs = sorted(reg._nav_items, key=lambda n: (n.order, n.id))
    return {
        "extensions": reg.list_extensions(),
        "settings_tabs": [
            {"ext_id": t.ext_id, "id": t.id, "label": t.label, "page": t.page,
             "icon": t.icon, "group": t.group, "count": t.count}
            for t in reg._settings_tabs
        ],
        "nav_items": [
            {"ext_id": n.ext_id, "id": n.id, "label": n.label, "href": n.href,
             "icon": n.icon, "group": n.group, "order": n.order, "badge": n.badge}
            for n in navs
        ],
        "scripts": [
            {"ext_id": s.ext_id, "url": s.url, "pages": list(s.pages),
             "defer": s.defer, "head": s.head}
            for s in reg._scripts
        ],
        "styles": [
            {"ext_id": s.ext_id, "url": s.url, "pages": list(s.pages)}
            for s in reg._styles
        ],
        "channel_popovers": [
            {"ext_id": c.ext_id, "provider": c.provider_id,
             "source_kind": c.source_kind, "script": c.popover_script}
            for c in reg._channels.values() if c.popover_script
        ],
        "nav_prefixes": sorted({p.nav_match for p in reg._pages.values() if p.nav_match}),
    }


def build_page_inject_tags(reg: Any, page_key: str) -> tuple[list[str], list[str], list[str]]:
    """返回 (styles, head_scripts, body_scripts)。"""
    styles = [
        f'<link rel="stylesheet" href="{s.url}">'
        for s in reg._styles if "*" in s.pages or page_key in s.pages
    ]
    head_scripts = [
        f'<script src="{s.url}"></script>'
        for s in reg._scripts
        if s.head and ("*" in s.pages or page_key in s.pages)
    ]
    scripts = [
        f'<script src="{s.url}"{" defer" if s.defer else ""}></script>'
        for s in reg._scripts
        if not s.head and ("*" in s.pages or page_key in s.pages)
    ]
    for c in reg._channels.values():
        if c.popover_script and page_key == "h3":
            tag = f'<script src="{c.popover_script}" defer></script>'
            if tag not in scripts:
                scripts.append(tag)
    return styles, head_scripts, scripts
