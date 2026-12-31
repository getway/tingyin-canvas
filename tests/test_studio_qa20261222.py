# -*- coding: utf-8 -*-
"""2026-12-22 QA 走查导演台 P0+P1 回归锁。

P0 首页大输入框三模式参数对齐；P1 错误不被重渲染抹掉、Skills 墙
失败态、移动底栏/阶段条滚动提示、状态虚报（空内容不标完成、
空项目同步不标完成）。存储 patch 到临时目录，不碰真实 data/。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import config, routes_studio_projects, studio_run, studio_store
from app.studio_store import StudioError

STUDIO_JS = (ROOT / "static/js/studio.js").read_text(encoding="utf-8")
STUDIO_CSS = (ROOT / "static/css/studio.css").read_text(encoding="utf-8")


class PromptBoxBodyTests(unittest.TestCase):
    """P0：参数名对齐默认模板契约，音频必须带参考音。"""

    def test_image_params_aspect_ratio_only(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "image", "prompt": "雨夜天台",
            "params": {"aspect_ratio": "9:16", "duration_seconds": 5}})
        self.assertEqual(body["model_id"], "builtin/qwen21-turbo-t2i")
        self.assertEqual(body["params"], {"aspect_ratio": "9:16"})
        self.assertNotIn("refs", body)

    def test_video_params_aspect_and_duration_seconds(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "video", "prompt": "少女回头",
            "params": {"aspect_ratio": "16:9", "duration_seconds": 10},
            "refs": {"images": ["/assets/input/a.png"]}})
        self.assertEqual(body["model_id"], "builtin/h3-full-single")
        self.assertEqual(body["params"], {"aspect_ratio": "16:9",
                                          "duration_seconds": 10})
        self.assertEqual(body["refs"], {"images": ["/assets/input/a.png"]})

    def test_legacy_aliases_translated_for_defaults(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "video", "prompt": "x",
            "params": {"aspect": "9:16", "duration": 5}})
        self.assertEqual(body["params"], {"aspect_ratio": "9:16",
                                          "duration_seconds": 5})

    def test_audio_requires_reference_audio(self):
        with self.assertRaises(StudioError) as ctx:
            routes_studio_projects.prompt_box_body({
                "mode": "audio", "prompt": "台词",
                "params": {"aspect_ratio": "16:9", "duration_seconds": 5}})
        self.assertIn("参考音频", str(ctx.exception))

    def test_audio_refs_bucket_and_no_aspect_params(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "audio", "prompt": "台词",
            "params": {"aspect": "16:9", "duration": 5},
            "refs": {"audios": ["/assets/input/voice.wav"]}})
        self.assertEqual(body["model_id"], "builtin/audio-voiceclone-qwen3")
        self.assertEqual(body["params"], {})
        self.assertEqual(body["refs"], {"audios": ["/assets/input/voice.wav"]})

    def test_legacy_list_refs_normalized_to_bucket(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "image", "prompt": "x",
            "refs": [{"url": "/assets/input/a.png"}, {"url": " "}]})
        self.assertEqual(body["refs"], {"images": ["/assets/input/a.png"]})

    def test_explicit_model_params_passthrough(self):
        body = routes_studio_projects.prompt_box_body({
            "mode": "image", "prompt": "x", "model_id": "custom/m",
            "params": {"aspect": "1:1", "seed": 7}})
        self.assertEqual(body["params"], {"aspect": "1:1", "seed": 7})


class StudioQaBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = patch.object(config, "DATA_DIR", Path(self.tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.project = studio_store.create_project(
            "测试剧", "idea", "一个外卖员发现订单来自未来")
        self.pid = self.project["id"]

    def confirm_locks(self):
        return studio_store.set_locks(self.pid, {
            "genre": "都市奇幻", "aspect": "9:16", "style": "韩系电影感",
            "model": "h3", "seam": "tail-frame", "duration_s": 60},
            confirm=True)


class StatusHonestyTests(StudioQaBase):
    """P1-4：空内容不标完成不放行；空项目同步不标完成。"""

    def test_clearing_script_save_does_not_mark_done(self):
        self.confirm_locks()
        studio_store.set_stage(self.pid, "script",
                               {"content": "## 场1", "status": "done"})
        project = studio_store.set_stage(
            self.pid, "script", {"content": "", "status": "done"})
        self.assertEqual(project["stages"]["script"]["status"], "empty")
        with self.assertRaises(StudioError) as ctx:
            studio_store.require_runnable(project, "asset")
        self.assertIn("剧本", str(ctx.exception))

    def test_done_status_without_output_does_not_open_gate(self):
        # 存量虚报数据：状态 done 但没产物，下游门仍拦
        project = self.confirm_locks()
        project["stages"]["script"] = {"status": "done", "content": "  ",
                                       "items": [], "error": ""}
        with self.assertRaises(StudioError):
            studio_store.require_runnable(project, "board")

    def test_sync_empty_project_keeps_stages_empty(self):
        canvas = {"id": "c1", "nodes": [], "connections": []}
        with patch.object(studio_run.canvas_store, "new_canvas",
                          lambda title="": canvas), \
             patch.object(studio_run.canvas_store, "load_canvas",
                          lambda cid: canvas), \
             patch.object(studio_run.canvas_store, "save_canvas",
                          lambda c: c):
            out = studio_run.sync_to_canvas(self.pid)
        self.assertEqual((out["asset_nodes"], out["board_nodes"]), (0, 0))
        project = studio_store.get_project(self.pid)
        self.assertEqual(project["stages"]["asset"]["status"], "empty")
        self.assertEqual(project["stages"]["board"]["status"], "empty")

    def test_sync_preserves_done_status_and_downstream(self):
        self.confirm_locks()
        studio_store.set_stage(self.pid, "asset", {
            "content": "x", "status": "done", "items": [
                {"id": "a1", "kind": "角色", "name": "林晚",
                 "prompt": "定妆图", "image_url": "", "node_id": ""}]})
        studio_store.set_stage(self.pid, "board", {
            "content": "x", "status": "done", "items": [
                {"id": "b1", "no": 1, "asset_names": ["林晚"],
                 "prompt": "p", "node_id": ""}]})
        studio_store.set_stage(self.pid, "qc",
                               {"content": "质检报告", "status": "done"})
        canvas = {"id": "c1", "nodes": [], "connections": []}
        with patch.object(studio_run.canvas_store, "new_canvas",
                          lambda title="": canvas), \
             patch.object(studio_run.canvas_store, "load_canvas",
                          lambda cid: canvas), \
             patch.object(studio_run.canvas_store, "save_canvas",
                          lambda c: c):
            studio_run.sync_to_canvas(self.pid)
        project = studio_store.get_project(self.pid)
        self.assertEqual(project["stages"]["asset"]["status"], "done")
        self.assertEqual(project["stages"]["board"]["status"], "done")
        self.assertEqual(project["stages"]["qc"]["status"], "done")


class FrontendStaticTests(unittest.TestCase):
    """前端可测逻辑的静态锁（与 e2e 静态断言同一口径）。"""

    def test_prompt_box_sends_contract_param_names(self):
        self.assertIn("params.aspect_ratio", STUDIO_JS)
        self.assertIn("params.duration_seconds", STUDIO_JS)
        self.assertIn("refs = { audios: [urls[0]] }", STUDIO_JS)
        self.assertNotIn("aspect: $('pbAspect')", STUDIO_JS)
        self.assertNotIn("duration: Number($('pbDuration')", STUDIO_JS)

    def test_run_error_survives_rerender(self):
        # 错误存 state，renderDetail 重渲染时带回，不被刷新抹掉
        self.assertIn("state.runError = errText(e)", STUDIO_JS)
        self.assertIn("esc(state.runError)", STUDIO_JS)
        run_call = STUDIO_JS.split("async function runCall")[1][:600]
        self.assertIn("showRunError(e)", run_call)
        self.assertNotIn("openProject(state.project.id)", run_call)

    def test_load_skills_failure_state_with_retry(self):
        load = STUDIO_JS.split("async function loadSkills")[1][:900]
        self.assertIn("catch (e)", load)
        self.assertIn("btnSkillsRetry", load)
        self.assertIn("Skills 读取失败", load)

    def test_save_stage_empty_not_done(self):
        # 合并 research 工作台后写法带 String()/||[] 兜底，语义不变：空内容不标 done
        self.assertIn("(String(content || '').trim() || (items || []).length) ? 'done' : 'empty'",
                      STUDIO_JS)

    def test_mobile_scroll_hints_and_launch(self):
        self.assertIn("bindScrollHint", STUDIO_JS)
        # research stepper 替代旧 .st-stages-wrap 阶段条，横滚提示改挂移动底栏（下一条断言）
        self.assertIn("body.st-page .shell > .side.has-overflow:not(.at-end)::after",
                      STUDIO_CSS)
        self.assertIn("body.st-page .shell > .side.has-overflow", STUDIO_CSS)
        self.assertIn("body.st-page .ga-launch::after{content:none}",
                      STUDIO_CSS)

    def test_bottom_bar_hint_binds_real_scroll_container(self):
        # 残留 P1：studio 的 .side-scroll 即 #appNav，曾被 mobile.css 的
        # display:contents 摊没，量到的 scrollWidth/clientWidth 恒 0。
        # 提示必须绑真滚动容器，且 mobile.css 运行时注入后要重量。
        html = (ROOT / "static/studio.html").read_text(encoding="utf-8")
        self.assertIn('<div class="side-scroll" id="appNav"></div>', html)
        mobile = (ROOT / "static/css/mobile.css").read_text(encoding="utf-8")
        self.assertIn(".shell > .side .side-scroll#appNav { display: flex; }",
                      mobile)
        bind = STUDIO_JS.split("function bindScrollHint")[1][:1600]
        self.assertIn("new ResizeObserver(refresh)", bind)
        self.assertIn("ro.observe(bar)", bind)
        self.assertIn("active.offsetLeft - bar.offsetLeft", bind)
        self.assertIn("bindScrollHint(sideScroll, side,", STUDIO_JS)


if __name__ == "__main__":
    unittest.main()
