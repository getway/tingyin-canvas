# -*- coding: utf-8 -*-
"""基线拆片：`static/js/h3-canvas.js` 的源码按功能切成多片，原样拼回同一个文件。

为什么这么拆
------------
`h3-canvas.js` 是 7600+ 行的单个 IIFE：全部符号共享同一个闭包，靠 `window.__h3`
对外。它同时是「与完整版共用的基线」（AGENTS R3），仓库里几十处断言直接读**这个
路径的文本**（档位表只有一处、UUID 生成、`{{Mixed N}}` 口径……），
`scripts/baseline_fingerprint.py` 也是按**文件字节**算指纹。

所以拆法只有一个约束下的正解：**分片只是物理切分，拼出来必须与原件字节相同**。
于是——

- 读代码：看 `static/js/h3-canvas/hh-*.js`（每片 200~830 行，头一条注释就是章节名）；
- 跑代码：还是 `static/js/h3-canvas.js`（由本脚本拼接生成，运行时零改动、零请求变化）；
- 契约：指纹、跨仓库比对、几十处 `read_text` 断言全部照旧成立（字节一致）。

分片是**闭包内的片段**，单独拿出来语法不完整（`(() => {` 在第一片、`})();` 在最后
一片）。这是拼接模型的固有代价：换来的是零语义变更。别为了「每片能 node --check」
而给每片套独立闭包——那就退回多份闭包共享不了作用域了。

用法
----
    python scripts/baseline_split.py --check     # 门禁用：分片与 h3-canvas.js 是否一致
    python scripts/baseline_split.py --build     # 改完分片后重新拼出 h3-canvas.js
    python scripts/baseline_split.py --split     # 一次性：把现有单文件切成多片（已拆则拒绝）

改基线的正确姿势：改分片 → `--build` → 跑门禁。**不要手改 `h3-canvas.js`**：
改了也会被 `--check` 判红（它就是「第二份来源」）。
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PARTS_DIR = ROOT / "static/js/h3-canvas"
TARGET = ROOT / "static/js/h3-canvas.js"

# 顺序即拼接顺序（文件名前缀两位数，字典序 == 拼接序；改动只在本表一处）
ORDER = (
    ("00-core.js", "常量 / 工具 / 状态"),
    ("01-node-tools.js", "节点工具 / 图片版本池 / 富文本 chip"),
    ("02-legacy-refs.js", "旧画布 {{Mixed N}} 编号口径"),
    ("03-shot-history.js", "单镜头生成历史 / 渲染入口"),
    ("04-left-menu.js", "左侧菜单·镜头 / 提示词任务"),
    ("05-panels.js", "面板渲染 / 生成历史 / 声音 / 逐行对比 / 操作日志"),
    ("06-panel-state.js", "命名版本 / 单版提示词 / 坐标 / 存盘 / 视图 / 布局整理"),
    ("07-layout-interaction.js", "排版模板 / 交互（拖拽、连线、框选）"),
    ("08-context-undo.js", "右键菜单 / 撤销重做 / 保存到资产 / 键盘"),
    ("09-panel-behavior.js", "面板行为"),
    ("10-ref-media.js", "参考素材增删改"),
    ("11-gen.js", "生成链路"),
    ("12-new-node.js", "新建节点 / 双击原地新建 / 预览层"),
    ("13-io-boot.js", "导入导出 / 启动"),
)

# 一次性切分用的行区间（1 基、闭区间），对应切分当时原件里的章节边界。
# `--split` 跑过一次之后这份数据只是历史记录，不再参与 build / check。
LINE_RANGES = (
    (1, 476), (477, 676), (677, 1267), (1268, 1517), (1518, 2157),
    (2158, 2809), (2810, 3492), (3493, 4072), (4073, 4779), (4780, 5550),
    (5551, 5915), (5916, 6740), (6741, 7022), (7023, 7652),
)


def part_paths() -> list[Path]:
    return [PARTS_DIR / name for name, _ in ORDER]


def build_bytes() -> bytes:
    """按 ORDER 拼接分片；缺片直接报错（不静默跳过，缺一片就是一屏崩）。"""
    chunks = []
    for path in part_paths():
        if not path.is_file():
            raise SystemExit(f"缺分片：{path.relative_to(ROOT)}")
        chunks.append(path.read_bytes())
    return b"".join(chunks)


def summarize(data: bytes) -> str:
    return f"{len(data)} B  sha256 {hashlib.sha256(data).hexdigest().upper()[:16]}"


def do_split() -> int:
    if not TARGET.is_file():
        print(f"没有可切的单文件：{TARGET.relative_to(ROOT)}")
        return 1
    if PARTS_DIR.is_dir() and any(PARTS_DIR.iterdir()):
        print(f"分片目录已存在且非空：{PARTS_DIR.relative_to(ROOT)}（不覆盖）")
        return 1
    raw = TARGET.read_bytes()
    lines = raw.splitlines(keepends=True)
    if len(lines) != LINE_RANGES[-1][1]:
        print(f"行数与切分表不符：实际 {len(lines)} 行 / 表里 {LINE_RANGES[-1][1]} 行")
        return 1
    PARTS_DIR.mkdir(parents=True, exist_ok=True)
    for (name, _title), (start, end) in zip(ORDER, LINE_RANGES):
        chunk = b"".join(lines[start - 1:end])
        (PARTS_DIR / name).write_bytes(chunk)
        print(f"{name:26s} L{start:5d}-{end:5d}  {len(chunk):7d} B")
    return 0


def do_build() -> int:
    data = build_bytes()
    tmp = TARGET.with_suffix(".js.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, TARGET)          # R2：先写临时文件再换，避免半截文件被读到
    print(f"拼接完成：{summarize(data)}  {TARGET.relative_to(ROOT)}")
    return 0


def do_check() -> int:
    data = build_bytes()
    if not TARGET.is_file():
        print(f"[FAIL] 缺少 {TARGET.relative_to(ROOT)}：跑 --build")
        return 1
    shipped = TARGET.read_bytes()
    if shipped == data:
        print(f"OK  {summarize(data)}  分片 == h3-canvas.js")
        return 0
    # 报第一处不一致：按行给出，顺便说清是哪一片
    a = shipped.splitlines(keepends=True)
    b = data.splitlines(keepends=True)
    for i in range(min(len(a), len(b))):
        if a[i] != b[i]:
            which, acc = "?", 0
            for (name, _t), path in zip(ORDER, part_paths()):
                acc += len(path.read_bytes().splitlines(keepends=True)) if path.is_file() else 0
                if acc >= i + 1:
                    which = name
                    break
            print(f"[FAIL] 第 {i + 1} 行起不一致（所在分片 {which}）")
            print(f"  仓库里：{a[i][:120]!r}")
            print(f"  分片拼：{b[i][:120]!r}")
            break
    else:
        print(f"[FAIL] 长度不同：仓库 {len(shipped)} B / 分片 {len(data)} B")
    print("修法：改完分片跑 `python scripts/baseline_split.py --build`；"
          "若手改过 h3-canvas.js，请改回分片（它就是第二份来源）。")
    return 1


def do_list() -> int:
    total = 0
    for name, title in ORDER:
        path = PARTS_DIR / name
        size = path.stat().st_size if path.is_file() else 0
        lines = len(path.read_bytes().splitlines()) if path.is_file() else 0
        total += lines
        print(f"{name:26s} {lines:5d} 行  {size:7d} B  {title}")
    print(f"{'合计':26s} {total:5d} 行")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="h3-canvas 基线拆片")
    parser.add_argument("--split", action="store_true", help="一次性：单文件切成多片")
    parser.add_argument("--build", action="store_true", help="分片拼成 h3-canvas.js")
    parser.add_argument("--check", action="store_true", help="校验两者字节一致（门禁）")
    parser.add_argument("--list", action="store_true", help="列出分片与章节")
    args = parser.parse_args(argv)
    if args.split:
        return do_split()
    if args.build:
        return do_build()
    if args.check:
        return do_check()
    if args.list:
        return do_list()
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
