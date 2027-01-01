# -*- coding: utf-8 -*-
"""把 Python 后端打成 `tingyin-canvas-backend.exe`（PyInstaller onedir），供 Tauri 打包进安装包。

用法（在工程根执行）：
  .venv\\Scripts\\python.exe desktop\\scripts\\build_backend.py            # 构建 + 复制到 resources
  .venv\\Scripts\\python.exe desktop\\scripts\\build_backend.py --check    # 构建后自检（起进程探端口）
  .venv\\Scripts\\python.exe desktop\\scripts\\build_backend.py --edition open --check
                                              # 开源包：剔掉内部版模块后构建并自检

产物：
  desktop/src-tauri/resources/backend/tingyin-canvas-backend.exe
  desktop/src-tauri/resources/backend/_internal/...
壳的 `resolve_command()` 找的就是这个 exe（见 src-tauri/src/backend.rs）。

为什么 onedir 不是 onefile：
  - onefile 每次启动把几十 MB 解压到 %TEMP%，冷启 5–10 秒，用户会以为卡住；
  - onefile 的「自解压 + 执行」行为被杀软误判的概率明显更高。
  代价是目录看着散，但反正要打进 NSIS，用户看不到。

不打包 ffmpeg：含 libx264 的构建是 GPL，会把整个分发拖进 GPL 约束。
沿用现有的「外部路径」模式（SIMPLE_COMCO_* 那一套），首次用时由用户指定。
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DESKTOP = ROOT / "desktop"
BUILD_DIR = DESKTOP / "build"
DIST_DIR = BUILD_DIR / "dist"
WORK_DIR = BUILD_DIR / "work"
RESOURCES = DESKTOP / "src-tauri" / "resources" / "backend"
ENTRY = DESKTOP / "scripts" / "backend_entry.py"
EXE_NAME = "tingyin-canvas-backend"

# 运行时按 config.ROOT / STATIC_DIR 读的资源，必须随包（否则冻结后 ROOT 指向 _internal，
# 里面没有 static 就是一片 404）。
#
# `workflows/` 分两类，务必按目录区分：
#
#   canvas/   产品内置模板，但**不整目录带**：按 `_spec/builtin_apps.json` 里
#             `ship: true` 逐文件收（见 shipped_canvas）。仓库里有作者的实验模板，
#             它们依赖私有节点与未公开模型，发给用户只会变成点开就报错的条目。
#             缺了要发的那几个，内置应用库就是空的 —— 而且不是报错，是
#             `workflow_builtin` 按「文件不存在就跳过」静默略过，装完才发现。
#   _spec/    变量表、节点表、能力画像、画布 UI 规格等契约数据。
#
#   imported / custom / ui / comfyui / _backup  一律不随包：先是用户导入的模板，
#             再是本机原始导出与抓包。早先整目录打包，安装包里混进了测试夹具
#             （apps-e2e、c100-guide）和社区来源的模板，既泄露内部用例，
#             又替来路不明的 JSON 承担分发责任。
#
# `scripts/` 只收两个文件：`listening_bridge.py` 与它运行时 import 的 `live_tools.py`
# （`app/mcp_server.py` 的 `bridge()` 按路径加 sys.path）。缺 live_tools 时桥顶部
# 的 try-import 会被静默兜住 → 打包版 MCP 的 tools/list 只剩 13 个 REST 工具、
# 20 个实况工具全消失（2026-12-12 真跑打包版抓到）。其余二十来个是构建与审计
# 脚本 —— 发给用户既没用，也等于把内部检查规则一起公开。
# live_tools 只在调用时才 import `app.live_spec`（app 冻结在 PYZ 里），随包文件即可。
#
# 宿主 exe（`desktop/doubao-host/target/release/doubao-host.exe`）必须随包：网页版助手
# 靠它起 WebView2 窗口并开 CDP 端口。冻结后 `webview.py` 的 `__file__` 在
# `_internal/app/doubao/`，既有 `host_exe()` 会按 `_internal/desktop/doubao-host/target`
# 找 release —— 所以这里的目标路径跟源码布局一致，路径解析不用为冻结另开分支。
# 宿主没编过时 `缺少资源` 会当场报错：先 `cargo build --release --manifest-path
# desktop/doubao-host/Cargo.toml`，不要拿一个网页版点开就报「宿主不在」的包出去。
DATA_DIRS = [
    ("static", "static"),
    ("workflows/_spec", "workflows/_spec"),
    ("scripts/listening_bridge.py", "scripts"),
    # 实况工具的外部入口：listening_bridge 顶部按模块名 `import live_tools`，
    # 缺它 MCP 工具表静默降级成纯 REST（见上面注释）。
    ("scripts/live_tools.py", "scripts"),
    # 随包内置的官方厂商插件：首次启动由 app/bundled_plugins.py 装进插件目录。
    ("desktop/bundled-plugins", "bundled-plugins"),
]

# 私有打包时的真实分发配置（网盘下载链接 + 提取码），落到 _internal 根，
# 与 app.distribution.release_file() 的解析对齐（冻结后 ROOT=_internal）。
# 仓库里没有这份文件是常态（开源仓库不带私人链接），此时跳过、
# 新装机器沿用代码占位符——这是「可选资源」和上面「必带资源」的区别。
RELEASE_DIST_FILE = "distribution.release.json"

# canvas/ 收哪些模板由 `builtin_apps.json` 的 `ship` 决定，见 shipped_canvas()。
CANVAS_DIR = "workflows/canvas"


def shipped_canvas() -> list[Path]:
    """要打进包的模板文件：清单里 `ship: true` 的那批 + 同名 `.config.json`。

    为什么逐文件收、不整目录带：`_internal` 是用户能直接翻的目录，整目录带等于把
    作者的实验模板（私有节点、内部项目、未公开模型）一起发给用户；而这些模板在
    用户机器上跑不起来，只会让应用库出现一堆点进去就报缺模型的条目。

    清单读不出来时退回整目录：打包宁可多带，也不能产出一个「内置应用库是空的」
    安装包 —— 那种包安装完不报错，只是功能没了。
    """
    src = ROOT / CANVAS_DIR
    names = None
    sys.path.insert(0, str(ROOT))
    try:
        from app.workflow_seed import shipped     # 纯 stdlib，不拉运行时依赖
        names = shipped(ROOT / "workflows")
    except Exception as exc:                      # noqa: BLE001 - 打包不能因它中断
        print(f"[build] 读不到 ship 清单，canvas 整目录打包：{exc}")
    files = sorted(p for p in src.glob("*.json") if p.is_file())
    return [p for p in files if p.name in names] if names else files

# 从产物里删掉的二进制：名字与 Windows 系统 DLL 同名时，某些机器上的安全策略
# 会拒绝把它写进 target/release/resources（CopyFileW 返回 ERROR_ACCESS_DENIED），
# 直接卡死 tauri-build 的资源复制。实测同一文件写 %TEMP% 正常、写该目录被拒。
# 删掉后冻结 exe 会从 System32 加载同名 DLL，自检通过；代价是目标机需要
# VC++ 2015-2022 运行时（M3.5 用 NSIS 附带 vc_redist 解决）。
STRIP_BINARIES = ["VCRUNTIME140.dll", "VCRUNTIME140_1.dll"]

# uvicorn 的协议实现是运行时字符串拼出来的，静态分析看不到，得点名。
HIDDEN_IMPORTS = [
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "serve",
]

# `app/*.py` 里的 `_lazy(attr, "name")` 是 `importlib.import_module(f".{name}")`，
# 静态分析看不见这条 import 语句 → 冻结包里直接没有该模块。
# 真实事故（2026-12-26，D:\tingyin 安装版 3201）：xgy_manager/lcc_manager 懒加载的
# xgy_store/xgy_client/xgy_notify/lcc_store/lcc_client 全没进包，
# GET /api/xiangongyun/config 抛 ModuleNotFoundError → 500 Internal Server Error，
# 仙宫云整页「配置没读到」还看不到原因（那个错误态是后一天才补的）。
# 不手写名单：每次构建扫一遍源码，新增懒加载模块自动带上，不再靠记性。
_LAZY_CALL = re.compile(r'_lazy\(\s*"[^"]+"\s*,\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)')


def lazy_app_imports() -> list[str]:
    """扫 `app/*.py` 里 `_lazy(..., "name")` 的目标，返回 `app.<name>` 列表。"""
    names: set[str] = set()
    for path in sorted((ROOT / "app").glob("*.py")):
        text = path.read_text(encoding="utf-8", errors="ignore")
        for m in _LAZY_CALL.finditer(text):
            names.add("app." + m.group(1))
    missing = [n for n in sorted(names) if not (ROOT / "app" / f"{n.split('.', 1)[1]}.py").is_file()]
    if missing:
        raise SystemExit(f"[build] app 里懒加载指向不存在的模块：{missing}")
    return sorted(names)


# 明确不用的重家伙：万一环境里装了也不让它们进来。
EXCLUDES = [
    "tkinter",
    "matplotlib",
    "numpy",
    "pandas",
    "scipy",
    "torch",
    "pytest",
    "IPython",
    "PySide6",
    "PyQt5",
]

# 随安装包合入的本地扩展（通过 `--with-ext <目录>` 传入）：
# 开源包不传参数，产出的冻结后端不含任何私有扩展与专属依赖；
# 内部版传 `--with-ext ../tingyin-ext/doubao`，扩展会被放到 `_internal/bundled-extensions/<id>/`，
# 其 manifest.deps 自动补进 PyInstaller `--hidden-import`，原生宿主 exe 放入其 `bin/`。
BUNDLED_EXTS: list[dict] = []


def expand_bundle(bundle_path: str) -> list[str]:
    """解析 `--bundle <清单.json>`，把清单里声明的扩展路径展开为绝对路径列表。"""
    import json

    file = Path(bundle_path).expanduser().resolve()
    if not file.is_file():
        raise SystemExit(f"[build] 找不到扩展组合清单：{file}")
    raw = json.loads(file.read_text(encoding="utf-8"))
    rows = raw.get("extensions") if isinstance(raw, dict) else raw
    if not isinstance(rows, list):
        raise SystemExit(f"[build] 清单格式不对（需要 extensions 数组）：{file}")
    out: list[str] = []
    for item in rows:
        rel = item.get("path") if isinstance(item, dict) else str(item or "")
        if rel:
            out.append(str((file.parent / rel).resolve()))
    print(f"[build] 组合清单 {file.name}：声明 {len(out)} 个扩展")
    return out


def collect_extensions(paths: list[str]) -> list[dict]:
    """校验并收集 `--with-ext` 指定的扩展目录。"""
    import json

    out: list[dict] = []
    for raw in paths:
        ext_dir = Path(raw).expanduser().resolve()
        mf_path = ext_dir / "manifest.json"
        if not mf_path.is_file():
            raise SystemExit(f"[build] 扩展目录缺少 manifest.json：{ext_dir}")
        mf = json.loads(mf_path.read_text(encoding="utf-8"))
        ext_id = str(mf.get("id") or "").strip()
        if not ext_id:
            raise SystemExit(f"[build] 扩展清单缺少 id：{mf_path}")
        deps = []
        for item in mf.get("deps") or []:
            if isinstance(item, str) and item.strip():
                deps.append(item.strip().split(">")[0].split("=")[0].split("<")[0].replace("-", "_"))
            elif isinstance(item, dict) and item.get("import"):
                deps.append(str(item["import"]).strip())
        out.append({"id": ext_id, "dir": ext_dir, "deps": deps})
        print(f"[build] 合入扩展：{ext_id}（{ext_dir}，依赖：{', '.join(deps) or '无'}）")
    return out


def copy_bundled_extensions(resources: Path) -> None:
    """把内置扩展 + `--with-ext` 扩展复制到 `_internal/bundled-extensions/<id>/`。

    仓库根 `bundled-extensions/` 是默认集成所有版本的内置扩展（新版 UI），
    开源/云端/内部包都带；`--with-ext` 是内部版额外合入的私有扩展，
    同 id 时 --with-ext 覆盖内置副本。
    """
    builtin = []
    builtin_root = ROOT / "bundled-extensions"
    if builtin_root.is_dir():
        for child in sorted(builtin_root.iterdir()):
            if (child / "manifest.json").is_file():
                builtin.append({"id": child.name, "dir": child, "deps": []})
    items = {it["id"]: it for it in builtin}
    items.update({it["id"]: it for it in BUNDLED_EXTS})
    if not items:
        return
    inner = resources / "_internal"
    root = inner if inner.is_dir() else resources
    base = root / "bundled-extensions"
    ignore = shutil.ignore_patterns(".git", "__pycache__", "*.pyc", "tests", ".venv", "target")
    for item in items.values():
        dst = base / item["id"]
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(item["dir"], dst, ignore=ignore)
        # 若扩展自带桌面宿主 release 产物，统一收拢进 <ext>/bin/，运行期零路径猜测。
        for exe_path in (item["dir"] / "desktop").glob("*/target/release/*.exe"):
            bin_dir = dst / "bin"
            bin_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(exe_path, bin_dir / exe_path.name)
            print(f"[build] 扩展 {item['id']} 附带宿主：{exe_path.name}")


def data_args(canvas: list[Path]) -> list[str]:
    """`--add-data` 那一段：必带资源 + 可选分发配置 + 逐模板。"""
    args: list[str] = []
    for src_name, dst_name in DATA_DIRS:
        src = ROOT / src_name
        if not src.exists():
            raise SystemExit(f"缺少资源：{src}")
        args += ["--add-data", f"{src}{os.pathsep}{dst_name}"]
    release_dist = ROOT / RELEASE_DIST_FILE
    if release_dist.exists():
        args += ["--add-data", f"{release_dist}{os.pathsep}."]
    for path in canvas:
        args += ["--add-data", f"{path}{os.pathsep}{CANVAS_DIR}"]
    return args


def build() -> Path:
    for old in (DIST_DIR, WORK_DIR):
        if old.exists():
            shutil.rmtree(old, ignore_errors=True)

    cmd = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
           "--console", "--name", EXE_NAME, "--distpath", str(DIST_DIR),
           "--workpath", str(WORK_DIR), "--specpath", str(BUILD_DIR),
           "--paths", str(ROOT)]
    extra_hidden = [dep for ext_item in BUNDLED_EXTS for dep in ext_item["deps"]]
    lazy_hidden = lazy_app_imports()
    print(f"[build] 懒加载模块补进 hidden-import：{', '.join(lazy_hidden)}")
    seen: set[str] = set()
    for hidden in HIDDEN_IMPORTS + lazy_hidden + extra_hidden:
        if hidden in seen:
            continue
        seen.add(hidden)
        cmd += ["--hidden-import", hidden]
    for module in EXCLUDES:
        cmd += ["--exclude-module", module]
    canvas = shipped_canvas()
    if not canvas:
        raise SystemExit(f"没有可打包的模板：{ROOT / CANVAS_DIR}")
    print(f"[build] 模板 {len(canvas)} 个：{', '.join(p.name for p in canvas)}")
    cmd += data_args(canvas)
    cmd.append(str(ENTRY))

    print("[build] PyInstaller 参数：")
    print("        " + " ".join(cmd))
    started = time.time()
    code = subprocess.call(cmd, cwd=str(ROOT))
    if code != 0:
        raise SystemExit(f"PyInstaller 失败，退出码 {code}")
    print(f"[build] PyInstaller 完成，耗时 {time.time() - started:.0f}s")

    return publish(DIST_DIR / EXE_NAME)


def publish(out: Path) -> Path:
    """把 PyInstaller 产物放到 tauri 的资源目录（tauri-build 从这里打包）。

    单独抽出来是为了 `--skip-build` 也能真的复制：PyInstaller 跑一次要几十秒，
    失败重来时不该被迫重编。
    """
    exe = out / f"{EXE_NAME}.exe"
    if not exe.is_file():
        raise SystemExit(f"没找到产物：{exe}")

    strip_binaries(out)

    if RESOURCES.exists():
        shutil.rmtree(RESOURCES, ignore_errors=True)
    RESOURCES.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(out, RESOURCES)
    copy_bundled_extensions(RESOURCES)
    print(f"[build] 已复制到 {RESOURCES}")
    print(f"[build] 体积 {dir_size(RESOURCES) / 1024 / 1024:.1f} MB")
    return exe


def strip_binaries(out: Path) -> None:
    """删掉会卡住 tauri-build 的同名系统 DLL，见文件头 STRIP_BINARIES 的说明。"""
    for name in STRIP_BINARIES:
        for path in out.rglob(name):
            path.unlink()
            print(f"[build] 剥离 {path.relative_to(out)}（改用系统同名 DLL）")


def dir_size(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def check(exe: Path, port: int = 39877, expect_locked: bool = False) -> None:
    """起一次冻结后的后端，确认真能监听并返回画布列表页。

    `expect_locked`（开源档）额外断言 `/api/edition` 里那几项都不可用 ——
    这比「看目录里有没有文件」可靠，验的是冻结后的真实判定结果。
    """
    import tempfile

    home = Path(tempfile.mkdtemp(prefix="libtvs-smoke-"))
    env = dict(os.environ, SIMPLE_HOME=str(home), SIMPLE_PORT=str(port))
    log = BUILD_DIR / "smoke-backend.log"
    BUILD_DIR.mkdir(parents=True, exist_ok=True)

    print(f"[check] 启动 {exe.name}（SIMPLE_HOME={home}, port={port}）")
    with open(log, "wb") as fh:
        proc = subprocess.Popen(
            [str(exe), "--port", str(port), "--no-browser"],
            env=env,
            stdout=fh,
            stderr=subprocess.STDOUT,
            cwd=str(exe.parent),
        )
    try:
        url = f"http://127.0.0.1:{port}/canvas-list.html"
        deadline = time.time() + 60
        while time.time() < deadline:
            if proc.poll() is not None:
                print(log.read_text(encoding="utf-8", errors="replace")[-2000:])
                raise SystemExit(f"[check] 后端进程提前退出，退出码 {proc.returncode}")
            try:
                with urllib.request.urlopen(url, timeout=3) as resp:
                    body = resp.read()
                print(f"[check] HTTP {resp.status}，{len(body)} 字节")
                if resp.status == 200 and b"<html" in body.lower():
                    print("[check] 通过：冻结后端可独立提供画布页面")
                    if expect_locked:
                        check_locked(port)
                    return
            except (urllib.error.URLError, OSError):
                time.sleep(0.5)
        raise SystemExit(f"[check] 60 秒内没等到 {url} 可访问")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(home, ignore_errors=True)


def check_locked(port: int) -> None:
    """无扩展开源包自检：pack.kind 应为 open，视频预览完整保留。"""
    import json

    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/edition", timeout=5) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    kind = (data.get("pack") or {}).get("kind")
    if kind != "open":
        raise SystemExit(f"[check] 纯主干开源包的 pack.kind 应为 open，实际 {kind}")
    print("[check] 通过：开源包 pack.kind=open，无私有扩展")

    for path in ("/static/js/canvas-gen-preview.js", "/h3"):
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
            lost = resp.status != 200 or (path == "/h3"
                                          and b"canvas-gen-preview.js" not in resp.read())
        if lost:
            raise SystemExit(f"[check] {path} 丢了预览：视频预览是默认能力，不该丢失")
    print("[check] 通过：视频生成预览随包（脚本与画布引用都在）")


def main() -> int:
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from app.sysenv import setup_console

    setup_console()

    parser = argparse.ArgumentParser(description="构建冻结后端")
    parser.add_argument("--check", action="store_true", help="构建后起进程自检")
    parser.add_argument("--skip-build", action="store_true", help="跳过构建，只复制已有产物")
    parser.add_argument("--with-ext", action="append", default=[],
                        help="随安装包合入的本地扩展目录（可重复传多个；不传即为纯开源包）")
    parser.add_argument("--bundle", default="",
                        help="组合发行清单 JSON（声明多个扩展路径，如 bundles/pro.json）")
    args = parser.parse_args()

    ext_paths = list(args.with_ext)
    if args.bundle:
        ext_paths = expand_bundle(args.bundle) + ext_paths
    BUNDLED_EXTS.clear()
    BUNDLED_EXTS.extend(collect_extensions(ext_paths))

    if args.skip_build:
        exe = publish(DIST_DIR / EXE_NAME)
    else:
        exe = build()

    if args.check:
        check(RESOURCES / f"{EXE_NAME}.exe", expect_locked=not BUNDLED_EXTS)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
