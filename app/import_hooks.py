# -*- coding: utf-8 -*-
"""导入工作流时要用的两项能力的晚绑定：自动适配面板、接进来就体检一次。

`param_studio`（自动适配面板）和 `workflow_health`（体检）反过来都要用 `workflow_import`，
而 `workflow_import` 导入时要用它们 —— 互相 import 会成环。改成登记：需要这两项能力的那一层
（`routes_import_simple`，导入 API）把它们登记进来，`workflow_import` 只 import 这个叶子。

没人登记 = 这个进程没加载对应模块，调用方按「这项做不了」处理 —— 两个调用点本来就是
「失败不该让导入失败」。
"""
from __future__ import annotations

_HOOKS: dict = {}


def bind(name: str, fn) -> None:
    """登记一项能力（`autopanel` / `health_check`）；登记晚绑定，patch 原模块属性照样生效。"""
    _HOOKS[name] = fn


def call(name: str, *args, **kwargs):
    """按名字调用；没人登记就抛 LookupError（调用方按「做不了」处理）。"""
    fn = _HOOKS.get(name)
    if fn is None:
        raise LookupError(f"{name} 没登记（对应模块没加载）")
    return fn(*args, **kwargs)
