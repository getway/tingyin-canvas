# -*- coding: utf-8 -*-
"""执行端（comfy）能力的晚绑定视图：谁要 comfy 的东西，都从这里取。

comfy 要用 lora_lib / workflow_models / progress_hub 的东西，这几个又都要 comfy 的
「节点表 / 缓存 / 采样进度」——让它们 import comfy 会成环。办法是 comfy 在导入末尾
把自己的函数登记进来（`bind`），它们只 import 这个叶子。

登记的是一层晚绑定：调用时才取 comfy 的函数，所以单测 patch `comfy.object_info`、
`progress_hub.snapshot` 这类属性时这里照样跟着变（直接登记函数对象会把 patch 隔过去）。
没人登记的项 = 这个进程没加载对应的模块，按「查不了」处理。
"""
from __future__ import annotations

_HOOKS: dict = {}


class UnboundComfy(Exception):
    """comfy 没加载（或没登记这一项）时抛的：调用方按「查不了」处理。"""


def bind(hooks: dict) -> None:
    """登记一批能力（comfy / progress_hub 在导入末尾调用）。"""
    _HOOKS.update(hooks)


class _Comfy:
    """按名字取 comfy 的能力：拿到的总是函数，调用时才去取登记的钩子。"""

    def __getattr__(self, name):
        if name == "ComfyError":
            return _HOOKS.get("comfy_error", lambda: UnboundComfy)()
        if name == "MODEL_EXTS":
            return _HOOKS.get("model_exts", lambda: ())()
        if name == "current_target":
            return _HOOKS.get("current_target", lambda: None)
        if name == "cached_info":
            return _HOOKS.get("cached_info", lambda: {})
        if name == "progress_snapshot":
            return _HOOKS.get("progress_snapshot", lambda _pid: None)

        def call(*args):
            fn = _HOOKS.get(name)
            if fn is None:
                raise self.ComfyError("comfy 未加载")
            return fn(*args)
        return call


COMFY = _Comfy()
