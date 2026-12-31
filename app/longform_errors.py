# -*- coding: utf-8 -*-
"""长视频错误类型（叶子模块，不依赖任何人）。

longform_plan / longform_scope 等纯规则模块要抛这个错，longform 编排主干
也要抛；放主干里会逼纯规则模块延迟 import 回主干成环（import_lint 门禁），
所以下沉到这里，longform.py 转出保持 ``longform.LongformError`` 兼容。
"""
from __future__ import annotations


class LongformError(Exception):
    """给路由转 400/404 的人话错误。"""
