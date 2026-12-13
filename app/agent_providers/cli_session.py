# -*- coding: utf-8 -*-
"""本机 CLI 的常驻会话进程池。

为什么要有（2026-12-09 实测，同一句话「只回一个字：好」）
--------------------------------------------------------
* ``--print`` 每次调用都新起一个 node 进程：纯启动 2.2s，加鉴权初始化 3.8s，
  一轮共 9.8~10.4s。**工具循环每回传一步又是一次新进程**，3 步就是 40 秒。
* 改成 ``--input-format stream-json`` 常驻一个进程后：首轮 6.1s、同进程第二轮
  **1.72s**（只剩模型往返）。

约定
----
* **一个会话一个进程**，键由调用方给（画布 + 助手 + 模型 + 系统提示指纹）。
  同键同时只允许一轮，串行排队 —— 一个进程同时喂两条 stdin 会把两轮上下文搅在一起。
* 只读 stdout 的 ndjson：``{"type":"result"}`` 是本轮结束标记，正文在 ``result`` 字段。
  其余事件（system init / assistant / usage_update）忽略。
* 空闲超 ``IDLE_TTL`` 回收；进程自己退出（eof）立即摘掉，下一轮由调用方用
  「带历史的首轮」重建。回收与摘掉都不抛给用户，只抛给调用方一个 ``SessionGone``。
* 上限 ``MAX_SESSIONS``：本地单用户够用，进程常驻比冷启动值钱，但也不是越多越好。

R7：这里所有等待都是 async；只有 ``kill()``/``sweep`` 是同步的，它们不阻塞。
"""
from __future__ import annotations

import asyncio
import atexit
import json
import time
from collections import deque
from typing import Any

from .. import diag

# 空闲多久回收。10 分钟：够一轮工具循环慢悠悠跑完，也不至于把进程留一整天。
IDLE_TTL = 600.0
# 同时常驻的会话上限。多画布各一个进程，超出按最久未用挤掉。
MAX_SESSIONS = 4
STDERR_TAIL = 40
# 收到原生工具授权请求（control_request / can_use_tool）时的统一回包：拒绝。
# CLI 收到 "denied" 会让模型看到「工具被拒」并继续输出正文，而不是挂死等授权。
DENY_MESSAGE = "本机助手未开放任何工具：请在回答里用 agent-tool 围栏输出动作。"


class SessionGone(RuntimeError):
    """进程没了 / stdin 写不进去 / 协议断了。调用方应重建会话再试一次。"""


class SessionTimeout(RuntimeError):
    """这一轮在超时内没等到 result。进程可能还在跑，但这一轮的结果已经没意义。"""


def text_delta(event: Any) -> str:
    """从 ``stream_event`` 里取正文增量；不是正文（思考、工具参数）一律回空串。

    只认 ``content_block_delta`` + ``text_delta``：思考块（thinking_delta）与工具
    入参（input_json_delta）混进来会把内部推理打成正文，用户看到的是模型的草稿。
    """
    if not isinstance(event, dict) or event.get("type") != "stream_event":
        return ""
    inner = event.get("event")
    if not isinstance(inner, dict) or inner.get("type") != "content_block_delta":
        return ""
    delta = inner.get("delta")
    if not isinstance(delta, dict) or delta.get("type") != "text_delta":
        return ""
    return str(delta.get("text") or "")


class Session:
    """一个常驻 CLI 进程。不要直接 new，走 ``acquire``。"""

    def __init__(self, key: str, argv: list[str], env: dict[str, str]):
        self.key = key
        self.argv = list(argv)
        self.env = dict(env)
        self.proc: asyncio.subprocess.Process | None = None
        self.turns = 0
        # 进程里是否已经有过「真实一轮」（含用户历史）。预热那一轮不算：
        # 它没有历史，若把首轮额度吃掉，接着那条带历史的消息就会丢历史。
        self.history_sent = False
        self.last_used = time.monotonic()
        self._lines: asyncio.Queue[str | None] = asyncio.Queue()
        self._stderr: deque[str] = deque(maxlen=STDERR_TAIL)
        self._lock = asyncio.Lock()
        self._readers: list[asyncio.Task] = []
        self.pid = 0

    # --- 状态 ---------------------------------------------------------
    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    @property
    def is_new(self) -> bool:
        """这一轮是不是它的第一轮 —— 决定要不要补历史。"""
        return self.turns == 0

    def stderr_text(self) -> str:
        return "\n".join(self._stderr).strip()

    # --- 生命周期 -----------------------------------------------------
    async def start(self) -> None:
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *self.argv, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=self.env)
        except OSError as exc:
            raise SessionGone(f"无法启动命令行 agent：{exc}") from None
        self.pid = self.proc.pid or 0
        self._readers = [asyncio.create_task(self._pump_stdout()),
                         asyncio.create_task(self._pump_stderr())]

    async def _pump_stdout(self) -> None:
        proc = self.proc
        assert proc is not None and proc.stdout is not None
        try:
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    return
                line = raw.decode("utf-8", "ignore").strip()
                if line:
                    await self._lines.put(line)
        finally:
            # 无论正常 eof、被杀、还是任务被取消，都要给正等着的那一轮一个了断，
            # 否则它会一直卡在队列上直到超时（表现为「点了没反应」）。
            await self._lines.put(None)

    async def _pump_stderr(self) -> None:
        proc = self.proc
        assert proc is not None and proc.stderr is not None
        while True:
            raw = await proc.stderr.readline()
            if not raw:
                return
            line = raw.decode("utf-8", "ignore").strip()
            if line:
                self._stderr.append(line)

    def kill_now(self) -> None:
        """同步收掉（回收/退出时用）。不断言、不等待，能杀就杀。

        **不 cancel 读流任务**：进程被杀后 ``readline`` 会读到 eof，``_pump_stdout``
        在 finally 里往队列塞 None，正卡在 ``turn`` 里的那一轮因此立刻知道
        「进程没了」，而不是干等到超时。
        """
        proc = self.proc
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except (ProcessLookupError, RuntimeError, OSError):
                pass
        self._readers = []

    async def close(self) -> None:
        if self.proc is not None and self.proc.returncode is None:
            try:
                if self.proc.stdin is not None and not self.proc.stdin.is_closing():
                    self.proc.stdin.close()
                await asyncio.wait_for(self.proc.wait(), timeout=3)
            except (asyncio.TimeoutError, OSError, RuntimeError):
                self.kill_now()

    # --- 一轮 ---------------------------------------------------------
    async def turn(self, text: str, timeout: float = 300.0) -> dict[str, Any]:
        """喂一句话，等 ``type=result`` 的那行事件。返回该事件（正文在 ``result``）。

        需要边生成边看字的调用方走 ``turn_stream``；这个函数是「只要最后结果」的
        简写，两者共用同一把锁与同一份收尾逻辑。
        """
        event: dict[str, Any] | None = None
        async for item in self.turn_stream(text, timeout):
            if item.get("type") == "result":
                event = item.get("event")
        if event is None:
            raise SessionGone("命令行 agent 这一轮没有返回结果")
        return event

    async def turn_stream(self, text: str, timeout: float = 300.0):
        """喂一句话，逐块吐出正文增量，最后吐一条 ``{"type": "result"}``。

        产出形如 ``{"type": "delta", "text": "..."}`` 与 ``{"type": "result",
        "event": {...}}``。出错（进程没了 / 这一轮超时）时把自己从池里摘掉再抛：
        这两种情况进程都**不能再用** —— 超时那轮的 result 还压在管道里，留给下一轮
        就会被当成那一轮的答复（串话比慢更糟）。
        """
        async with self._lock:                  # 串行：一个进程一次只跑一轮
            try:
                async for item in self._turn_stream(text, timeout):
                    yield item
            except (SessionGone, SessionTimeout):
                self._forget()
                raise

    async def _turn_stream(self, text: str, timeout: float):
        if not self.alive:
            raise SessionGone("命令行 agent 进程已退出")
        payload = json.dumps({"type": "user",
                              "message": {"role": "user", "content": text}},
                             ensure_ascii=False) + "\n"
        try:
            assert self.proc is not None and self.proc.stdin is not None
            self.proc.stdin.write(payload.encode("utf-8"))
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError, OSError, RuntimeError) as exc:
            raise SessionGone(f"命令行 agent 的输入流已关闭：{exc}") from None
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise SessionTimeout("命令行 agent 这一轮等待超时")
            try:
                line = await asyncio.wait_for(self._lines.get(), timeout=left)
            except asyncio.TimeoutError:
                raise SessionTimeout("命令行 agent 这一轮等待超时") from None
            if line is None:
                raise SessionGone("命令行 agent 进程在中途退出")
            try:
                event = json.loads(line)
            except ValueError:
                continue                        # 非 JSON 噪声（告警/调试输出）不算事件
            if not isinstance(event, dict):
                continue
            if event.get("type") == "control_request":
                # 原生工具授权请求（can_use_tool 等）。桥接层不实现授权，也不等它：
                # 不回包 CLI 会挂起等授权、我们等 result，互锁到超时（2026-12-12 现场
                # 就是 Bash 函数调用卡满 300 秒）。回 "denied" 让模型看见拒绝原因继续
                # 说正文；同时记 diag——出现这条说明有路径还在给 CLI 发工具定义。
                self._deny_control(event)
                continue
            if event.get("type") == "result":
                self.turns += 1
                self.last_used = time.monotonic()
                yield {"type": "result", "event": event}
                return
            piece = text_delta(event)
            if piece:
                yield {"type": "delta", "text": piece}

    def _deny_control(self, event: dict[str, Any]) -> None:
        """对 control_request 回拒绝 control_response；写不进去也不抛（进程随后会暴露问题）。

        线格式（CLI 侧 ``handleControlResponse`` 认）：``{"type":"control_response",
        "response":{"subtype":"denied","request_id":<原 id>,...}}``。deny 的
        ``message`` 走 ``request_id`` 之外的透传字段，模型在工具结果里能读到原因。
        """
        request = event.get("request")
        tool = str((request or {}).get("tool_name") or
                   (request or {}).get("subtype") or "?") if isinstance(request, dict) else "?"
        diag.note("agents.cli_control_denied",
                  detail=f"tool={tool} request_id={event.get('request_id')}")
        proc = self.proc
        if proc is None or proc.stdin is None:
            return
        reply = json.dumps({"type": "control_response", "response": {
            "subtype": "denied", "request_id": event.get("request_id"),
            "message": DENY_MESSAGE}}, ensure_ascii=False) + "\n"
        try:
            proc.stdin.write(reply.encode("utf-8"))
            # drain 是 await 的，但写不进去属于进程异常，交给下一轮的 SessionGone；
            # 这里绝不因回包失败把正在进行的轮次打断。
            asyncio.get_running_loop().create_task(self._drain_quietly())
        except (BrokenPipeError, ConnectionResetError, OSError, RuntimeError):
            pass

    async def _drain_quietly(self) -> None:
        try:
            if self.proc is not None and self.proc.stdin is not None:
                await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError, OSError, RuntimeError):
            pass

    def _forget(self) -> None:
        """把自己从池里摘掉（进程已不可复用）。"""
        if _pool.get(self.key) is self:
            _kill(self.key)


_pool: dict[str, Session] = {}


def _kill(key: str) -> None:
    session = _pool.pop(key, None)
    if session is not None:
        session.kill_now()


def _sweep(keep: str = "") -> None:
    """同步清扫：先按空闲时长，再按上限挤掉最久未用的。

    ``keep`` 是本次调用正要用/刚建好的那个会话 —— 不能被自己这一趟清扫掉。
    实测踩过：新建进程要 10~30ms，空闲阈值一旦配得比它小，刚建好的会话会在
    收尾清扫里被自己杀掉（表现为 acquire 返回一个已经死掉的进程）。
    """
    now = time.monotonic()
    for key, session in list(_pool.items()):
        if key == keep:
            continue
        if not session.alive or now - session.last_used > IDLE_TTL:
            _kill(key)
    while len(_pool) > MAX_SESSIONS:
        candidates = [item for item in _pool.values() if item.key != keep]
        if not candidates:
            break
        _kill(min(candidates, key=lambda item: item.last_used).key)


async def acquire(key: str, argv: list[str], env: dict[str, str]) -> Session:
    """取该键的常驻会话；没有（或已死）就新起一个。返回的 session 可能 ``is_new``。"""
    _sweep(keep=key)                            # 先清掉死的、闲的（但不碰自己要用的）
    session = _pool.get(key)
    if session is not None and session.alive:
        session.last_used = time.monotonic()
        return session
    _kill(key)
    session = Session(key, argv, env)
    await session.start()
    _pool[key] = session
    _sweep(keep=key)                            # 再按上限挤掉最久未用的
    return session


def drop(key: str) -> None:
    """把会话从池里摘掉（进程死了、协议断了、超时了都该摘）。"""
    _kill(key)


def stats() -> list[dict[str, Any]]:
    """池的现状（排障用：谁在常驻、跑了多少轮）。"""
    return [{"key": key, "pid": session.pid, "turns": session.turns,
             "alive": session.alive,
             "idle": round(time.monotonic() - session.last_used, 1)}
            for key, session in _pool.items()]


def shutdown() -> None:
    """进程退出时收掉全部子进程：否则它们会变成孤儿继续占内存。"""
    for key in list(_pool):
        _kill(key)


async def close_all() -> None:
    """收掉全部会话并等进程真的退出（测试与热重启用；退出钩子只能走同步版）。"""
    for key in list(_pool):
        session = _pool.pop(key)
        session.kill_now()
        proc = session.proc
        if proc is not None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=2)
            except (asyncio.TimeoutError, OSError, RuntimeError):
                pass


atexit.register(shutdown)
