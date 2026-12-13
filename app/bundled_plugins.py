# -*- coding: utf-8 -*-
"""随包内置的官方厂商插件：首次启动时装进插件目录。

为什么要有这一层
----------------
`desktop/bundled-plugins/*.zip` 是随安装包分发的几个官方厂商插件（火山方舟、
ZZ AI、A2A 等）。用户装完就该在「模型接入」里看到它们，不需要再手动导入。

怎么装
------
与「导入 ZIP」走同一条落盘路径（`plugin_spec.inspect_zip` → `unpack` →
`channel_plugins.commit`），不另写一套解包逻辑：路径穿越、zip 炸弹、清单校验
都是现成的，复制一份早晚会分叉。

三条口径（别改）
----------------
1. **只补不改**：注册表里已经出现过的 id（哪怕 state 是 removed）一律跳过。
   用户主动删掉的插件不该在下次启动又长回来 —— 那是在跟用户较劲。
2. **失败不拦启动**：任何一个包装不上只记一条 diag，服务照常起。插件是增强，
   不是启动前置。
3. **不认环境变量**：目录只看构建产物位置，用户能改的只有「装 / 不装」。
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Optional

from . import channel_plugins, config, diag, plugin_spec

# 打包后落在 `_internal/bundled-plugins`；源码运行时是仓库里的 `desktop/bundled-plugins`。
_DIR_NAME = "bundled-plugins"


def bundled_dir() -> Optional[Path]:
    """随包插件目录。两个候选都试：构建产物优先，源码树兜底。"""
    frozen = bool(getattr(sys, "frozen", False))
    candidates = [Path(config.ROOT) / _DIR_NAME]
    if not frozen:
        candidates.append(Path(config.ROOT) / "desktop" / _DIR_NAME)
    for path in candidates:
        if path.is_dir():
            return path
    return None


def _known_ids() -> set[str]:
    """注册表里出现过的所有 id（含已卸载）—— 出现过就不再碰。"""
    try:
        reg = channel_plugins.read_registry()
    except Exception as exc:  # noqa: BLE001 - 读坏注册表不该挡住启动
        diag.note("bundled_plugins.registry", exc)
        return set()
    return {str(row.get("id") or "") for row in reg.get("plugins") or []}


def _enable_apps(pid: str) -> None:
    """启用后把插件引入的 AI 应用一并放开（与路由层 `_sync_apps` 同口径）。"""
    try:
        from . import plugin_apps
        appid = plugin_apps.resolve_appid(pid)
        if appid:
            plugin_apps.set_enabled(appid, True)
    except Exception as exc:  # noqa: BLE001 - 目录联动失败不影响插件本身
        diag.note("bundled_plugins.apps", exc)


def _install_one(zip_path: Path, mf: dict, sha: str) -> None:
    """落盘一份；失败时清掉半成品目录，别在 _incoming 里留垃圾。"""
    incoming = plugin_spec.unpack(zip_path)
    try:
        channel_plugins.commit(mf, incoming, sha)
    except Exception:
        shutil.rmtree(incoming, ignore_errors=True)
        raise


def seed() -> dict:
    """幂等：装缺的那几个，然后把它们启用。返回一份简报（启动日志用）。"""
    root = bundled_dir()
    if root is None:
        return {"ok": True, "skipped": "没有随包插件目录"}
    known = _known_ids()
    installed: list[str] = []
    failed: list[str] = []
    for zip_path in sorted(root.glob("*.zip")):
        try:
            mf, sha, _summary = plugin_spec.inspect_zip(zip_path)
            pid = str(mf.get("id") or "")
            if not pid or pid in known:
                continue                     # 装过（或用户删过）：一律不动
            _install_one(zip_path, mf, sha)
            # commit 落盘即「已装未启用」；随包插件是开箱能力，替用户按一下启用。
            # 不 force 校验连接：这类声明式包没有密钥也能启用，真正能不能跑由
            # 用户填完 Key 后自测（设置页那条「检查连接」）。
            channel_plugins.patch(pid, enabled=True)
            known.add(pid)
            installed.append(pid)
        except Exception as exc:  # noqa: BLE001 - 单个包坏了不该拦住其它包与启动
            failed.append(f"{zip_path.name}: {exc}")
            diag.note("bundled_plugins.install", exc)
    if installed:
        try:
            channel_plugins.sync_protocols()
        except Exception as exc:  # noqa: BLE001
            diag.note("bundled_plugins.sync", exc)
        for pid in installed:
            _enable_apps(pid)
    return {"ok": True, "installed": installed, "failed": failed}
