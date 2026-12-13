# -*- coding: utf-8 -*-
"""「哪台机器、什么系统」的统一层：本机与执行端各是什么平台。

体检的结论里同时出现两类位置 —— 本机（听音跑在这台）与执行端（跑 ComfyUI 那台）。
执行端常常是云上 Linux 容器、本机是 Windows：把 `models/text_encoders` 与
`C:\\...\\wf.json` 并列，再配一句「Windows 下逐步安装」，用户会在 Windows 上照着敲
Linux 的命令（或反过来）；路径本身还会被读成「都在这台机器上」。

所以平台判断与措辞只在这里做一次，`health_advice` 只问三件事：标签该叫什么、
命令按哪个系统的写法给、探不到时怎么给「三平台都覆盖」的说法。

四条约定：

1. **本机**取 `sysenv.PLATFORM_NAME`（windows / macos / linux），不在这里另判一次；
2. **执行端**取 `/system_stats` 的 `system.os`（ComfyUI 报 `nt` / `posix` / `linux`），
   `posix` 或缺失时用 `python_version` / `argv` 兜底（macOS 常见 Clang 与 `.app/`）。
   判不出来返回空字符串 —— 空表示「平台未知」，文案要同时给 Windows 与 Linux/macOS
   两套命令，**不许默认成 Windows**（R13）；
3. **相对目录一律正斜杠**（`models/text_encoders`）：ComfyUI 的候选清单与工作流 JSON
   都是这个写法，Windows 也认；按平台改成反斜杠，复制出来的值提交时又会被拒一次。
   平台只影响「标签叫什么」与「命令怎么写」；
4. **命令只给形状，不给绝对路径**：ComfyUI 装在哪程序拿不到，写死 `/opt/ComfyUI`
   或 `C:\\ComfyUI` 都是编的。统一用 `<ComfyUI 安装目录>` 占位，让用户填。
"""
from __future__ import annotations

from . import sysenv, url_kinds

LOCAL = sysenv.PLATFORM_NAME          # windows / macos / linux
LABELS = {"windows": "Windows", "linux": "Linux", "macos": "macOS"}
SHELLS = {"windows": "PowerShell", "linux": "bash / zsh", "macos": "bash / zsh"}

# 各家 `/system_stats` 与自建探针可能给的写法，全归一到三个值。
# `posix` 不在这里：它只说明「不是 Windows」，macOS 也报 posix，要走 _posix_flavour。
_ALIASES = {
    "windows": "windows", "win": "windows", "win32": "windows", "nt": "windows",
    "linux": "linux", "unix": "linux", "gnu/linux": "linux",
    "macos": "macos", "mac": "macos", "darwin": "macos", "osx": "macos",
    "mac os x": "macos",
}


def normalize(raw) -> str:
    """任意来源的写法 → windows / linux / macos / ""（空 = 未知）。"""
    return _ALIASES.get(str(raw or "").strip().lower(), "")


def _posix_flavour(system: dict) -> str:
    """`posix` 只说明「不是 Windows」：再靠构建信息与启动参数认 macOS。

    认不出就按 Linux —— 但**只在有 posix 类证据时才这么判**（`system.os` 是 posix，
    或至少给了 python 构建信息）；什么都没有时返回空，交给兼容文案，不猜。
    """
    probe = " ".join(str(x) for x in (system.get("argv") or []))
    probe += " " + str(system.get("python_version") or "")
    probe += " " + str(system.get("deploy_environment") or "")
    probe = probe.strip().lower()
    if not probe:
        return ""
    if "/applications/" in probe or ".app/" in probe or "darwin" in probe \
            or "clang" in probe:
        return "macos"
    return "linux"


def of_stats(stats) -> str:
    """从执行端 `/system_stats` 判断它是什么系统；判不出来返回 ""。"""
    system = (stats or {}).get("system") if isinstance(stats, dict) else None
    system = system if isinstance(system, dict) else {}
    raw = str(system.get("os") or "").strip().lower()
    if raw in _ALIASES:
        return _ALIASES[raw]
    if not raw or raw == "posix":
        return _posix_flavour(system)
    return ""


def label(key, fallback: str = "") -> str:
    """`"linux"` → `"Linux"`；未知返回 fallback（默认空，调用方决定写不写）。"""
    return LABELS.get(normalize(key), fallback)


def shell(key) -> str:
    """这套系统上的命令行叫什么：Windows → PowerShell，其余 → bash / zsh。"""
    return SHELLS.get(normalize(key), "")


def host_label(executor: dict) -> str:
    """「这个位置在哪台机器上」：本机 / 执行端，能认平台就带上平台。

    带平台的理由是**命令要照这个系统敲**：云端 Linux 容器上给 `cd ...\\custom_nodes`
    是照不出来的。认不出来就只说机器，不写「Windows」。
    """
    base = str((executor or {}).get("base") or "")
    name = label((executor or {}).get("os"))
    if _is_local(base):
        name = name or label(LOCAL)
        return "本机（%s）" % name if name else "本机"
    if not base:
        return "执行端那台机器（%s）" % name if name else "执行端那台机器"
    return ("执行端那台机器（%s · %s）" % (name, base) if name
            else "执行端那台机器（%s）" % base)


def _is_local(base: str) -> bool:
    return bool(base) and url_kinds.is_local_url(base)


def is_local(executor: dict) -> bool:
    """执行端就是本机（回环地址）：给不给「传到那台机器」这类步骤看这个。"""
    return _is_local(str((executor or {}).get("base") or ""))


def node_dir(key) -> str:
    """`custom_nodes` 的占位路径：按平台给分隔符（这是给人 cd 进去的，不是给 ComfyUI 比对的）。"""
    sep = "\\" if normalize(key) == "windows" else "/"
    return "<ComfyUI 安装目录>%scustom_nodes" % sep


def target_os(executor: dict) -> str:
    """「这条建议该按哪个系统写」：执行端平台优先，本机执行端回落本机平台。

    远端且探不到平台时返回 "" —— 那时不能拿本机平台顶替（可能是 Linux 容器）。
    """
    name = normalize((executor or {}).get("os"))
    if name:
        return name
    return LOCAL if _is_local(str((executor or {}).get("base") or "")) else ""


def prompt_scope(key, who: str = "这台机器") -> str:
    """给 AI 的一句话：`who` 是什么系统、命令该按什么风格写。

    `who` 要写清是哪台（「执行端那台机器」/「本机」）—— 只说「这台机器」时，
    同一段里既有云上执行端又有本机，AI 会按错的那台给命令。
    """
    name = normalize(key)
    if name == "windows":
        return ("%s是 Windows：请给 PowerShell 命令（不是 cmd），路径用反斜杠；"
                "JSON 字符串里才需要双写反斜杠。" % who)
    if name == "linux":
        return ("%s是 Linux：请给 bash 命令，路径用正斜杠，权限问题用 `chmod` / `sudo` 说清。"
                % who)
    if name == "macos":
        return ("%s是 macOS：请给 zsh / bash 命令，路径用正斜杠，"
                "注意 Apple Silicon 的架构与权限提示。" % who)
    return ("%s的系统没探到：请先说明怎么确认（Linux / macOS 跑 `uname -a`，"
            "Windows 跑 `[Environment]::OSVersion.VersionString`），再分开给 "
            "Windows（PowerShell）与 Linux／macOS（bash）两套命令，不要只给其中一套。" % who)


def clone_steps(key) -> list[str]:
    """装自定义节点的手动步骤（进目录 + 装依赖），按平台给写法。

    平台未知时给两套（「兼容模式」）：宁可多两行，也不能让 Linux 容器的用户
    照着 PowerShell 的写法试一遍。命令里的安装目录一律是占位符（见模块注释第 4 条）。
    """
    name = normalize(key)
    if name == "windows":
        return ["手动：在 PowerShell 里 `cd \"<ComfyUI 安装目录>\\custom_nodes\"`，"
                "再 `git clone <上面的仓库地址>`（没有 git 就下 ZIP 解压进去）",
                "装依赖：`<ComfyUI 自带的 python> -m pip install -r "
                "\"<包目录>\\requirements.txt\"`"]
    if name in ("linux", "macos"):
        return ["手动：在终端里 `cd \"<ComfyUI 安装目录>/custom_nodes\"`，"
                "再 `git clone <上面的仓库地址>`（没有 git 就下 ZIP 解压进去）",
                "装依赖：`<ComfyUI 自带的 python> -m pip install -r "
                "\"<包目录>/requirements.txt\"`"]
    return ["先确认执行端系统（Linux／macOS 跑 `uname -a`，Windows 跑 "
            "`[Environment]::OSVersion.VersionString`）；云上容器基本都是 Linux",
            "Linux／macOS：`cd \"<ComfyUI 安装目录>/custom_nodes\" && git clone <仓库地址>`，"
            "再 `<python> -m pip install -r \"<包目录>/requirements.txt\"`",
            "Windows（PowerShell）：`cd \"<ComfyUI 安装目录>\\custom_nodes\"`、"
            "`git clone <仓库地址>`、`<ComfyUI 自带的 python> -m pip install -r "
            "\"<包目录>\\requirements.txt\"`"]
