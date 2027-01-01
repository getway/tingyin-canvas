# -*- coding: utf-8 -*-
"""本机 CLI 的「怎么读它的输出、怎么跟用户说它失败了」这一层。

单独成模块只为一件事：``cli_agent`` 里「怎么拉起进程」和「怎么解释结果」是两套
知识，混在一个文件里既超长、也让改文案时必须读懂进程细节。这里的函数都是纯函数
（给定 stdout / stderr 回一段人话），可以单独断言。

**为什么要专门认认证失败**：实测（2026-12-08）headless 未登录时 CLI 把
``Authentication required`` 写进 **stdout 或 stderr**，退出码仍是 0。只看「有输出 /
退出码 0」就会把这句英文当成助手正文显示给用户 —— 看起来像「模型只会说这一句」。
"""
from __future__ import annotations

import json
import re
from typing import Any

from .openai_http import ProviderError

DEFAULT_CLI = "codebuddy"
INSTALL_HINT = "npm install -g @tencent-ai/codebuddy-code"

_AUTH_RX = re.compile(
    r"authentication required|failed to authenticate|please use /login|not logged in|"
    r"unauthorized|login required|run `codex login`|gemini_api_key|api error:\s*401",
    re.IGNORECASE,
)
# 额度用完（2026-12-10 实测本机 `--model auto`：stderr 只有一句
# 「429 额度已用尽，请访问以下链接，购买加量包…」，stdout 空、退出码 0）。
# 这条与「型号没开通」要分开说：一个是去开通/换型号，一个是这个型号的钱用完了，
# 而两者共用的下一步都是「把型号留空走 CLI 默认档，别替用户挑清单里第一个」。
_QUOTA_RX = re.compile(
    r"额度已用尽|额度不足|加量包|quota|rate.?limit|usage limit|hit your.*limit|\b429\b",
    re.I,
)
# 模型维度有两种拒绝：账号没开通（"is not allowed for user type"）、或者没有该模型的服务信息
# （"service info not found"，此时 CLI 会把可用清单一起打出来）。
_MODEL_RX = re.compile(r"model \[([^\]]+)\]\s+(?:is not allowed|service info not found)", re.I)
_SUPPORTED_RX = re.compile(r"Currently supported models[^\n]*\n((?:\s*-\s*\S+[^\n]*\n?)+)", re.I)
_ANSI_RX = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _clean(text: str) -> str:
    return _ANSI_RX.sub("", str(text or "")).strip()


def _decode(raw: bytes) -> str:
    """CLI 自己写的是 UTF-8，但 cmd / 系统报错是 GBK（中文 Windows）。

    只按 UTF-8 解会让「系统找不到指定的文件」变成一串乱码，排障时看不出原因。
    """
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "ignore")


def _pick_text(obj: Any) -> str:
    """从 json 输出里取正文。字段名按容错顺序猜，认不出就回空串。"""
    if isinstance(obj, str):
        return obj.strip()
    if isinstance(obj, list):
        for item in reversed(obj):          # 「消息数组」时最后一条是最终答复
            got = _pick_text(item)
            if got:
                return got
        return ""
    if not isinstance(obj, dict):
        return ""
    for key in ("response", "result", "text", "content", "message"):
        value = obj.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, (dict, list)):
            got = _pick_text(value)
            if got:
                return got
    return ""


def _login_tip(cli_name: str = DEFAULT_CLI, login_cmd: str = "") -> str:
    cmd = str(login_cmd or cli_name or DEFAULT_CLI).strip()
    if cmd == DEFAULT_CLI:
        return ("命令行 agent 还没登录：点上方「联动终端扫码登录」并在终端输入 /login（扫码或账号），"
                "完成后页面会自动检测打通。")
    return ("命令行 agent（%s）还没登录或认证已失效：点「联动终端扫码登录」运行 `%s` 完成登录，"
            "完成后页面会自动检测打通。" % (cli_name, cmd))


def parse_output(raw: str, *, cli_name: str = DEFAULT_CLI, login_cmd: str = "") -> str:
    """把 CLI 的 stdout 变成本轮正文；认不出就回空串（交给 ``failure_message`` 判失败）。"""
    text = _clean(raw)
    if not text:
        return ""
    if _AUTH_RX.search(text):
        raise ProviderError(_login_tip(cli_name, login_cmd))
    if text.startswith(("{", "[")):
        # json 形态（换过输出格式、或 agent.exec 指向别的 CLI 时可能出现）：
        # 认得出正文就取，认不出就回空——**绝不能把一整段 json 当答复贴给用户**。
        for line in text.splitlines():
            line = line.strip()
            if not line.startswith(("{", "[")):
                continue
            try:
                got = _pick_text(json.loads(line))
            except ValueError:
                continue
            if got:
                return got
        return ""
    return text


def _model_hint(audit: str) -> str:
    """模型被拒时给的下一步（CLI 会把账号可用清单一起打出来，别让人去猜）。"""
    hit = _MODEL_RX.search(audit)
    if not hit:
        return ""
    name = hit.group(1)
    listed = _SUPPORTED_RX.search(audit)
    names = re.findall(r"-\s*([\w.\-]+)", listed.group(1)) if listed else []
    if names:
        return ("命令行 agent 的模型不能用（%s）：账号没开通它。把助手的「模型」改成这些之一再测："
                "%s" % (name, "、".join(names[:8])))
    return ("命令行 agent 的模型不能用（%s）：账号没开通它，换一个账号已开通的模型名。" % name)


def _quota_hint(audit: str) -> str:
    """额度用完时的下一步；不是这条原因就回空串。

    为什么单独一条：429 的原文是「购买加量包」，照着读会以为要充钱，而多数是
    **那个型号**没额度——留空走客户端默认档就好了。界面「最近测试失败」之所以
    常见，就是以前拿 ``--help`` 里第一个名字（``auto``）当测试型号。
    """
    if not _QUOTA_RX.search(audit):
        return ""
    return ("这个型号的额度已经用完（CLI 回 429）：把助手的「模型」留空，走 CLI 自己的默认档，"
            "或者换一个账号还有额度的型号再测。原文：" + audit[:120])


def failure_message(stdout: str, stderr: str, note: str = "",
                    *, cli_name: str = DEFAULT_CLI, login_cmd: str = "") -> str:
    """没拿到正文时该给用户看什么。

    实测（2026-12-08）：未登录时认证错误写在 **stderr**，stdout 空，退出码仍是 0。
    所以「exit code 为 0」不能当成功，「有 stderr」也不能当失败原因——先认认证。

    ``note`` 是**这条通道自己给的失败说明**：常驻进程走 stream-json 时，模型的拒绝
    与报错都写在 ``result`` 字段里（不是 stderr），把它当第二来源，否则用户只看到
    「没有返回回复」而被真正的原因蒙住。
    """
    if _AUTH_RX.search(stderr) or _AUTH_RX.search(stdout) or _AUTH_RX.search(note):
        return _login_tip(cli_name, login_cmd)
    audit = _clean(stderr) or _clean(note)
    if audit:
        # 登录没问题、只是模型没开通时，直接说清该填什么，比贴一段英文 400 有用。
        hint = _quota_hint(audit) or _model_hint(audit)
        if hint:
            return hint
        return "命令行 agent 报错：" + audit[:240]
    # 双流都空、退出码 0：2026-12-08 的成因之一是 cmd 断行（已由 _node_entry 修掉），
    # 剩下的常见原因是未登录。文案要把下一步直接说出来，否则用户只看到「没反应」。
    cmd = str(login_cmd or cli_name or DEFAULT_CLI).strip()
    return ("命令行 agent 没有返回回复（也没有报错）。最常见的原因是它还没登录："
            "在终端跑一次 %s 完成登录，再回来点「测试」。" % cmd)


__all__ = ["DEFAULT_CLI", "INSTALL_HINT", "_clean", "_decode", "failure_message",
           "parse_output"]
