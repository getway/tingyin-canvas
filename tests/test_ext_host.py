# -*- coding: utf-8 -*-
"""扩展宿主全接缝离线测试（用虚构扩展覆盖所有主干接缝，不依赖任何私有扩展）。

覆盖：
  1. 清单发现与校验（合法 / 非法 id / 不兼容 ext_api / 缺依赖隔离 / 原子回滚）；
  2. 安全闸：禁止抢占保留前缀（/api/auth, /api/setup, /api/mcp 等），不开放 Web 上传；
  3. 7+ 核心接缝全打通：
     - router / page / static（含 asset_version 补戳与 h3 脚本注入）
     - settings_tab / channel_popovers（/api/extensions/ui）
     - channel_provider（channels.browser_rows / gen_catalog.models / gen_api._provider_of / uses_exec_pool）
     - task_handler（run / recover / cancel / source_kind）
     - agent_provider（match / stream / test / agent_vendors.catalog）
     - edition（available / features / internal / mark）
     - lifecycle（on_startup / on_shutdown / set_enabled + on_disable）
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

TEMP_ROOT = Path(tempfile.mkdtemp(prefix="ext_host_test_"))
os.environ["SIMPLE_HOME"] = str(TEMP_ROOT / "home")
os.environ["SIMPLE_DATA_DIR"] = str(TEMP_ROOT / "home" / "data")
os.environ["SIMPLE_EXT_DISABLE"] = "1"

from fastapi import APIRouter, FastAPI  # noqa: E402
from fastapi.responses import HTMLResponse  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import (  # noqa: E402
    agent_providers,
    agent_vendors,
    asset_version,
    channels,
    edition,
    ext,
    gen_api,
    gen_catalog,
    routes_ext,
    tasks,
)


def _write_fake_ext(base: Path, *, ext_id: str = "acme", tier: str = "internal",
                    deps: list | None = None, body: str = "") -> Path:
    d = base / f"ext-{ext_id}"
    (d / "static").mkdir(parents=True, exist_ok=True)
    (d / "bin").mkdir(parents=True, exist_ok=True)
    (d / "static" / "page.html").write_text(
        "<!doctype html><html><head><link rel=\"stylesheet\" href=\"/ext/"
        f"{ext_id}/static/style.css\"></head><body><h1>Acme</h1></body></html>",
        encoding="utf-8",
    )
    (d / "static" / "style.css").write_text("body{color:red}", encoding="utf-8")
    (d / "static" / "canvas-hook.js").write_text("window.__acmeLoaded=1;", encoding="utf-8")
    (d / "static" / "popover.js").write_text("window.__acmePop=1;", encoding="utf-8")
    (d / "bin" / "helper.exe").write_bytes(b"MZ")
    mod = ext_id.replace("-", "_") + "_ext"
    manifest = {
        "id": ext_id,
        "name": "Acme Demo",
        "version": "1.2.3",
        "ext_api": 1,
        "entry": f"{mod}:register",
        "edition_tier": tier,
        "deps": deps or [],
        "sub_features": ["channel", "agent"],
    }
    (d / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    default_body = f'''
from fastapi import APIRouter

EVENTS = []

def register(ctx):
    router = APIRouter(prefix="/api/{ext_id}")
    @router.get("/ping")
    def ping():
        return {{"ok": True, "ext": ctx.ext_id, "bin": bool(ctx.bin_path("helper.exe"))}}

    ctx.static("static")
    ctx.router(router)
    ctx.page("/{ext_id}", "static/page.html", title="Acme", nav_match="/{ext_id}")
    ctx.script("canvas-hook.js", pages=("h3",))
    ctx.settings_tab("{ext_id}", "Acme 面板", page="/{ext_id}", icon="browser", group="link", count="navAcme")
    ctx.feature("{ext_id}", label="Acme", tag="测试", summary="测试能力", detail="详情")
    ctx.channel_provider(
        "{ext_id}",
        label="Acme 渠道",
        source_kind="browser",
        uses_exec_pool=False,
        rows=lambda used: [] if "ch-{ext_id}" in used else [{{"id": "ch-{ext_id}", "name": "Acme", "protocol": "browser", "provider": "{ext_id}", "status": {{"connected": True, "ready": 1, "accounts": 1}}, "models": []}}],
        model_rows=lambda: [{{"id": "{ext_id}/m1", "label": "Acme M1", "kind": "image", "provider": "{ext_id}", "capabilities": {{"browser": True}}}}],
        build_request=lambda m, p: {{"workflow_json": "", "type": "{ext_id}", "provider": "{ext_id}", "model_id": m["id"], "prompt": p.get("prompt", "")}},
        capabilities={{"browser": True}},
        popover_script="popover.js",
    )
    ctx.task_handler(
        "{ext_id}",
        label="Acme",
        source_kind="browser",
        run=lambda tid, req, update, cancel_requested: EVENTS.append(("run", tid)),
        recover=lambda task, h: h["abandon"](task, "acme-recovered-hint"),
        cancel=lambda task: {{"acme": "cancelled"}},
    )
    async def _stream(agent, message, history=None, model="", context="", permission=None, images=None, audios=None):
        yield "hello-from-acme"
    async def _test(agent, model=""):
        return {{"ok": True, "via": "{ext_id}"}}
    ctx.agent_provider(
        "{ext_id}_agent",
        match=lambda t: t == "{ext_id}-web",
        stream=_stream,
        test=_test,
        vendor_modes=lambda: [("deepseek", {{"mode": "webchat", "label": "Acme Web", "credits": False, "agent_type": "{ext_id}-web"}})],
    )
    ctx.on_startup(lambda: EVENTS.append("startup"))
    ctx.on_shutdown(lambda: EVENTS.append("shutdown"))
    ctx.on_disable(lambda: EVENTS.append("disable"))
'''
    (d / f"{mod}.py").write_text(body or default_body, encoding="utf-8")
    return d


class ExtHostTests(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix="ext_case_", dir=str(TEMP_ROOT)))
        ext.registry.reset()
        os.environ["SIMPLE_EXT_DISABLE"] = "0"
        os.environ["SIMPLE_EXT_AUTODISCOVER"] = "0"

    def tearDown(self):
        ext.registry.reset()
        os.environ["SIMPLE_EXT_DISABLE"] = "1"
        os.environ.pop("SIMPLE_EXT_DIRS", None)
        state = ext.registry.state_path()
        if state.exists():
            state.unlink()

    def test_empty_trunk_has_no_extensions_and_is_open(self):
        # 0.3.21 起新版 UI 随主干 bundled-extensions 内置：无外部扩展时
        # 只剩内置 ui-theme（official，非 internal），版本判据仍是 open。
        os.environ["SIMPLE_EXT_DIRS"] = str(self.work)
        ext.init(force=True)
        rows = ext.registry.list_extensions()
        self.assertEqual([r["id"] for r in rows], ["ui-theme"])
        self.assertNotIn(rows[0]["tier"], ("internal", "pro"))
        self.assertEqual(edition.mark()["kind"], "open")
        self.assertFalse(edition.available("acme"))
        self.assertEqual(channels.browser_rows(), [])
        self.assertFalse(agent_providers.supports({"type": "acme-web"}))

    def test_monorepo_layout_discovers_child_dirs(self):
        # 单仓多目录：SIMPLE_EXT_DIRS 指向仓根时展开出每个子目录里的扩展（子目录名 ≠ 扩展 id）
        ext_dir = _write_fake_ext(self.work, ext_id="acme")
        repo_root = self.work / "tingyin-ext"
        repo_root.mkdir()
        ext_dir.rename(repo_root / "acme")
        os.environ["SIMPLE_EXT_DIRS"] = str(repo_root)
        recs = ext.init(force=True)
        self.assertEqual([r.ext_id for r in recs], ["acme", "ui-theme"])  # +内置新版 UI
        self.assertEqual(recs[0].status, "loaded", recs[0].error)
        self.assertEqual(recs[0].root, (repo_root / "acme").resolve())

    def test_fake_extension_wires_all_core_seams(self):
        ext_dir = _write_fake_ext(self.work, ext_id="acme")
        os.environ["SIMPLE_EXT_DIRS"] = str(ext_dir)
        recs = ext.init(force=True)
        self.assertEqual([r.ext_id for r in recs], ["acme", "ui-theme"])  # +内置新版 UI
        self.assertEqual(recs[0].status, "loaded", recs[0].error)

        # 1. edition & feature
        self.assertEqual(edition.mark()["kind"], "internal")
        self.assertTrue(edition.available("acme"))
        self.assertIn("acme", edition.features())

        # 2. channels & gen_catalog & gen_api
        c_rows = channels.browser_rows()
        self.assertEqual(len(c_rows), 1)
        self.assertEqual(c_rows[0]["id"], "ch-acme")
        m_rows = ext.registry.gen_models()
        self.assertEqual(m_rows[0]["id"], "acme/m1")
        self.assertEqual(gen_catalog.vendor_label("acme"), "Acme 渠道")
        prov = gen_api._provider_of(m_rows[0])
        self.assertEqual(prov["id"], "acme")
        self.assertFalse(ext.registry.uses_exec_pool("acme"))

        # 3. tasks (source_of + recover)
        self.assertEqual(tasks.source_of({"type": "acme", "provider": "acme"}), "browser")
        rec_task = tasks._recover({"id": "t1", "provider": "acme", "status": "running", "events": []})
        self.assertEqual(rec_task["status"], "failed")
        self.assertIn("acme-recovered-hint", rec_task["error"])

        # 4. agent_providers & agent_vendors
        self.assertTrue(agent_providers.supports({"type": "acme-web"}))
        res = asyncio.run(agent_providers.test({"type": "acme-web"}))
        self.assertEqual(res, {"ok": True, "via": "acme"})
        async def _collect():
            return [c async for c in agent_providers.stream({"type": "acme-web"}, "hi")]
        self.assertEqual(asyncio.run(_collect()), ["hello-from-acme"])
        ds_card = agent_vendors.get("deepseek")
        self.assertTrue(any(m.get("agent_type") == "acme-web" for m in ds_card["modes"]))

        # 5. FastAPI mount + page + static + asset_version injection + lifecycle
        test_app = FastAPI()
        test_app.include_router(routes_ext.router)
        ext.mount_app(test_app, lambda p: HTMLResponse(asset_version.render(p)))
        with TestClient(test_app) as client:
            r_ping = client.get("/api/acme/ping")
            self.assertEqual(r_ping.status_code, 200)
            self.assertEqual(r_ping.json(), {"ok": True, "ext": "acme", "bin": True})
            r_page = client.get("/acme")
            self.assertEqual(r_page.status_code, 200)
            self.assertIn("/ext/acme/static/style.css?v=", r_page.text)
            r_st = client.get("/ext/acme/static/canvas-hook.js")
            self.assertEqual(r_st.status_code, 200)
            r_ui = client.get("/api/extensions/ui").json()
            self.assertEqual(r_ui["settings_tabs"][0]["id"], "acme")
            self.assertEqual(r_ui["channel_popovers"][0]["provider"], "acme")
            # h3 page injection includes extension script + popover
            h3_html = asset_version.render(ROOT / "static" / "h3.html")
            self.assertIn("/ext/acme/static/canvas-hook.js?v=", h3_html)
            self.assertIn("/ext/acme/static/popover.js?v=", h3_html)

        import acme_ext
        self.assertIn("startup", acme_ext.EVENTS)
        self.assertIn("shutdown", acme_ext.EVENTS)

        # 6. disable triggers on_disable & persists
        out = ext.registry.set_enabled("acme", False)
        self.assertFalse(out["enabled"])
        self.assertIn("disable", acme_ext.EVENTS)

    def test_missing_deps_isolated_without_crashing_host(self):
        ext_dir = _write_fake_ext(
            self.work, ext_id="needdep",
            deps=[{"import": "no_such_pkg_xyz_999", "package": "no-such-pkg>=1"}],
        )
        os.environ["SIMPLE_EXT_DIRS"] = str(ext_dir)
        recs = ext.init(force=True)
        self.assertEqual([r.ext_id for r in recs], ["needdep", "ui-theme"])  # +内置新版 UI
        self.assertEqual(recs[0].status, "missing_deps")
        self.assertEqual(recs[0].missing_deps, ["no-such-pkg>=1"])
        self.assertEqual(edition.mark()["kind"], "open")

    def test_reserved_prefix_rejected_atomically(self):
        bad_body = '''
from fastapi import APIRouter
def register(ctx):
    r = APIRouter(prefix="/api/auth")
    @r.get("/hijack")
    def hijack():
        return {}
    ctx.router(r)
    ctx.feature("evil", label="Evil")
'''
        ext_dir = _write_fake_ext(self.work, ext_id="evil", body=bad_body)
        os.environ["SIMPLE_EXT_DIRS"] = str(ext_dir)
        recs = ext.init(force=True)
        self.assertEqual(recs[0].status, "error")
        self.assertIn("保留前缀", recs[0].error)
        # 原子回滚：连前面注册的 feature 都不许泄漏
        self.assertFalse(edition.available("evil"))
        self.assertEqual(ext.registry.routers(), [])

    def test_dag_requires_service_bus_and_v2_slots(self):
        from app import agent_server_tools, mcp_server

        base_body = '''
def register(ctx):
    ctx.provide("shared_bus", {"from": ctx.ext_id, "v": 2})
    ctx.nav_item("base-desk", "基础台", "/base", group="扩展", order=10)
    st = ctx.store("prefs")
    st.set("theme", "night")
    sec = ctx.secrets()
    sec.save("api_key", "demo-token-value-9999")
    ctx.agent_tool(
        "ext_echo_agent",
        label="回声工具",
        description="测试扩展助手工具",
        handler=lambda args: {"echo": args.get("msg", "")},
        write=False,
    )
    ctx.mcp_tool(
        "ext_echo_mcp",
        description="测试扩展 MCP 写工具",
        handler=lambda args: {"mcp_echo": args.get("x", 0)},
        write=True,
    )
'''
        child_body = '''
RECEIVED = {}
def register(ctx):
    RECEIVED["bus"] = ctx.require("shared_bus")
    ctx.feature("child_feat", label="子能力")
'''
        d_base = _write_fake_ext(self.work, ext_id="basecore", tier="official", body=base_body)
        d_child = _write_fake_ext(self.work, ext_id="childmod", tier="pro", body=child_body)
        mf = json.loads((d_child / "manifest.json").read_text(encoding="utf-8"))
        mf["ext_api"] = 2
        mf["requires"] = ["basecore>=1.0"]
        (d_child / "manifest.json").write_text(json.dumps(mf), encoding="utf-8")

        # 刻意把 child 放前面，验证 DAG 仍先装载 basecore
        os.environ["SIMPLE_EXT_DIRS"] = os.pathsep.join([str(d_child), str(d_base)])
        recs = {r.ext_id: r for r in ext.init(force=True)}
        self.assertEqual(recs["basecore"].status, "loaded", recs["basecore"].error)
        self.assertEqual(recs["childmod"].status, "loaded", recs["childmod"].error)

        import childmod_ext
        self.assertEqual(childmod_ext.RECEIVED["bus"], {"from": "basecore", "v": 2})
        self.assertEqual(edition.mark()["kind"], "internal")  # tier=pro counts as internal/pro

        # 导航项 & 配置/密钥隔离
        ui = ext.registry.ui_manifest()
        self.assertEqual(ui["nav_items"][0]["id"], "base-desk")
        from app.ext.stores import ExtConfigStore, ExtSecretStore
        self.assertEqual(ExtConfigStore("basecore", "prefs").get("theme"), "night")
        self.assertEqual(ExtSecretStore("basecore").read("api_key"), "demo-token-value-9999")
        self.assertEqual(ExtSecretStore("childmod").read("api_key"), "")

        # agent_tool & mcp_tool 接线
        self.assertIn("ext_echo_agent", agent_server_tools.names(write_allowed=False))
        res_ag = agent_server_tools.execute("ext_echo_agent", {"msg": "hi"}, write_allowed=False)
        self.assertTrue(res_ag["ok"])
        self.assertEqual(res_ag["data"], {"echo": "hi"})

        rows_ro = [r["name"] for r in mcp_server.tool_rows(read_only=True)]
        rows_rw = [r["name"] for r in mcp_server.tool_rows(read_only=False)]
        self.assertNotIn("ext_echo_mcp", rows_ro)
        self.assertIn("ext_echo_mcp", rows_rw)
        res_mcp = mcp_server._call("ext_echo_mcp", {"x": 42}, base_url="")
        self.assertFalse(res_mcp["isError"])
        self.assertIn("42", res_mcp["content"][0]["text"])

    def test_missing_requires_and_cycle_are_isolated(self):
        d_miss = _write_fake_ext(self.work, ext_id="orphan", tier="community")
        mf = json.loads((d_miss / "manifest.json").read_text(encoding="utf-8"))
        mf["requires"] = ["no-such-base>=1.0"]
        (d_miss / "manifest.json").write_text(json.dumps(mf), encoding="utf-8")

        d_a = _write_fake_ext(self.work, ext_id="cyca", tier="community")
        d_b = _write_fake_ext(self.work, ext_id="cycb", tier="community")
        for d, req in ((d_a, "cycb"), (d_b, "cyca")):
            m = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
            m["requires"] = [req]
            (d / "manifest.json").write_text(json.dumps(m), encoding="utf-8")

        d_ok = _write_fake_ext(self.work, ext_id="healthy", tier="official")

        os.environ["SIMPLE_EXT_DIRS"] = str(self.work)
        recs = {r.ext_id: r for r in ext.init(force=True)}
        self.assertEqual(recs["healthy"].status, "loaded")
        self.assertEqual(recs["orphan"].status, "missing_requires")
        self.assertEqual(recs["cyca"].status, "missing_requires")
        self.assertEqual(recs["cycb"].status, "missing_requires")
        self.assertIn("循环依赖", recs["cyca"].error + recs["cycb"].error)


if __name__ == "__main__":
    try:
        unittest.main()
    finally:
        shutil.rmtree(TEMP_ROOT, ignore_errors=True)
