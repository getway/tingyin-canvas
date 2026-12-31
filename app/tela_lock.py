# -*- coding: utf-8 -*-
"""本机 Tela 引擎串行锁：native 直调（tela.exe CLI）与 Tela Studio 通道共用。

同一张显卡上两个 tela 进程同时渲染必然抢显存/顶爆显存，所以两条通道必须拿
同一把锁排队。锁只存在本进程内：Tela Studio 界面里手动点的任务不经过画布，
提交前由 Tela Studio 自己的单并发队列兜底，无法从这里拦。
"""
from __future__ import annotations

import threading

LOCK = threading.Lock()
