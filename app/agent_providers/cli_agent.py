# -*- coding: utf-8 -*-
"""本机 CLI 型助手：把命令行 agent 当「大脑」，工具仍然留在这台画布。

和 ``codex_cli`` 的根本区别
--------------------------
``codex_cli`` 走「CLI 自己带工具」那条；本模块**不给它任何工具**。

原因是画布的工具必须发生在浏览器内存里：读节点、建连线、触发生成改的是用户眼前
那一屏（见 ``routes_agent._event_stream`` 与 ``agent_protocol`` 的注释），子进程拿不到
那份 state，改了也不会显示。所以这里禁掉 CLI 的内置工具，要求它按现有
``agent-tool`` 围栏协议输出 —— 工具循环、审批卡、step 事件全部沿用原链路，前端零改动。

于是也不需要 ``--dangerously-skip-permissions``，更不需要 ``--allowedTools`` 放行：
headless 下没有预授权的工具一律被权限检查拦住，安全面一点没放宽（R6）。

输出格式说明
------------
用 ``--output-format text``，不用 ``json``。2026-12-08 实测（未登录态）：

* ``text``：认证错误写进 **stderr**，stdout 为空，**exit code 仍是 0**；
* ``json``：会返回一条 ``{"subtype":"success","is_error":false,"result":"",
  "duration_ms":28,"input_tokens":0}`` 的**空结果**——看起来像成功，其实一个字都没生成。

两种都不能靠「有输出 / 退出码为 0」判成功。读输出与判失败都在 ``cli_output``
（纯函数，可单独断言），这里只管「把进程拉起来」。

拉起方式说明（2026-12-09 修正）
------------------------------
原先直连 ``cmd.exe /c <shim>``，注释写着「参数不经 shell 重新解析」——**那是错的**。
npm 的 ``.cmd`` 是批处理，cmd 会在换行处断行：多行的 ``--append-system-prompt``
被截成第一行，后面的用户 prompt 整条丢失，表现为双流皆空、退出码 0。
现在优先从壳里取 node 脚本直接跑（``_node_entry``），绕开 cmd 的断行与引号规则。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import time
from typing import Any, AsyncIterator

from .. import agent_store, diag, sysenv
from . import cli_protocols, cli_registry, cli_session
from .cli_output import (DEFAULT_CLI, INSTALL_HINT, _clean, _decode,  # noqa: F401 - 对外沿用
                         failure_message, parse_output)
from .cli_prompt import (NO_TOOLS, prompt_text as _prompt,  # noqa: F401 - 对外沿用
                         system_prompt as _system, warm_text)
from .openai_http import ProviderError

CLI_TIMEOUT = 300.0

# 可执行文件与额外搜索目录都可以从环境变量给（.env 里配，别改代码）：
# 换一个同协议的命令行 agent、或它装在非标准位置时，改配置就够了。
ENV_EXEC = "TINGYIN_CLI_AGENT"
ENV_DIRS = "TINGYIN_CLI_AGENT_DIRS"

# 宿主自己那套会话变量（`CODEBUDDY_*`）不该带进用户自己的 CLI：它们是「嵌套在宿主
# 会话里」的语义。2026-12-09 实测 `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` 会让 CLI **不读
# 盘上的登录态**，一律回 Authentication required —— 用户刚登录成功，界面却说没登录。
HOST_ENV_PREFIX = "CODEBUDDY_"
# 例外只有「换配置目录」这一个，那是用户明确的意图，剥掉会找不到自己的登录态。
ENV_KEEP = ("CODEBUDDY_CONFIG_DIR",)

# 内置工具一律禁用（真正的工具通道是 agent-tool 围栏）：见 cli_prompt。NO_TOOLS = 那一份
# 提示词拼装全部搬去 `cli_prompt`：它跟怎么拉起进程无关，却最常被改。


def _names(raw: str = "") -> list[str]:
    """要试的文件名。Windows 上 npm 装出来的是 .cmd shim，``which`` 会按 PATHEXT 挑对那个。"""
    return ([raw] if raw else []) + [DEFAULT_CLI + ".cmd", DEFAULT_CLI + ".exe", DEFAULT_CLI]


def _bin_dirs() -> list[str]:
    """不靠 PATH 也要找得到：``TINGYIN_CLI_AGENT_DIRS`` + npm 全局 bin 的常见落点。

    为什么需要：npm 全局装的命令只落在「装它的那个 node 的 bin 目录」里，而那个目录
    不一定在用户的 PATH 上（自带 node 的桌面宿主尤其如此）。用户的 PowerShell 里敲
    ``codebuddy`` 会报「无法识别」，但文件其实就在那儿 —— 只靠 ``which`` 就会出现
    「服务说找不到、用户说我没装」这种扯皮。
    """
    dirs = [str(p) for p in sysenv.split_paths(os.environ.get(ENV_DIRS))]
    home = os.path.expanduser("~")
    appdata = os.environ.get("APPDATA") or ""
    local = os.environ.get("LOCALAPPDATA") or ""
    common = [
        os.path.join(appdata, "npm") if appdata else "",
        os.path.join(local, "Programs", "nodejs") if local else "",
        os.path.join(home, "AppData", "Roaming", "npm"),
        os.path.join(home, ".npm-global", "bin"),
        os.path.join(home, ".local", "bin"),
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ]
    for item in common:
        if item and item not in dirs:
            dirs.append(item)
    return dirs


def exe_path(agent: dict[str, Any] | None = None) -> str:
    """找本机 CLI。``agent.cli_id`` / ``agent.exec`` / ``TINGYIN_CLI_AGENT`` 可覆盖。

    顺序：显式 ``cli_id``（走注册表按对应协议/目录找，含 WorkBuddy 内置与损坏壳检查）
    → 显式路径 → PATH（``which``）→ 已知目录。
    """
    row = agent or {}
    cid = str(row.get("cli_id") or "").strip().lower()
    raw = str(row.get("exec") or "").strip()
    if cid and cid != DEFAULT_CLI:
        info = cli_registry.resolve_exe(cid, raw)
        if info["found"]:
            return str(info["path"])
        prof = cli_registry.get_profile(cid) or {}
        if info["reason"]:
            raise ProviderError(info["reason"])
        hint = str(prof.get("install") or "")
        label = str(prof.get("label") or cid)
        raise ProviderError(
            f"没有找到 {label}。"
            + (f"先在设置里点「打开终端安装」（{hint}），完成登录后再点「测试」。" if hint
               else "请先填写可用的本机命令或可执行文件路径。"))
    raw = raw or str(os.environ.get(ENV_EXEC) or "").strip()
    if raw:
        # 配的是完整路径就直接用：用户已经点名了，不要再被同名命令抢走。
        if os.path.isabs(raw) or os.sep in raw or "/" in raw:
            if os.path.isfile(raw):
                return os.path.normpath(raw)
            raise ProviderError("配置里的命令行 agent 路径不存在：%s" % raw)
    for name in _names(raw):
        hit = shutil.which(name)
        if hit:
            # normpath 是必须的：which 可能回正斜杠，而 cmd.exe 把 / 当开关，
            # 混合分隔符会变成「系统找不到指定的文件」（2026-12-09 实测）。
            return os.path.normpath(hit)
    for folder in _bin_dirs():
        for name in _names(raw):
            cand = os.path.join(folder, name)
            if os.path.isfile(cand):
                return os.path.normpath(cand)
    raise ProviderError(
        "没有找到本机命令行 agent（%s）。先安装它（%s），再在终端跑一次并完成 /login，"
        "然后回到这里点「测试」。" % (raw or DEFAULT_CLI, INSTALL_HINT))


def detect() -> dict[str, Any]:
    """「装没装、在哪」——只查文件，不启进程、不看登录态（登录要用户本人做）。"""
    try:
        return {"found": True, "path": exe_path({}), "hint": ""}
    except ProviderError:
        return {"found": False, "path": "", "hint": INSTALL_HINT}


def guide() -> dict[str, Any]:
    """「新建助手 → 本机 CLI」那块要写给用户的指引（2026-12-10 加）。

    为什么放后端而不是写死在页面里：命令名、安装命令、可执行文件在哪，这三件都
    只在这台机器 / 这个包里成立。前端复制一份，等 CLI 改名或改安装方式就变成
    「照着界面做，做不通」。步骤文案里不出现型号名——有哪些型号是 CLI 与账号的事
    （见 ``cli_models``），写进去就是第二份真源。

    ``exe`` / ``found`` 与 ``detect()`` 同源：界面要把「装没装、在哪」和指引放在
    一起，分两次问会有一瞬间两边不一致。
    """
    info = detect()
    return {
        "found": bool(info.get("found")),
        "exe": str(info.get("path") or ""),
        "install": INSTALL_HINT,
        "login": DEFAULT_CLI,
        # 三步按「先说为什么，再说下一步」写：界面上是编号列表，不靠顺序暗示
        "steps": [
            {"key": "login",
             "text": "先在终端跑一次 %s，按提示完成 /login。桌面端登录不算——CLI 的登录态"
                     "与它不通用，这一步只能你本人做。" % DEFAULT_CLI},
            {"key": "model",
             "text": "「模型」留空就用 CLI 自己的默认档（多数情况够用）；要钉就填清单里真有的"
                     "名字，别自己编——不认的名字会直接报错。"},
            {"key": "test",
             "text": "点「测试连接」验一次：没过会直接说原因，多半是没登录、这个型号账号没开通，"
                     "或者这个型号的额度用完了。"},
        ],
    }


def _node_entry(exe: str) -> list[str] | None:
    """npm 的 ``.cmd`` 只是一层壳：把它指向的 node 脚本取出来直接跑。

    为什么必须绕开：``cmd.exe`` 在**换行**处断行。``--append-system-prompt`` 的值
    是多行的（角色 + 画布上下文 + 工具规则），经 cmd 会把第一行之后整段截掉，
    连后面的用户 prompt 一起丢掉 —— 2026-12-09 实测表现为 stdout / stderr 双空、
    退出码 0，看起来像「没反应」。

    壳里那行形如 ``"%_prog%"  "%dp0%\\node_modules\\...\\bin\\codebuddy" %*``，
    所以把含 ``node_modules`` 的那个路径还原出来即可。找不到就返回 None，
    交给调用方退回 cmd（那条会把换行折成单行）。
    """
    try:
        with open(exe, "r", encoding="utf-8", errors="ignore") as fp:
            raw = fp.read()
    except OSError:
        return None
    base = os.path.dirname(exe)
    for quoted in reversed(re.findall(r'"([^"]+)"', raw)):
        if "node_modules" not in quoted.lower():
            continue
        # 壳里写的是 %dp0%\node_modules\...（有的版本是 %dp0%node_modules\...），
        # 所以先去掉 %dp0% 及其后的分隔符，再按壳所在目录拼绝对路径。
        rel = re.sub(r"%dp0%[\\/]*", "", quoted, flags=re.I)
        target = os.path.normpath(os.path.join(base, rel))
        if not os.path.isfile(target):
            continue
        if target.lower().endswith(".exe"):
            return [target]                       # 原生可执行文件，不用 node
        node = os.path.join(base, "node.exe")
        if not os.path.isfile(node):
            node = shutil.which("node") or ""
        if node:
            return [node, target]
    return None


def _fold(text: str) -> str:
    """退回 cmd 时把换行折成单行：cmd 只认单行，折掉总比整条命令被截断好。"""
    return re.sub(r"\s*\n\s*", " ", str(text or ""))


def _wrap(exe: str, args: list[str]) -> list[str]:
    """Windows 上 .cmd / .bat 不能直接 exec（WinError 193）。

    优先取壳里的 node 脚本直接跑（见 ``_node_entry``，多行参数才不会被 cmd 截断）；
    只有壳看不出入口时才退回 ``cmd /c``，并把多行参数折成单行。
    """
    if os.name != "nt" or not exe.lower().endswith((".cmd", ".bat")):
        return [exe, *args]
    direct = _node_entry(exe)
    if direct:
        return [*direct, *args]
    return ["cmd.exe", "/c", exe, *[_fold(a) for a in args]]


def command(agent: dict[str, Any], message: str,
            history: list[dict[str, Any]] | None = None,
            model: str = "", context: str = "") -> list[str]:
    """拼一条完整命令行。纯函数，便于单测（不启动进程）。

    ``--strict-mcp-config`` 且不给 ``--mcp-config``：不加载用户全局登记的 MCP 服务。
    画布的工具走 agent-tool 围栏，CLI 自己的工具通道一律不参与，挂上全局 MCP
    只会让同一句话在别人机器上表现不同（也拖慢启动）。

    ``--tools ""``：工具**定义**也从源头摘掉（2026-12-12）。原先只 ``--disallowedTools``
    禁执行，但工具 schema 仍在函数清单里下发——模型照样能发起 ``Bash`` 这类
    原生函数调用，然后被权限检查挂住等一个永远不会来的授权回包（桥接层不认
    ``control_request``），整轮卡到超时。定义都不给，模型就没有第二条路可走。
    """
    args = ["-p", "--output-format", "text",
            "--tools", "",
            "--disallowedTools", NO_TOOLS,
            "--strict-mcp-config",
            "--append-system-prompt", _system(agent, context)]
    wanted = str(model or "").strip()
    if wanted:
        args += ["--model", wanted]
    args.append(_prompt(message, history))
    return _wrap(exe_path(agent), args)


ENV_WARM = "TINGYIN_CLI_AGENT_WARM"
_WARM_OFF = ("0", "false", "no", "off")


def warm_enabled() -> bool:
    """常驻会话默认开；`TINGYIN_CLI_AGENT_WARM=0` 回落到每轮一个进程的老路径。"""
    return str(os.environ.get(ENV_WARM, "1")).strip().lower() not in _WARM_OFF


def warm_command(agent: dict[str, Any], model: str = "") -> list[str]:
    """常驻进程的命令行：系统提示与模型一次定死，之后靠 stdin 连续喂多轮。

    与 `command()` 差三处：`--input-format stream-json`（从 stdin 读）、
    `--output-format stream-json`（按事件回）、没有末尾那条一次性 prompt。
    系统提示这里**不带画布上下文**：上下文每轮都变，定死在进程里会过期，
    所以它改走每轮的用户消息（见 `_warm_text`）。

    ``--tools ""`` 与 `command()` 同理（2026-12-12）：不给工具定义，模型的唯一
    出口是 agent-tool 围栏。
    """
    args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--include-partial-messages",
            "--verbose", "--tools", "", "--disallowedTools", NO_TOOLS,
            "--strict-mcp-config",
            "--append-system-prompt", _system(agent, "")]
    wanted = str(model or "").strip()
    if wanted:
        args += ["--model", wanted]
    return _wrap(exe_path(agent), args)


def warm_key(agent: dict[str, Any], model: str = "", session: str = "") -> str:
    """进程复用键：助手 / 画布 / 模型 / 系统提示 / 可执行文件任一变化都得换进程。"""
    fingerprint = hashlib.sha1(_system(agent, "").encode("utf-8")).hexdigest()[:10]
    return "|".join([str(agent.get("id") or agent.get("type") or ""),
                     str(session or ""), str(model or ""), fingerprint,
                     str(exe_path(agent) or "")])


def answer_of(event: Any) -> str:
    """从 `type=result` 事件取正文；报错事件（is_error）回空，交给 failure_message。"""
    if not isinstance(event, dict) or event.get("is_error"):
        return ""
    return str(event.get("result") or "").strip()


async def _emit(answer: str) -> AsyncIterator[str]:
    """一次性结果切成小块，复用现有打字机渲染（与老路径同一口径）。"""
    step = max(24, len(answer) // 40)
    for start in range(0, len(answer), step):
        yield answer[start:start + step]
        await asyncio.sleep(0)


def _tail(answer: str, emitted: str) -> str:
    """增量已经吐过多少，就把结果里还没吐的那一截补出来。

    不能简单判 `startswith`：增量流与最终 result 的空白处理不一定一致（result 会
    去首尾空白），判错就会把整段再吐一遍，用户看到的是重复的答复。所以按公共前缀
    实际比较，只补真正没出现过的部分。
    """
    n = min(len(answer), len(emitted))
    i = 0
    while i < n and answer[i] == emitted[i]:
        i += 1
    return answer[i:]


async def _stream_warm(agent: dict[str, Any], message: str,
                       history: list[dict[str, Any]] | None,
                       model: str, context: str, session: str) -> AsyncIterator[str]:
    """走常驻进程。进程中途死掉重试一次（重建时自动补历史），其余错误直接上抛。"""
    key = warm_key(agent, model, session)
    argv = warm_command(agent, model)
    env = _child_env()
    for attempt in (1, 2):
        try:
            box = await cli_session.acquire(key, argv, env)
        except cli_session.SessionGone as exc:
            raise ProviderError(str(exc)) from None
        first = not box.history_sent           # 预热过也一样：历史还没发过
        emitted = ""
        event: dict[str, Any] | None = None
        try:
            async for item in box.turn_stream(
                    warm_text(message, history, context, first), CLI_TIMEOUT):
                if item.get("type") == "delta":
                    piece = str(item.get("text") or "")
                    if piece:
                        emitted += piece
                        yield piece
                elif item.get("type") == "result":
                    event = item.get("event") or {}
        except cli_session.SessionTimeout:
            cli_session.drop(key)          # 卡住的进程不能留着占位
            raise ProviderError("命令行 agent 执行超时（%d 秒）" % int(CLI_TIMEOUT)) from None
        except cli_session.SessionGone:
            cli_session.drop(key)
            if attempt == 2:
                raise ProviderError("命令行 agent 反复退出，这一轮没能完成（重试过一次）。") from None
            if emitted:
                # 已经吐出去的字收不回来：重试会让前端看到两段拼在一起。
                # 宁可这一轮报错（用户重发），也不要把半句 + 重答缝成一句话。
                raise ProviderError("命令行 agent 中途退出，这一轮的回答不完整，请重发。") from None
            continue                        # 第二遍：新进程 + 带历史的首轮
        box.history_sent = True
        answer = answer_of(event)
        if not answer:
            # 未登录或报错的常驻进程必须摘掉：否则用户在终端完成 /login 后，
            # 下一次「测试连接」还会复用这个带着旧未登录态的子进程继续报 401。
            stderr_snap = box.stderr_text()
            cli_session.drop(key)
            prof = cli_registry.profile_of(agent)
            cli_name = str(prof.get("id") or DEFAULT_CLI)
            login_cmd = str(prof.get("login") or cli_name)
            ev_obj = event if isinstance(event, dict) else {}
            errs = ev_obj.get("errors")
            audit = str(ev_obj.get("result") or "") or (
                "；".join(str(x) for x in errs if str(x).strip()) if isinstance(errs, list) else ""
            )
            diag.note("agents.cli_warm_output", detail=json.dumps(
                {"cli": cli_name, "summary": _clean(audit)[:300],
                 "stderr": stderr_snap[:400]}, ensure_ascii=False))
            # result / errors 字段是这条通道自己的报错说明（stderr 里通常什么都没有）
            raise ProviderError(failure_message("", stderr_snap, audit,
                                                cli_name=cli_name, login_cmd=login_cmd))
        async for chunk in _emit(_tail(answer, emitted)):
            yield chunk
        return


def _child_env() -> dict[str, str]:
    """拉起 CLI 时给它的环境：剥掉宿主注进来的会话变量，再关自动更新。

    自动更新必须关：它会在运行中改写 shim，把正在跑的这个入口换掉。
    """
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(HOST_ENV_PREFIX) or k.upper() in ENV_KEEP}
    env["DISABLE_AUTOUPDATER"] = "1"
    return env


async def stream(agent: dict[str, Any], message: str,
                 history: list[dict[str, Any]] | None = None,
                 model: str = "", context: str = "",
                 session: str = "") -> AsyncIterator[str]:
    """一轮对话：按 CLI 协议分派到 Codex / Gemini / OpenCode / 自定义 / Claude-CodeBuddy。

    ``session`` 是会话标识（调用方给画布 id）：**不同画布不能共用进程**，
    否则一个画布的历史会漏进另一个画布的回答里。
    """
    prof = cli_registry.profile_of(agent)
    proto = str(prof.get("protocol") or "claude_stream")
    if proto == "codex_exec":
        async for chunk in cli_protocols.stream_codex(
                exe_path(agent), agent, message, history, model, context, _wrap, _child_env):
            yield chunk
        return
    if proto == "gemini_headless":
        async for chunk in cli_protocols.stream_gemini(
                exe_path(agent), agent, message, history, model, context, _wrap, _child_env,
                cli_name=str(prof.get("id") or "gemini")):
            yield chunk
        return
    if proto == "opencode_run":
        async for chunk in cli_protocols.stream_opencode(
                exe_path(agent), agent, message, history, model, context, _wrap, _child_env):
            yield chunk
        return
    if proto == "custom_stdin":
        async for chunk in cli_protocols.stream_custom(
                exe_path(agent), agent, message, history, model, context, _wrap, _child_env):
            yield chunk
        return
    if warm_enabled() and prof.get("supports_warm", True):
        async for chunk in _stream_warm(agent, message, history, model, context, session):
            yield chunk
        return
    use_stdin = bool(prof.get("stdin_prompt"))
    if use_stdin:
        args = ["-p", "--output-format", "text", "--tools", "",
                "--disallowedTools", NO_TOOLS, "--strict-mcp-config",
                "--append-system-prompt", _system(agent, context)]
        wanted = str(model or "").strip()
        if wanted:
            args += ["--model", wanted]
        argv = _wrap(exe_path(agent), args)
        raw_in: bytes | None = _prompt(message, history).encode("utf-8")
    else:
        argv = command(agent, message, history, model, context)
        raw_in = None
    try:
        process = await asyncio.create_subprocess_exec(
            *argv,
            stdin=(asyncio.subprocess.PIPE if raw_in is not None else asyncio.subprocess.DEVNULL),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=_child_env())
    except OSError as exc:
        raise ProviderError(f"无法启动命令行 agent：{exc}") from None

    try:
        out, err = await asyncio.wait_for(process.communicate(raw_in), timeout=CLI_TIMEOUT)
    except asyncio.TimeoutError:
        process.kill()
        await process.wait()
        raise ProviderError("命令行 agent 执行超时（%d 秒）" % int(CLI_TIMEOUT)) from None

    cli_name = str(prof.get("id") or DEFAULT_CLI)
    login_cmd = str(prof.get("login") or cli_name)
    out_text = _decode(out)
    err_text = _clean(_decode(err))
    text = parse_output(out_text, cli_name=cli_name, login_cmd=login_cmd)
    if not text.strip():
        diag.note("agents.cli_output", detail=json.dumps({
            "cli": cli_name, "prompt_tail": argv[-1][:120], "stderr": err_text[:400],
            "stdout": _clean(out_text)[:400]}, ensure_ascii=False))
        raise ProviderError(failure_message(out_text, err_text,
                                            cli_name=cli_name, login_cmd=login_cmd))
    # 一次性结果切成小块，复用现有打字机渲染
    async for chunk in _emit(text):
        yield chunk


async def probe(agent: dict[str, Any], model: str = "") -> dict[str, Any]:
    started = time.time()
    try:
        chunks = [chunk async for chunk in stream(agent, "请只回复两个字：正常", [], model, "")]
        return {"ok": True, "latency_": int((time.time() - started) * 1000),
                "model": str(model or "CLI 默认"), "preview": "".join(chunks)[:40]}
    except ProviderError as exc:
        return {"ok": False, "reason": str(exc), "latency_": int((time.time() - started) * 1000)}


# 供单测直接引用，避免为了测一个路径去 mock 整个进程
__all__ = ["answer_of", "command", "detect", "failure_message", "guide", "parse_output", "probe",
           "stream", "warm_command", "warm_enabled", "warm_key", "warm_text",
           "exe_path", "_bin_dirs", "_wrap"]
