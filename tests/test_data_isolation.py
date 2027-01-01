# -*- coding: utf-8 -*-
"""数据隔离门禁：测试脚本只许写临时数据根，绝不碰用户机器上的真实配置。

为什么单独一个文件
------------------
2026-12-12 真实事故：`SIMPLE_HOME` 在用户机器上**本来就是设好的**（桌面版指向
`%LOCALAPPDATA%\\tingyin-canvas`），但几个测试脚本写的是「没设才设临时目录」——
在那台机器上等于没隔离。跑一次门禁，`exec_pool.save()` 就把夹具端点写进了用户的
执行端池子：

    ep-a  → http://127.0.0.1:8188
    ep-b  → http://127.0.0.1:8189
    ep-off→ http://127.0.0.1:9999（停用）

用户的「仙宫云1」（`https://72m788qnw0t9dd4t-8188.container.x-gpu.com`）被顶掉，
蒙版工作室的执行渠道下拉只剩本机，局部重绘全打到没开的 8188：
`上传到 ComfyUI (http://127.0.0.1:8188) 失败: {WinError 10061}`。用户看到的
现象是「怎么都是本机的」，而代码里没有任何一处是这么写的 —— 是测试改了他的配置。

两条规矩，一条查写法、一条查后果
--------------------------------
① 不许出现 `environ.get(` + SIMPLE_HOME 这种条件隔离（写成拼接的正则，免得把
   本文件的说明文字算成违规）；
② 会调 `exec_pool.save(` / `channels.save(` 的脚本，必须显式把 `SIMPLE_DATA_DIR`
   指到临时目录 —— 光换 HOME 不够，`DATA_DIR` 是可以被单独覆盖的。

跑法：`python tests\\test_data_isolation.py`（秒级、离线、不写盘）；主门禁 e2e 里
另有一条 c294 直接调 `problems()`，所以它不会只在这个文件里被记得。
"""
from __future__ import annotations

import os
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 本文件自己也守这条规矩：无条件换临时根（它不 import app，换不换都不写盘，但别留坏例子）。
_HOME = tempfile.mkdtemp(prefix="libtvs-isolation-")
os.environ["SIMPLE_HOME"] = _HOME
os.environ["SIMPLE_DATA_DIR"] = str(Path(_HOME) / "data")

TESTS_DIR = ROOT / "tests"
# 拆成两段拼：本文件的说明里就写着这串字面量，不拆会把门禁自己算成违规。
_COND_HOME = re.compile(r"os\.environ\.get\(\s*[\"']SIMPLE_" + r"HOME[\"']\s*\)")
_WRITES_CONFIG = ("exec_pool.save(", "channels.save(")


def _scripts() -> list[Path]:
    return sorted(TESTS_DIR.glob("test_*.py"))


def problems() -> list[str]:
    """违规清单：空 = 通过。给 unittest 与 e2e 共用，别在两处各写一套判定。"""
    out: list[str] = []
    for path in _scripts():
        text = path.read_text(encoding="utf-8", errors="replace")
        if _COND_HOME.search(text):
            out.append("%s：按「没设才设临时根」隔离，在用户机器上等于没隔离" % path.name)
        if any(token in text for token in _WRITES_CONFIG) and "SIMPLE_DATA_DIR" not in text:
            out.append("%s：会写执行端/渠道配置，却没有显式把 SIMPLE_DATA_DIR 指到临时目录"
                       % path.name)
    return out


class DataIsolationTests(unittest.TestCase):
    def test_every_test_script_is_isolated(self):
        bad = problems()
        self.assertEqual(bad, [], "测试会写用户数据：\n  " + "\n  ".join(bad))

    def test_scan_actually_sees_scripts(self):
        """扫描口径别悄悄失效：至少得看到几十个脚本，且已知的两个写入者都在。"""
        names = {p.name for p in _scripts()}
        self.assertGreaterEqual(len(names), 20, "tests 目录扫描口径变了")
        self.assertIn("test_gen_upload_target.py", names)
        # test_core.py 只在公开统一分支树里（>1MB 连接器推不了），dev 树不强制


if __name__ == "__main__":
    unittest.main(verbosity=2)
