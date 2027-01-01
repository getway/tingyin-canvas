# -*- coding: utf-8 -*-
"""前端重复实现与体量门禁自身的用例（标准库，离线，秒级）。

锁三件事：
  ① 计数口径：`function api(` 算一处、`window.X =` 算一处；模块行数按 splitlines，
     函数行数按 `end_lineno - lineno`，类里的方法带类名。
  ② 仓库现状必须过两道门禁（`frontend_audit --check` / `size_audit --check`）。
  ③ 门禁真的会红：拿临时目录里「多抄一份 api()」「新模块 401 行」各试一遍。

运行：python -m unittest tests.test_code_health
"""
from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name + "_under_test", ROOT / "scripts" / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


FRONTEND = _load("frontend_audit")
SIZE = _load("size_audit")


class RepoGateTests(unittest.TestCase):
    def test_repo_passes_frontend_gate(self):
        self.assertEqual(FRONTEND.compare(FRONTEND.measure(), FRONTEND.load_baseline()), [])

    def test_repo_passes_size_gate(self):
        self.assertEqual(SIZE.compare(SIZE.measure(), SIZE.load_baseline()), [])

    def test_baselines_exist_and_are_not_empty(self):
        front = FRONTEND.load_baseline()
        self.assertTrue(front.get("files"), "前端基线没写")
        self.assertEqual(set(front.get("totals") or {}), {"api", "toast", "esc", "window"})
        self.assertTrue(SIZE.load_baseline().get("modules"), "体量基线没写")


class FrontendModelTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="frontend_audit_test_"))
        self._old = FRONTEND.JS_DIR
        FRONTEND.JS_DIR = self.tmp

    def tearDown(self) -> None:
        FRONTEND.JS_DIR = self._old
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, name: str, text: str) -> None:
        (self.tmp / name).write_text(text, encoding="utf-8")

    def test_counts_definitions_and_globals(self):
        self.write("a.js", "function api(u){}\nfunction toast(m){}\nwindow.__a = 1;\n")
        self.write("b.js", "const x = 1;\nfunction api(p, m){}\nfunction esc(s){ return s; }\n")
        self.write("c.js", "import {x} from './x.js';\nexport function api(){}\n")
        now = FRONTEND.measure()
        self.assertEqual(now["totals"], {"api": 3, "toast": 1, "esc": 1, "window": 1})
        self.assertEqual(now["api_files"], ["a.js", "b.js", "c.js"])
        self.assertEqual(now["esc_files"], ["b.js"])
        self.assertEqual(now["aliases"], {"api": 0, "toast": 0, "esc": 0})
        self.assertEqual(now["esm_files"], 1)

    def test_alias_to_lib_is_not_an_implementation(self):
        self.write("alias.js", "async function api(path, method, body) { return window.TingyinAPI.json(path, method, body); }\n")
        self.write("esc.js", "function esc(s) { return window.TingyinDOM.esc(s); }\n")
        self.write("bad.js", "function api(u) { return window.TingyinAPI.nope(u); }\n")
        now = FRONTEND.measure()
        self.assertEqual(now["totals"]["api"], 0)
        self.assertEqual(now["totals"]["esc"], 0)
        self.assertEqual(now["api_files"], [])
        self.assertEqual(now["aliases"], {"api": 2, "toast": 0, "esc": 1})
        self.assertEqual(now["bad_aliases"], ["bad.js → TingyinAPI.nope"])
        problems = FRONTEND.compare(now, {"totals": {"api": 0, "toast": 0, "esc": 0, "window": 0},
                                          "api_files": []})
        self.assertTrue(any("nope" in line for line in problems), problems)

    def test_new_api_file_is_flagged(self):
        self.write("old.js", "function api(u){}\n")
        base = {"totals": {"api": 1, "toast": 0, "esc": 0, "window": 0}, "api_files": ["old.js"]}
        self.assertEqual(FRONTEND.compare(FRONTEND.measure(), base), [])
        self.write("new.js", "function api(u){}\n")
        problems = FRONTEND.compare(FRONTEND.measure(), base)
        self.assertTrue(any("new.js" in line for line in problems), problems)
        self.assertTrue(any("api 从 1 处涨到 2 处" in line for line in problems), problems)


class SizeModelTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="size_audit_test_"))
        (self.tmp / "app").mkdir()
        self._old = (SIZE.ROOT, SIZE.APP)
        SIZE.ROOT, SIZE.APP = self.tmp, self.tmp / "app"

    def tearDown(self) -> None:
        SIZE.ROOT, SIZE.APP = self._old
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, rel: str, text: str) -> None:
        path = self.tmp / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def test_counts_modules_and_methods(self):
        self.write("app/small.py", "def f():\n    return 1\n")
        self.write("app/big.py", "x = 1\n" * 401)                       # 模块超 400 行
        self.write("app/methods.py", "class K:\n    def m(self):\n" + "        x = 1\n" * 70)
        self.write("app/long.py", "def g():\n" + "    y = 2\n" * 70)
        now = SIZE.measure()
        self.assertIn("app/big.py", now["modules"])
        self.assertIn("app/methods.py:K.m", now["functions"])
        self.assertIn("app/long.py:g", now["functions"])
        self.assertNotIn("app/small.py", now["modules"])

    def test_new_offender_and_growth_are_flagged(self):
        self.write("app/a.py", "def f():\n" + "    y = 2\n" * 70)
        base = {"modules": {}, "functions": {"app/a.py:f": 71}}
        self.assertEqual(SIZE.compare(SIZE.measure(), base), [])
        self.write("app/a.py", "def f():\n" + "    y = 2\n" * 90)
        self.assertTrue(any("涨到" in line for line in SIZE.compare(SIZE.measure(), base)))
        self.write("app/b.py", "x = 1\n" * 401)
        self.assertTrue(any("新模块 app/b.py" in line for line in SIZE.compare(SIZE.measure(), base)))


class LibApiTests(unittest.TestCase):
    """static/js/lib/api.js 的行为：真在 Node 里跑一遍（node --check 只管语法）。"""

    def setUp(self) -> None:
        if shutil.which("node") is None:
            self.skipTest("没有 node")
        self.lib = (ROOT / "static" / "js" / "lib" / "api.js").read_text(encoding="utf-8")

    def run_node(self, body: str) -> str:
        prelude = (
            "const assert = require('node:assert');"
            "globalThis.window = {};"
            "let next = null;"
            "globalThis.fetch = async (url, opt) => next;"
        )
        script = prelude + self.lib + "\n(async () => {\n" + body + "\n})().catch(e => { console.error(e); process.exit(1); });"
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_exports(self):
        out = self.run_node("console.log(Object.keys(window.TingyinAPI).sort().join(','));")
        self.assertEqual(out.strip(), ",".join([
            "get", "getDetail", "getNoStore", "getRich", "json", "jsonAccept", "jsonDetail",
            "jsonForm", "jsonOpts", "jsonStrict", "jsonWizard", "postJson", "soft", "softRaw",
            "strict"]))

    def test_json_success_and_errors(self):
        out = self.run_node("""
            const api = window.TingyinAPI;
            next = { ok: true, status: 200, text: async () => '{"a":1}' };
            assert.deepStrictEqual(await api.json('/x', 'POST', {b: 2}), {a: 1});
            next = { ok: false, status: 409, text: async () => '{"detail":"冲突"}' };
            await assert.rejects(() => api.json('/x'), /冲突/);
            next = { ok: false, status: 500, text: async () => '' };
            await assert.rejects(() => api.json('/x'), /HTTP 500/);
            console.log('ok');
        """)
        self.assertEqual(out.strip(), "ok")

    def test_soft_never_throws(self):
        out = self.run_node("""
            const api = window.TingyinAPI;
            next = { ok: true, json: async () => ({n: 1}) };
            assert.deepStrictEqual(await api.soft('/x'), {n: 1});
            next = { ok: false, json: async () => ({}) };
            assert.strictEqual(await api.soft('/x'), null);
            next = null;
            globalThis.fetch = async () => { throw new Error('boom'); };
            assert.strictEqual(await api.soft('/x'), null);
            console.log('ok');
        """)
        self.assertEqual(out.strip(), "ok")

    def test_get_and_get_detail_error_shapes(self):
        out = self.run_node("""
            const api = window.TingyinAPI;
            next = { ok: true, status: 200, json: async () => ({a: 1}) };
            assert.deepStrictEqual(await api.get('/x'), {a: 1});
            next = { ok: false, status: 404, json: async () => ({detail: {message: '没有这台'}}) };
            await assert.rejects(() => api.get('/x'), /请求失败（404）/);
            await assert.rejects(() => api.getDetail('/x'), /没有这台/);
            next = { ok: false, status: 400, json: async () => ({detail: '直说的错'}) };
            await assert.rejects(() => api.get('/x'), /直说的错/);
            next = { ok: true, status: 200, json: async () => { throw new Error('空响应'); } };
            assert.deepStrictEqual(await api.get('/x'), {});
            console.log('ok');
        """)
        self.assertEqual(out.strip(), "ok")


class DomLibTests(unittest.TestCase):
    """static/js/lib/dom.js 的行为：真在 Node 里跑一遍。"""

    def setUp(self) -> None:
        if shutil.which("node") is None:
            self.skipTest("没有 node")
        self.lib = (ROOT / "static" / "js" / "lib" / "dom.js").read_text(encoding="utf-8")

    def run_node(self, body: str) -> str:
        script = ("const assert = require('node:assert');globalThis.window = {};" + self.lib
                  + "\n" + body)
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_exports(self):
        out = self.run_node("console.log(Object.keys(window.TingyinDOM).sort().join(','));")
        self.assertEqual(out.strip(), "esc,escNoQuote,toast")  # toast 已收敛进 TingyinDOM

    def test_escape_outputs(self):
        out = self.run_node("""
            const dom = window.TingyinDOM;
            assert.strictEqual(dom.esc(null), '');
            assert.strictEqual(dom.esc(undefined), '');
            assert.strictEqual(dom.esc(0), '0');
            assert.strictEqual(dom.esc('a&b<c>d"e\\'f'), 'a&amp;b&lt;c&gt;d&quot;e&#39;f');
            assert.strictEqual(dom.esc('&amp;'), '&amp;amp;');
            assert.strictEqual(dom.escNoQuote('a&b<c>d"e\\'f'), 'a&amp;b&lt;c&gt;d&quot;e\\'f');
            assert.strictEqual(dom.esc('中文 <b>'), '中文 &lt;b&gt;');
            console.log('ok');
        """)
        self.assertEqual(out.strip(), "ok")


class LibApiGoldenTests(unittest.TestCase):
    """lib/api.js 各出口的行为基线：与迁移前各页面脚本里的原始实现逐项一致。

    基线在 `tests/fixtures/api_lib_expect.json`（由 `tests/fixtures/api_lib_runner.js` 跑出来，
    不是手写的）：每个出口 × 每组入参 × 9 个场景，比返回值、抛错、fetch 调用参数。
    """

    def setUp(self) -> None:
        if shutil.which("node") is None:
            self.skipTest("没有 node")

    def test_exports_match_baseline(self):
        lib = (ROOT / "static" / "js" / "lib" / "api.js").read_text(encoding="utf-8")
        expect = json.loads((ROOT / "tests" / "fixtures" / "api_lib_expect.json").read_text(encoding="utf-8"))
        args = {}
        for export, rows in expect["exports"].items():
            # 基线按「每组入参 × 9 个场景」排；每组以第一个场景开头，据此还原入参序列
            # （重复的入参也要保留，否则行数对不上）。
            tuples = []
            for row in rows:
                if not tuples or row["scenario"] == rows[0]["scenario"]:
                    tuples.append(row["args"])
            args[export] = tuples
        payload = json.dumps({"lib": lib, "exports": sorted(expect["exports"]), "args": args},
                             ensure_ascii=False)
        proc = subprocess.run(["node", str(ROOT / "tests" / "fixtures" / "api_lib_runner.js"), payload],
                              capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        got = json.loads(proc.stdout)
        for export, rows in expect["exports"].items():
            self.assertEqual(got[export], rows, f"{export} 的行为与迁移前不一致")

    def test_every_export_is_covered(self):
        expect = json.loads((ROOT / "tests" / "fixtures" / "api_lib_expect.json").read_text(encoding="utf-8"))
        exported = set(FRONTEND.lib_exports().get("TingyinAPI") or ())
        # json / soft 是更早一批迁移的，行为由 LibApiTests 直接断言
        self.assertEqual(exported - set(expect["exports"]), {"json", "soft"})


class AssetVersionTests(unittest.TestCase):
    def test_libs_are_injected_right_after_head(self):
        from app import asset_version

        with tempfile.TemporaryDirectory(prefix="asset_version_test_") as tmp:
            page = Path(tmp) / "p.html"
            page.write_text("<html><head><title>t</title></head><body>"
                            "<script src=\"/static/js/model-app.js\"></script></body></html>",
                            encoding="utf-8")
            html = asset_version.render(page)
        page_script = html.index("/static/js/model-app.js")
        for name in ("lib/api.js", "lib/dom.js"):
            tag = html.index('src="/static/js/' + name)
            self.assertLess(tag, page_script, name + " 必须早于页面脚本")
            self.assertIn("?v=", html[tag:tag + 60], "注入的引用也要带统一版本戳")


if __name__ == "__main__":
    unittest.main(verbosity=2)
