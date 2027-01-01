# -*- coding: utf-8 -*-
"""跨平台进程与外部命令工具：找端口占用、结束进程、后台拉起、回环自检。

不引入 psutil / pywin32，只用标准库：
  - 监听端口：Windows ``netstat -ano``；POSIX ``lsof`` → ``ss``
  - 结束进程：Windows ``taskkill /F``；POSIX ``SIGTERM`` → ``SIGKILL``
  - 后台启动：Windows ``DETACHED_PROCESS(+breakaway)``；POSIX ``start_new_session``
"""
from __future__ import annotations

import os
import shutil
import signal
import socket
import subprocess
import time
from pathlib import Path

from . import diag
from .sysenv import IS_WINDOWS


# ---------------------------------------------------------------------------
# 外部命令
# ---------------------------------------------------------------------------
def curl_command() -> list[str]:
    """跨平台 curl 前缀。Windows 自带 curl.exe，Unix 自带 curl。

    历史问题是写死 ``curl.exe``，在 Linux/macOS 上直接 FileNotFoundError。
    """
    explicit = os.getenv("SIMPLE_CURL", "").strip()
    exe = explicit or shutil.which("curl") or shutil.which("curl.exe")
    if not exe:
        raise RuntimeError("未找到 curl。装 curl，或用 SIMPLE_CURL 指定可执行文件路径。")
    return [exe, "--noproxy", "*"]


def ffmpeg_available() -> bool:
    return bool(ffmpeg_exe())


# ---------------------------------------------------------------------------
# ffmpeg / ffprobe 定位（单一入口）：PATH 之外还找集成包与自动安装目录
# ---------------------------------------------------------------------------
def _tool_filename(name: str) -> str:
    return name + ".exe" if IS_WINDOWS else name


def _ffmpeg_candidate_roots() -> list[Path]:
    """按优先级列出私有二进制可能所在的目录（同目录同时放 ffmpeg 与 ffprobe）。"""
    roots: list[Path] = []
    proj = Path(__file__).resolve().parent.parent
    # 1) 项目内集成目录：手工/发行包把 ffmpeg 放进 tools/ffmpeg 即可用，不依赖系统 PATH
    roots += [proj / "tools" / "ffmpeg" / "bin", proj / "tools" / "ffmpeg", proj / "bin"]
    # 2) 数据根：自动安装落点（R1：运行期二进制不进版本库）
    roots += [proj / "data" / "tools" / "ffmpeg" / "bin"]
    try:
        from . import config  # 延迟导入：procutil 是更底层模块，不能在导入期反向依赖 config
        home = getattr(config, "HOME_ROOT", None)
        data = getattr(config, "DATA_DIR", None)
        for base in (home, data):
            if base:
                roots += [Path(base) / "tools" / "ffmpeg" / "bin",
                          Path(base) / "tools" / "ffmpeg"]
    except Exception:  # noqa: BLE001 - 配置模块不可用时只走项目目录
        pass
    # 3) Windows 常见安装位置（PATH 丢了也能找到）
    if IS_WINDOWS:
        local = os.environ.get("LOCALAPPDATA") or ""
        if local:
            roots += [Path(local) / "Microsoft" / "WinGet" / "Links"]
            pkg = Path(local) / "Microsoft" / "WinGet" / "Packages"
            for pattern in ("Gyan.FFmpeg*", "BtbN.FFmpeg*"):
                try:
                    for p in pkg.glob(pattern):
                        roots += sorted(p.glob("*/bin"))
                except OSError:
                    pass
        roots += [Path("C:/ffmpeg/bin"), Path("C:/Program Files/ffmpeg/bin"),
                  Path("C:/ProgramData/chocolatey/bin")]
    # 4) 其他常见包管理器
    home = Path.home()
    roots += [home / "scoop" / "shims", home / "scoop" / "apps" / "ffmpeg" / "current" / "bin",
              Path("/usr/local/bin"), Path("/opt/homebrew/bin"), Path("/usr/bin")]
    seen: set[str] = set()
    out: list[Path] = []
    for r in roots:
        key = str(r).lower()
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def _find_tool(name: str) -> str | None:
    """ffmpeg / ffprobe 路径：显式环境变量 → 集成/自动安装目录 → 常见安装位 → PATH。"""
    fname = _tool_filename(name)
    explicit = (os.environ.get("SIMPLE_" + name.upper()) or "").strip()
    if explicit:
        p = Path(explicit).expanduser()
        if p.is_dir():
            p = p / fname
        if p.is_file():
            return str(p)
    env_dir = (os.environ.get("SIMPLE_FFMPEG_DIR") or "").strip()
    if env_dir:
        p = Path(env_dir).expanduser() / fname
        if p.is_file():
            return str(p)
    for root in _ffmpeg_candidate_roots():
        try:
            p = root / fname
            if p.is_file():
                return str(p)
        except OSError:
            continue
    hit = shutil.which(name) or shutil.which(fname)
    if hit:
        return hit
    if name == "ffmpeg":
        # 可选兜底：装了 imageio-ffmpeg 的话它自带 ffmpeg 可执行文件（无 ffprobe）
        try:
            import imageio_ffmpeg  # type: ignore[import-not-found]
            exe = imageio_ffmpeg.get_ffmpeg_exe()
            if exe and Path(exe).is_file():
                return str(exe)
        except Exception:  # noqa: BLE001 - 可选依赖，没有就算了
            pass
    return None


def ffmpeg_exe() -> str | None:
    """定位 ffmpeg：环境变量/集成目录/自动安装目录/常见安装位/PATH。"""
    return _find_tool("ffmpeg")


def ffprobe_exe() -> str | None:
    """定位 ffprobe（同 ffmpeg 的目录优先级）。"""
    return _find_tool("ffprobe")


def run_hidden(cmd: list[str], timeout: float = 15.0, check: bool = False,
               cwd: Path | str | None = None, env: dict[str, str] | None = None,
               stdin: object = None) -> subprocess.CompletedProcess:
    """同步跑命令拿输出；Windows 下不弹控制台黑框（R13 统一收口）。

    pythonw.exe（无控制台的 GUI 进程）用 subprocess 起控制台程序时，Windows
    会给每个子进程**新建一个控制台窗口** —— 画布刷新批量抽帧/探测时，桌面上
    会一次刷出一排黑框。这里统一带 CREATE_NO_WINDOW，所有同步外部命令都走它，
    `creationflags` 也只出现在本文件（R13）。

    只用于「要拿输出、跑完即退」的同步命令；需要可见终端（一键登录）走
    `open_terminal`，需要脱离父进程常驻走 `spawn_detached`。
    """
    kwargs: dict = {"capture_output": True, "timeout": timeout, "check": check}
    if cwd is not None:
        kwargs["cwd"] = str(cwd)
    if env is not None:
        kwargs["env"] = env
    if stdin is not None:
        kwargs["stdin"] = stdin
    if IS_WINDOWS:
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(cmd, **kwargs)


def run_text(cmd: list[str], timeout: float = 15.0) -> str:
    """跑命令拿文本：Windows 输出可能是本地代码页（GBK），按 UTF-8 宽松解码。

    端口号、PID、路径都是 ASCII 或 UTF-8 子集，宽松解码足够，不会因一个
    非 ASCII 字符把整块结果丢掉。
    """
    try:
        out = run_hidden(cmd, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        diag.note("procutil.run_text", exc, cmd[0] if cmd else "")
        return ""
    return (out.stdout or b"").decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# 端口与进程
# ---------------------------------------------------------------------------
def listening_pids(port: int) -> list[int]:
    """找出监听指定端口的 PID；都拿不到时返回空列表。"""
    if IS_WINDOWS:
        return _pids_from_netstat(port)
    pids = _pids_from_lsof(port)
    return pids if pids else _pids_from_ss(port)


def _pids_from_netstat(port: int) -> list[int]:
    exe = shutil.which("netstat")
    if not exe:
        return []
    text = run_text([exe, "-ano", "-p", "TCP"])
    needle = f":{port}"
    pids: list[int] = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 5 or parts[0].upper() != "TCP":
            continue
        if not parts[1].endswith(needle) or parts[3].upper() != "LISTENING":
            continue
        if parts[4].isdigit():
            pids.append(int(parts[4]))
    return pids


def _pids_from_lsof(port: int) -> list[int]:
    exe = shutil.which("lsof")
    if not exe:
        return []
    text = run_text([exe, "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"], timeout=10)
    return [int(line) for line in text.split() if line.isdigit()]


def _pids_from_ss(port: int) -> list[int]:
    exe = shutil.which("ss")
    if not exe:
        return []
    text = run_text([exe, "-lptn", f"sport = :{port}"], timeout=10)
    pids: list[int] = []
    for chunk in text.split("pid=")[1:]:
        digits = "".join(ch for ch in chunk.split(",")[0] if ch.isdigit())
        if digits:
            pids.append(int(digits))
    return pids


def image_name(pid: int) -> str:
    """进程的映像名（``doubao-host.exe`` 这种，不带路径）；进程不在了返回空串。

    只认名字的理由：pid 会被系统复用，拿着台账里那串数字去 ``kill`` 之前必须先问
    「它还是原来那个程序吗」，否则杀的是别人。取不到名字（权限、工具缺失）就返回空，
    调用方会按「不是我们的进程」处理 —— 宁可留着僵尸窗口，也不能误杀。
    """
    if pid <= 0:
        return ""
    if IS_WINDOWS:
        exe = shutil.which("tasklist")
        if not exe:
            return ""
        out = run_text([exe, "/FI", "PID eq %d" % pid, "/FO", "CSV", "/NH"], timeout=8)
        for line in out.splitlines():
            text = line.strip()
            if not text.startswith('"'):     # 没找到时是一句本地化提示，不是 CSV
                continue
            return text.split('","')[0].strip('"')
        return ""
    try:
        return Path("/proc/%d/comm" % pid).read_text(encoding="utf-8").strip()
    except OSError:
        pass
    exe = shutil.which("ps")
    if not exe:
        return ""
    out = run_text([exe, "-p", str(pid), "-o", "comm="], timeout=8)
    return out.strip().rsplit("/", 1)[-1]


def kill_pid(pid: int, timeout: float = 20.0) -> bool:
    """结束进程（Windows ``taskkill /F``；POSIX SIGTERM 后再 SIGKILL）。"""
    if pid <= 0:
        return False
    if IS_WINDOWS:
        exe = shutil.which("taskkill")
        if not exe:
            return False
        try:
            run_hidden([exe, "/PID", str(pid), "/F"], timeout=timeout, check=False)
            return True
        except (OSError, subprocess.SubprocessError) as exc:
            diag.note("procutil.kill_pid", exc, f"taskkill {pid}")
            return False
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, sig)
        except ProcessLookupError as exc:
            # 进程已退出：对「结束进程」来说就是成功
            diag.note("procutil.kill_pid.gone", exc, str(pid))
            return True
        except OSError as exc:
            diag.note("procutil.kill_pid", exc, f"signal {sig} {pid}")
            return False
        time.sleep(0.8)
        try:
            os.kill(pid, 0)
        except OSError as exc:
            # 进程已不存在（ESRCH）或无权探测（EPERM），都按「已结束」处理
            diag.note("procutil.kill_pid.probe", exc, str(pid))
            return True
    return False


def spawn_detached(cmd: list[str], cwd: Path, log_path: Path,
                   env: dict[str, str] | None = None) -> subprocess.Popen:
    """后台拉起一个进程，父进程退出后它继续活着。

    Windows 需要 ``DETACHED_PROCESS``（不共享控制台）+ breakaway（脱离 Job）；
    POSIX 用 ``start_new_session=True`` 成为新会话首进程。
    """
    log_path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(log_path, "ab", buffering=0)
    kwargs: dict = {
        "cwd": str(cwd),
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": handle,
        "stderr": handle,
        "close_fds": True,
    }
    if IS_WINDOWS:
        flags = (getattr(subprocess, "DETACHED_PROCESS", 0)
                 | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
        try:
            return subprocess.Popen(
                cmd, creationflags=flags | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0), **kwargs)
        except OSError as exc:
            # 当前 Job 不允许 breakaway：退一步只做「不共享控制台」。
            diag.note("procutil.spawn_detached.breakaway", exc)
            return subprocess.Popen(cmd, creationflags=flags, **kwargs)
    kwargs["start_new_session"] = True
    return subprocess.Popen(cmd, **kwargs)


def _terminal_env(extra_dirs: list[str] | None = None) -> dict[str, str]:
    """终端子进程环境：剥离宿主注入的会话级 CODEBUDDY_*（否则 /login 态不落盘），
    并把常见 npm / CLI 目录补进 PATH，避免新开的终端找不到命令。"""
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith("CODEBUDDY_") or k.upper() == "CODEBUDDY_CONFIG_DIR"}
    env["DISABLE_AUTOUPDATER"] = "1"
    if extra_dirs:
        cur = env.get("PATH") or ""
        parts = [p for p in cur.split(os.pathsep) if p]
        add = [d for d in extra_dirs if d and d not in parts]
        if add:
            env["PATH"] = os.pathsep.join(add + parts)
    return env


def _win_terminal_cmdline(cmd_text: str) -> str:
    """Windows ``cmd.exe /k`` 命令行拼装（纯函数，便于单测）。

    不能传 list 给 Popen：Python 的 list2cmdline 会把 cmd_text 里的双引号转成
    ``\\"``，cmd.exe 不认 ``\\"``，含引号的完整路径（如 WorkBuddy 的
    ``"C:\\...\\codebuddy.cmd"``）会直接语法报错。传单串并用一对最外层引号包裹，
    cmd.exe 按规则剥掉最外层一对引号后完整执行内部命令。
    """
    inner = f"chcp 65001>nul & {cmd_text}"
    return f'cmd.exe /k "{inner}"'


def open_terminal(command_line: str, cwd: Path | None = None) -> bool:
    """在本机弹出一个可见终端窗口执行指定命令（用于 CLI 一键登录 / 安装）。"""
    cmd_text = str(command_line or "").strip()
    if not cmd_text:
        return False
    work = str(cwd) if cwd else None
    env = _terminal_env()
    try:
        if IS_WINDOWS:
            # /k 保持窗口打开，用户看得见安装进度、报错与扫码登录提示
            flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
            subprocess.Popen(_win_terminal_cmdline(cmd_text), cwd=work, env=env, creationflags=flags)
            return True
        if os.uname().sysname.lower() == "darwin":
            escaped = cmd_text.replace("\\", "\\\\").replace('"', '\\"')
            subprocess.Popen(
                ["osascript", "-e", f'tell application "Terminal" to do script "{escaped}"'],
                env=env,
                start_new_session=True,
            )
            return True
        for term, argv in (
            ("x-terminal-emulator", ["x-terminal-emulator", "-e", "sh", "-lc", f"{cmd_text}; exec sh"]),
            ("gnome-terminal", ["gnome-terminal", "--", "sh", "-lc", f"{cmd_text}; exec sh"]),
            ("konsole", ["konsole", "-e", "sh", "-lc", f"{cmd_text}; exec sh"]),
            ("xterm", ["xterm", "-hold", "-e", "sh", "-lc", cmd_text]),
        ):
            if shutil.which(term):
                subprocess.Popen(argv, cwd=work, env=env, start_new_session=True)
                return True
    except OSError as exc:
        diag.note("procutil.open_terminal", exc, cmd_text[:80])
    return False


# ---------------------------------------------------------------------------
# 网络
# ---------------------------------------------------------------------------
def loopback_state(timeout: float = 1.5) -> str:
    """本机回环自检：ok / blocked / refused / error。"""
    state = "error"
    server = client = None
    try:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        client.settimeout(timeout)
        client.connect(server.getsockname())
        state = "ok"
    except TimeoutError:
        state = "blocked"
    except ConnectionRefusedError:
        state = "refused"
    except OSError:
        state = "error"
    finally:
        for item in (client, server):
            try:
                if item is not None:
                    item.close()
            except OSError as exc:
                diag.note("procutil.loopback_state.close", exc)
    return state


def port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        return sock.connect_ex((host, port)) != 0
