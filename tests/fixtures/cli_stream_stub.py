# -*- coding: utf-8 -*-
"""假 CLI：给 `cli_session` / `cli_agent` 常驻进程的用例用，不需要装 node。

两种形态都支持，按 argv 自动选：

* **stream-json 模式**（argv 里有 ``--input-format``）：每行 stdin 算一轮，回
  ``system init`` → ``assistant`` → ``result`` 三条事件，正文里带上自己的 pid
  与轮次，用例据此判断「是不是同一个进程」。
* **print 模式**（只有 ``-p``）：把最后一条参数当 prompt，打一行结果就退出。

针刺指令（写进消息里即可）：
``!crash`` 立刻退出（模拟进程死掉）、``!sleep N`` 睡 N 秒再回、
``!error`` 回 ``is_error`` 事件、``!empty``（print 模式）什么都不输出、
``!perm`` 先发一条 ``control_request``（can_use_tool）再回正文——调用方必须
回拒绝 ``control_response``（读 stdin 的下一行）并继续拿正文，否则就是现场那种
「等授权等满 300 秒」。
"""
import json
import os
import sys
import time

STREAM = "--input-format" in sys.argv
# 只有真的带了 --include-partial-messages 才吐增量：用例里用它验证「边生成边出字」
# 与「没有增量时用 result 兜底」两条路。
PARTIAL = "--include-partial-messages" in sys.argv
# !perm 分支给正文里用的标记（先初始化，避免 NameError）
got_denied = ""


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def answer(text, turn):
    return "pid=%d turn=%d echo=%s" % (os.getpid(), turn, text.replace("\n", " ")[:60])


if not STREAM:
    prompt = sys.argv[-1] if len(sys.argv) > 1 else ""
    if "!empty" in prompt:
        sys.exit(0)
    sys.stdout.write(answer(prompt, 1) + "\n")
    sys.stdout.flush()
    sys.exit(0)

turn = 0
for raw in iter(sys.stdin.buffer.readline, b""):
    text = raw.decode("utf-8", "ignore").strip()
    if not text:
        continue
    try:
        event = json.loads(text)
    except ValueError:
        continue
    content = str((event.get("message") or {}).get("content") or "")
    turn += 1
    if "!crash" in content:
        sys.exit(3)
    if "!sleep" in content:
        time.sleep(float(content.split("!sleep", 1)[1].split()[0] or 3))
    emit({"type": "system", "subtype": "init", "session_id": "stub"})
    emit({"type": "assistant", "session_id": "stub"})
    if "!perm" in content:
        # 模拟 CLI 发起原生工具授权请求：等调用方回 control_response（拒绝）后继续。
        emit({"type": "control_request", "request_id": "perm_stub_1",
              "request": {"subtype": "can_use_tool", "tool_name": "Bash",
                          "input": {"command": "echo hi"}, "tool_use_id": "tu_1"}})
        reply = sys.stdin.buffer.readline().decode("utf-8", "ignore").strip()
        try:
            control = json.loads(reply)
        except ValueError:
            control = {}
        resp = control.get("response") or {}
        # 调用方没回拒绝（或回成 allow）就挂死——和真实 CLI 的行为一致：
        # 只有 denied 才会让工具循环往下走。
        if resp.get("subtype") != "denied":
            emit({"type": "result", "subtype": "error", "is_error": True,
                  "result": "授权回包不对：%s" % json.dumps(resp, ensure_ascii=False)[:120]})
            continue
        got_denied = "denied"
    if "!error" in content:
        emit({"type": "result", "subtype": "error", "is_error": True, "result": "模型不可用"})
        continue
    body = answer(content, turn)
    if content.count("!perm"):
        body += " denied=%s" % got_denied
    if PARTIAL and "!nodelta" not in content:
        for cut in (body[:12], body[12:26], body[26:]):
            if cut:
                emit({"type": "stream_event", "event": {"type": "content_block_delta",
                                                        "delta": {"type": "text_delta", "text": cut}}})
        # 思考块夹在正文中间：调用方必须把它当没看见，不能拼进答复
        emit({"type": "stream_event", "event": {"type": "content_block_delta",
                                                "delta": {"type": "thinking_delta",
                                                          "thinking": "内部草稿"}}})
    emit({"type": "result", "subtype": "success", "is_error": False, "result": body})
