"""画布核心交互优化（任务 2/3/5/6/9/19/21/22）的离线验收。

口径：
- 2 撤销快照纳入 settings.canvasGroups，载入时种基线快照（首个动作可撤销）；
- 3 节点拖动 4px 阈值，阈值内算点击；19 拖动吸附边/中心 + 参考线，Alt 禁用，
  多选批量拖动不吸附（防整组相对位置被扯歪）；
- 5 连线命中宽按缩放补偿，屏幕恒定约 12px（--wf-hit-w）；
- 6 删连线（双击/右键/Delete 同一入口）带 6 秒撤销 toast，恢复原连线；
- 9 新节点落点避让（freeSpotAt 单一实现，基线新建/上传/粘贴 + node-ux 导入共用）；
- 21 拖线目标端口高亮 + 可连接性提示（兼容/不兼容+原因），松手空白新建菜单
  每项真连上；资产桥拖线同步补不兼容红框与原因提示；
- 22 框选实时高亮已在 canvas-multi-select.js（msel-preview），本任务只报告不改，
  这里只锁它还在。
行为用 Node 探针从分片里抽纯函数真跑；DOM 交互落点用静态断言锁住。
"""
import pathlib
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


class CanvasCoreStaticTests(unittest.TestCase):
    def test_drag_threshold_and_snap_wiring(self):
        src = read("static/js/h3-canvas/07-layout-interaction.js")
        self.assertIn("const DRAG_THRESHOLD_PX = 4;", src)
        self.assertIn("Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < DRAG_THRESHOLD_PX", src)
        # 吸附：Alt 禁用、多选不吸附、参考线绘制与清理齐全
        self.assertIn("if (e.altKey || drag.multi)", src)
        self.assertIn("paintSnapGuides(snapped.gx, snapped.gy)", src)
        self.assertGreaterEqual(src.count("hideSnapGuides()"), 3)

    def test_wire_hit_width_compensated_by_zoom(self):
        apply_view = read("static/js/h3-canvas/03-shot-history.js")
        self.assertIn("--wf-hit-w", apply_view)
        self.assertIn("clamp(12 / Math.max(v.s, 0.01), 14, 500)", apply_view)
        wires = read("static/js/h3-canvas/04-left-menu.js")
        self.assertIn("hit.style.strokeWidth = 'var(--wf-hit-w, 14px)'", wires)

    def test_remove_connection_offers_undo(self):
        src = read("static/js/h3-canvas/07-layout-interaction.js")
        self.assertIn("function toastUndo(msg, onUndo)", src)
        self.assertIn("toastUndo('已删除连线'", src)
        self.assertIn("state.connections.splice(Math.min(idx, state.connections.length), 0, conn)", src)
        # 双击仍走同一入口（现在可撤销，不再是无提示直删）
        self.assertIn("if (wireHit) { removeConnection(wireHit.dataset.wire); return; }", src)

    def test_wire_drag_compat_hint_and_blank_menu_connects(self):
        src = read("static/js/h3-canvas/07-layout-interaction.js")
        self.assertIn("function connectReason(from, to)", src)
        self.assertIn("paintWireHover(hoverId, from, to, dragWire.reverse", src)
        self.assertIn("'.h3-port.out' : '.h3-port.in'", src)
        menu = read("static/js/h3-canvas/08-context-undo.js")
        # 空白新建每一项都真连上（正/反向），不再有只建不连的孤节点
        self.assertIn("if (wire.reverse) connect(n.id, wire.from);", menu)
        self.assertIn("else connect(wire.from, n.id);", menu)
        self.assertNotIn("{ label: '新建视频片段', onClick: () => addVideoNodeAt(p.x, p.y) }", menu)
        self.assertNotIn("{ label: '新建提示词节点', onClick: () => addPromptNodeAt(p.x, p.y) }", menu)

    def test_bridge_drag_shows_incompatible_reason(self):
        src = read("static/js/canvas-asset-bridge.js")
        self.assertIn("setConnectHover(t.ok ? t.id : '', badId)", src)
        self.assertIn("t.reason + '，松手不会连接 · Esc 取消'", src)
        self.assertIn("松手在空白处新建并连接", src)

    def test_new_node_placement_avoids_overlap_everywhere(self):
        new_node = read("static/js/h3-canvas/12-new-node.js")
        self.assertIn("function freeSpotAt(x, y, w, h)", new_node)
        # 五个新建入口都过避让
        self.assertGreaterEqual(new_node.count("const spot = freeSpotAt("), 5)
        self.assertIn("freeSpotAt(baseX + i * 340, baseY, 332, 244)",
                      read("static/js/h3-canvas/10-ref-media.js"))
        self.assertIn("freeSpotAt(bx, by, bw, bh)",
                      read("static/js/h3-canvas/08-context-undo.js"))
        self.assertIn("window.__h3.freeSpotAt(wantX, wantY, 332, 244)",
                      read("static/js/canvas-node-ux.js"))
        self.assertIn("freeSpotAt,", read("static/js/h3-canvas/13-io-boot.js"))

    def test_undo_snapshot_includes_groups_and_seed(self):
        src = read("static/js/h3-canvas/08-context-undo.js")
        self.assertIn("groups: snapGroups()", src)
        self.assertIn("delete state.canvas.settings.canvasGroups;", src)
        boot = read("static/js/h3-canvas/13-io-boot.js")
        self.assertIn("undoStack.length = 0;", boot)
        self.assertIn("undoPush();", boot)

    def test_marquee_preview_highlight_already_exists(self):
        # 任务 22 属多选文件：只报告不改，锁住既有实时预览高亮还在
        src = read("static/js/canvas-multi-select.js")
        self.assertIn("msel-preview", src)
        self.assertIn("marquee.hit", src)

    def test_owned_patch_files_parse(self):
        if not shutil.which("node"):
            self.skipTest("需要 Node")
        for rel in ("static/js/h3-canvas.js", "static/js/canvas-node-ux.js",
                    "static/js/canvas-asset-bridge.js"):
            subprocess.run(["node", "--check", str(ROOT / rel)], check=True, timeout=15)


PROBE = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const read = p => fs.readFileSync(p, 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, 'slice ' + from);
  return src.slice(a, b);
};

/* ---- 9 freeSpotAt：不重叠原样返回，重叠挪到最近空位 ---- */
let state = { nodes: [{ x: 0, y: 0, w: 332, h: 244 }], connections: [], view: { s: 1, x: 0, y: 0 } };
const rectOf = n => ({ x: n.x, y: n.y, w: n.w, h: n.h });
eval(slice(read(process.argv[1]), 'function freeSpotAt', 'function boardCenter'));
assert.deepEqual(freeSpotAt(1000, 1000, 332, 244), { x: 1000, y: 1000 }, '空位不漂移');
const spot = freeSpotAt(0, 0, 332, 244);
const separated = spot.x + 332 + 24 <= 0 || spot.x >= 332 + 24
  || spot.y + 244 + 24 <= 0 || spot.y >= 244 + 24;
assert.ok(separated, '避让后与已有节点至少隔 GAP: ' + JSON.stringify(spot));
assert.ok(Math.hypot(spot.x, spot.y) <= 268, '取最近空位而非跳远: ' + JSON.stringify(spot));
state.nodes.push({ x: spot.x, y: spot.y, w: 332, h: 244 });
const spot2 = freeSpotAt(0, 0, 332, 244);
assert.ok(state.nodes.every(r => spot2.x + 332 + 24 <= r.x || spot2.x >= r.x + r.w + 24
  || spot2.y + 244 + 24 <= r.y || spot2.y >= r.y + r.h + 24), '连续新建互避');

/* ---- 19 snapDragPos：边/中心吸附，容差外不动 ---- */
const src07 = read(process.argv[2]);
const SNAP_SCREEN_PX = 6;   // 与 07 分片常量同值（静态断言锁 DRAG 阈值，这里锁行为）
eval(slice(src07, 'function snapDragPos', '/* 拖线悬停提示'));
const drag = { snapXs: [100, 300, 500], snapYs: [50, 250] };
const node = { x: 0, y: 0, w: 200, h: 100 };
let r = snapDragPos(drag, node, 103, 400);
assert.equal(r.x, 100); assert.equal(r.gx, 100); assert.equal(r.gy, null);
r = snapDragPos(drag, node, 197, 203);          // 中心 297→300，底边 303→? 上边 203 距 250 远
assert.equal(r.x, 200); assert.equal(r.gx, 300);
r = snapDragPos(drag, node, 150, 400);          // 边/中心都离线 >6
assert.equal(r.x, 150); assert.equal(r.gx, null);
state.view.s = 0.1;                              // 低缩放容差封顶 24 世界 px
r = snapDragPos(drag, node, 130, 400);
assert.equal(r.gx, null, '全景下不吸到 30 世界 px 外');
state.view.s = 1;

/* ---- 21 connectReason：自连/重复/成环/可连 ---- */
state.connections = [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }];
eval(slice(src07, 'function connectReason', 'function connect('));
assert.equal(connectReason('a', 'c'), '');
assert.equal(connectReason('c', 'a'), '这条连线会造成循环');
assert.equal(connectReason('a', 'b'), '这条连线已存在');
assert.equal(connectReason('a', 'a'), '不能连到自己');
assert.equal(connectReason('', 'a'), '连线端点无效');

/* ---- 2 撤销快照含分组：删组内节点后撤销恢复成员关系 ---- */
const src08 = read(process.argv[3]);
state = {
  nodes: [{ id: 'n1' }, { id: 'n2' }], connections: [],
  canvas: { settings: { canvasGroups: [{ id: 'g1', name: '组', nodeIds: ['n1', 'n2'] }] } },
  panelId: '', selId: ''
};
const nodeById = id => state.nodes.find(n => n.id === id) || null;
const $ = () => ({ hidden: false });
let rendered = 0, saved = 0;
const render = () => { rendered++; };
const scheduleSave = () => { saved++; };
eval(slice(src08, 'function snapGroups', 'function undoPush'));
eval(slice(src08, 'function undoApply', 'function canvasUndo'));
const before = snapState();
state.nodes = [{ id: 'n2' }];                    // 删 n1，分组补丁摘成员
state.canvas.settings.canvasGroups = [{ id: 'g1', name: '组', nodeIds: ['n2'] }];
undoApply(before);
assert.deepEqual(state.nodes.map(n => n.id), ['n1', 'n2']);
assert.deepEqual(state.canvas.settings.canvasGroups[0].nodeIds, ['n1', 'n2'], '分组成员恢复');
assert.ok(rendered && saved, '撤销后重绘 + 存盘');
/* 当时没有分组键：恢复时删键，不留后来的分组 */
state.canvas.settings = {};
const noGroups = snapState();
state.canvas.settings.canvasGroups = [{ id: 'g2', nodeIds: [] }];
undoApply(noGroups);
assert.ok(!('canvasGroups' in state.canvas.settings), '无分组快照恢复后键被删');
console.log('probe ok');
"""


class CanvasCoreProbeTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_pure_functions(self):
        subprocess.run(
            ["node", "-e", PROBE,
             str(ROOT / "static/js/h3-canvas/12-new-node.js"),
             str(ROOT / "static/js/h3-canvas/07-layout-interaction.js"),
             str(ROOT / "static/js/h3-canvas/08-context-undo.js")],
            check=True, timeout=15)


class VideoSlideCompareTests(unittest.TestCase):
    def test_video_compare_window_and_entries_wired(self):
        cmp_js = (ROOT / "static/js/canvas-img-compare.js").read_text(encoding="utf-8")
        cmp_css = (ROOT / "static/css/canvas-img-compare.css").read_text(encoding="utf-8")
        dock_js = (ROOT / "static/js/canvas-node-dock.js").read_text(encoding="utf-8")
        ctx_js = (ROOT / "static/js/canvas-img-context.js").read_text(encoding="utf-8")
        for token in ("function versionsOf(", "function compareVersions(", "cmp-vbar",
                      "cmp-seek", "cmp-ver-pick", "cycleAudio", "seekByRatio"):
            self.assertIn(token, cmp_js)
        for token in (".cmp-vbar", ".cmp-seek", ".cmp-ver-pick", ".cmp-sel"):
            self.assertIn(token, cmp_css)
        for token in ('data-nd="slidecmp"', "data-hist-slide", "compareVersions(n.id)"):
            self.assertIn(token, dock_js)
        self.assertIn("版本滑动对比", ctx_js)
        self.assertIn("compareVersions(id)", ctx_js)

    def test_history_modal_supports_delete_and_slide_compare(self):
        hist_js = (ROOT / "static/js/canvas-gen-history.js").read_text(encoding="utf-8")
        hist_css = (ROOT / "static/css/canvas-gen-history.css").read_text(encoding="utf-8")
        cmp_css = (ROOT / "static/css/canvas-img-compare.css").read_text(encoding="utf-8")
        for token in ("data-vh-slide", "data-vh-del-cur", "data-vh-del=", "data-vh-del-picked",
                      "openSlideCompare", "deleteVersions", "removeFromNode"):
            self.assertIn(token, hist_js)
        for token in (".vh-del-x", ".vh-del-btn", ".vh-strip-head button.danger"):
            self.assertIn(token, hist_css)
        # 滑动对比浮层必须压在节点生成历史弹层（z-index: 210）之上
        self.assertIn("z-index: 220;", cmp_css)
        # Node 实测删除逻辑：删最终版自动切剩余最新、至少保留 1 版、视频段同步更新
        start = hist_js.index("function canSlideCompare(")
        end = hist_js.index("function onCardClick(")
        snippet = hist_js[start:end]
        probe = (
            "const assert = require('assert');\n"
            "let saved = 0, rendered = 0, lastCmp = null, lastToast = '';\n"
            "const imgNode = {\n"
            "  id: 'n1', type: 'image', finalUrl: '/assets/v3.png',\n"
            "  images: [{ url: '/assets/v1.png' }, { url: '/assets/v2.png' }, { url: '/assets/v3.png' }],\n"
            "  history: [{ url: '/assets/v3.png' }], genHistory: [{ url: '/assets/v3.png' }]\n"
            "};\n"
            "const vidNode = {\n"
            "  id: 'v1', type: 'minimax', selectedSegmentId: 's1',\n"
            "  segments: [{ id: 's1', result: { url: '/assets/a.mp4' }, results: [{ url: '/assets/a.mp4' }, { url: '/assets/b.mp4' }] }]\n"
            "};\n"
            "const state = { nodes: [imgNode, vidNode], connections: [], panelId: 'n1' };\n"
            "function st() { return state; }\n"
            "function h3api() { return { imageVersions: n => n.images, render: () => rendered++, renderPanel: () => {}, renderWires: () => {}, scheduleSave: () => saved++ }; }\n"
            "function kindOf(n) { return n.type === 'minimax' ? 'video' : 'image'; }\n"
            "function segOf(n) { return n.segments && n.segments[0]; }\n"
            "function mediaUrl(m) { return typeof m === 'string' ? m : (m && m.url) || ''; }\n"
            "function keyOf(it) { return (it && it.url) || ''; }\n"
            "function entriesOf(n) {\n"
            "  if (n.type === 'minimax') return n.segments[0].results.slice().reverse().map((r, i) => ({ url: r.url, ver: i + 1, final: r.url === n.segments[0].result.url }));\n"
            "  return n.images.map((m, i) => ({ url: m.url, ver: i + 1, final: m.url === n.finalUrl }));\n"
            "}\n"
            "function countOf(w) { return cur.items.filter(x => !x.runtime).length; }\n"
            "function pickedItems() { return cur.items.filter(x => cur.picks[x.url]); }\n"
            "function toast(m) { lastToast = m; }\n"
            "function paint() {}\n"
            "var mask = null;\n"
            "global.window = { __cmp2: {\n"
            "  versionsOf: () => [{ url: '/assets/v2.png' }, { url: '/assets/v1.png' }],\n"
            "  compareVersions: (id, a, b) => { lastCmp = [id, a, b]; return true; }\n"
            "} };\n"
            "var cur = { node: imgNode, items: entriesOf(imgNode), sel: 2, cmp: false, picks: {}, diff: false, board: false };\n"
            + snippet +
            "\n"
            "(async () => {\n"
            "  const ok1 = await deleteVersion('/assets/v3.png', true);\n"
            "  assert.strictEqual(ok1, true);\n"
            "  assert.strictEqual(imgNode.images.length, 2);\n"
            "  assert.strictEqual(imgNode.finalUrl, '/assets/v2.png');\n"
            "  assert.strictEqual(imgNode.versionsMigrated, true);\n"
            "  assert.strictEqual(imgNode.history.length, 0);\n"
            "  assert.strictEqual(imgNode.genHistory.length, 0);\n"
            "  assert.strictEqual(openSlideCompare(), true);\n"
            "  assert.deepStrictEqual(lastCmp, ['n1', 0, 1]);\n"
            "  // 尝试把剩余 2 版全删必须被拦住\n"
            "  const bad = await deleteVersions(['/assets/v1.png', '/assets/v2.png'], true);\n"
            "  assert.strictEqual(bad, false);\n"
            "  assert.ok(lastToast.includes('至少保留 1 个版本'));\n"
            "  // 视频节点删除最终版后切到剩余版\n"
            "  cur = { node: vidNode, items: entriesOf(vidNode), sel: 1, cmp: false, picks: {}, diff: false, board: false };\n"
            "  const ok2 = await deleteVersion('/assets/a.mp4', true);\n"
            "  assert.strictEqual(ok2, true);\n"
            "  assert.strictEqual(vidNode.segments[0].results.length, 1);\n"
            "  assert.strictEqual(vidNode.segments[0].result.url, '/assets/b.mp4');\n"
            "  console.log('history delete & slide ok');\n"
            "})().catch(e => { console.error(e); process.exit(1); });\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("history delete & slide ok", proc.stdout)

    def test_video_upscale_state_resolution_and_relay_naming(self):
        h3 = (ROOT / "static/js/h3-canvas.js").read_text(encoding="utf-8")
        ctx = (ROOT / "static/js/canvas-img-context.js").read_text(encoding="utf-8")
        # 1. 老源节点不能在创建新放大占位卡时一起进入生成中
        run_fn = h3[h3.index("async function runVosr2("):h3.index("function nodeContextMenu(")]
        self.assertNotIn("setRunning(n.id, true)", run_fn)
        self.assertIn("const showRun = !outId && n && isVideoGen(n);", h3)
        self.assertIn("const showRun = !outId && isVideoGen(n);", h3)
        # 2. 放大结果使用真实绑定应用名（如 RelayVSR），不再写死 VOSR2 ×2
        self.assertIn("function upscaleBindingLabel(", h3)
        self.assertNotIn("name: `VOSR2 ×${factor}`", h3)
        self.assertNotIn("out.name = `VOSR2 ×${factor}`", h3)
        # 3. 视频卡片有成片时读真实像素分辨率（不再显示 — 或被旧参数 480p 误导）
        self.assertIn("nodeLayer.querySelectorAll('.h3-media video[src]')", h3)
        self.assertIn('<span class="h3-tag tr"${url ? \' data-size\' : \'\'}>', h3)
        # 4. 视频右键菜单提供「视频高清放大…」选择 RelayVSR / SeedVR2 / FlashVSR
        self.assertIn("视频高清放大…", ctx)
        self.assertIn("links.pickGroup('video.tools', id", ctx)

    def test_unified_upscale_dialog_family_merge_custom_scale_and_batch(self):
        dlg_js = (ROOT / "static/js/canvas-upscale-dialog.js").read_text(encoding="utf-8")
        dlg_css = (ROOT / "static/css/canvas-upscale-dialog.css").read_text(encoding="utf-8")
        ctx_js = (ROOT / "static/js/canvas-img-context.js").read_text(encoding="utf-8")
        grp_js = (ROOT / "static/js/canvas-groups.js").read_text(encoding="utf-8")
        html = (ROOT / "static/h3.html").read_text(encoding="utf-8")
        self.assertIn("canvas-upscale-dialog.js", html)
        self.assertIn("canvas-upscale-dialog.css", html)
        self.assertIn(".up-mask", dlg_css)
        self.assertIn("window.__upscaleDlg", ctx_js)
        self.assertIn("快速放大", ctx_js)
        self.assertIn('data-a="upscale"', grp_js)
        self.assertIn('data-mm="upscale"', grp_js)
        # Node 实测：RelayVSR 2x/4x 同族合并 + 实时输出像素预测（倍率/自定义长边）
        probe = (
            "const assert = require('assert');\n"
            "global.window = { __toolLinks: { appName: v => v.label } };\n"
            "global.document = { addEventListener() {} };\n"
            "global.localStorage = { getItem() { return null; }, setItem() {} };\n"
            + dlg_js + "\n"
            "const api = window.__upscaleDlg;\n"
            "const fams = api.buildFamilies([\n"
            "  { id: 'builtin/vsr-relayvsr-x2', label: '视频超分 · RelayVSR 2x', bound: true, tiers: [] },\n"
            "  { id: 'builtin/vsr-relayvsr-x4', label: '视频超分 · RelayVSR 4x', bound: false, tiers: [] },\n"
            "  { id: 'builtin/vsr-flashvsr', label: '视频超分 · FlashVSR（2/4 倍）', bound: false, tiers: ['2', '4'], tiers_kind: 'factor' }\n"
            "]);\n"
            "assert.strictEqual(fams.length, 2);\n"
            "assert.strictEqual(fams[0].merged, true);\n"
            "assert.strictEqual(fams[0].subTiers.length, 2);\n"
            "assert.deepStrictEqual(api.predictSize({ w: 1312, h: 736 }, { factor: 2, longSide: 0 }), { w: 2624, h: 1472 });\n"
            "assert.deepStrictEqual(api.predictSize({ w: 1312, h: 736 }, { factor: 0, longSide: 3200 }), { w: 3200, h: 1795 });\n"
            "console.log('unified upscale ok');\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("unified upscale ok", proc.stdout)


class SeedReuseTests(unittest.TestCase):
    """固定 / 随机种子（2026-12-19）：满意某版但想提高画质重跑，能复用那一版的种子。

    锁四件事：① 基线三条生成链都走 pickSeed（固定 >0 复用、0/空随机、循环 +i）；
    ② dock 有种子 pill + 弹卡（随机/固定切换、骰子、上一版种子）；
    ③ 版本详情显示种子并给「固定此种子 / 用此种子重跑」；
    ④ __h3 导出 runCurrent 给补丁层重跑；行为用 Node 探针从源码切片真跑。
    """

    def test_baseline_generation_chains_use_pick_seed(self):
        gen = read("static/js/h3-canvas/11-gen.js")
        built = read("static/js/h3-canvas.js")
        self.assertIn("function fixedSeedOf(n, seg)", gen)
        self.assertIn("function pickSeed(n, seg, max, offset)", gen)
        self.assertEqual(gen.count("pickSeed(n, null, VOICE_SEED_MAX"), 1)
        self.assertEqual(gen.count("pickSeed(n, seg, VIDEO_SEED_MAX"), 1)
        self.assertEqual(gen.count("pickSeed(n, null, VIDEO_SEED_MAX || 4294967295, i)"), 1)
        self.assertNotIn("Math.floor(Math.random() * (VIDEO_SEED_MAX", gen)
        self.assertNotIn("Math.floor(Math.random() * (VOICE_SEED_MAX", gen)
        self.assertIn("n.lastSeed = seed", gen)
        self.assertIn("n.lastSeed = seeds[0]", gen)
        self.assertIn("runCurrent,", read("static/js/h3-canvas/13-io-boot.js"))
        # 分片与成品必须同步（R3 / baseline_split --check）
        self.assertIn("function pickSeed(n, seg, max, offset)", built)

    def test_dock_seed_pill_and_pop(self):
        dock = read("static/js/canvas-node-dock.js")
        css = read("static/css/canvas-node-dock.css")
        for token in ("function ndSeedOf(n)", "function ndSetSeed(n, value)",
                      "function ndSeedPill(n)", "function ndSeedPopHtml(n)",
                      "function bindSeedPop(", "function openSeedPop(",
                      "data-act=\"seed\"", "data-seed-mode=\"random\"",
                      "data-seed-mode=\"fixed\"", "data-seed-input", "data-seed-roll",
                      "data-seed-use-last", "act2 === 'seed'"):
            self.assertIn(token, dock, token)
        self.assertIn(".nd-nd.nd-seed.on", css)
        self.assertIn(".nd-seed-in", css)

    def test_history_shows_seed_and_reuse_actions(self):
        hist = read("static/js/canvas-gen-history.js")
        for token in ("function fixedSeedOfNode(n)", "function setFixedSeedOfNode(n, seed)",
                      "function fixSeedFor(n, seed, rerun)", "data-vh-fix-seed",
                      "data-vh-rerun-seed", "data-vh-copy-seed", "用此种子重跑", "固定此种子",
                      "h.runCurrent()"):
            self.assertIn(token, hist, token)

    def test_pick_seed_behaviour_probe(self):
        if not shutil.which("node"):
            self.skipTest("需要 Node")
        probe = (
            "const assert = require('assert');\n"
            "const fs = require('fs');\n"
            "const src = fs.readFileSync('static/js/h3-canvas.js', 'utf8');\n"
            "const a = src.indexOf('function fixedSeedOf');\n"
            "const b = src.indexOf('async function runCurrent', a);\n"
            "assert.ok(a >= 0 && b > a);\n"
            "const fn = new Function(src.slice(a, b) + '; return { fixedSeedOf, pickSeed };')();\n"
            "// 固定种子：直接复用（seg.seed 优先于 n.seed）\n"
            "assert.strictEqual(fn.pickSeed({ seed: 123 }, { seed: 456 }, 4294967295), 456);\n"
            "assert.strictEqual(fn.pickSeed({ seed: 456 }, {}, 4294967295), 456);\n"
            "assert.strictEqual(fn.fixedSeedOf({ seed: 456 }, null), 456);\n"
            "// 固定 + offset：循环出多张时第 i 张 +i，不重复\n"
            "assert.strictEqual(fn.pickSeed({ seed: 100 }, null, 1000, 0), 100);\n"
            "assert.strictEqual(fn.pickSeed({ seed: 100 }, null, 1000, 2), 102);\n"
            "// 0 / 空 / 负数都按随机，抽到的值在 1..max\n"
            "for (const raw of [0, '', null, undefined, -1]) {\n"
            "  assert.strictEqual(fn.fixedSeedOf({ seed: raw }, null), 0);\n"
            "  const v = fn.pickSeed({ seed: raw }, null, 1000);\n"
            "  assert.ok(v >= 1 && v <= 1000, 'random in range: ' + v);\n"
            "}\n"
            "// 固定值超上限夹到 max，且不会溢出成 0\n"
            "assert.strictEqual(fn.pickSeed({ seed: 9999 }, null, 1000), 999);\n"
            "assert.strictEqual(fn.pickSeed({ seed: 1000 }, null, 1000, 1), 1);\n"
            "console.log('seed pick ok');\n"
        )
        proc = subprocess.run(["node", "-e", probe], capture_output=True, text=True,
                              timeout=60, cwd=str(ROOT))
        self.assertEqual(proc.returncode, 0, (proc.stderr or "") + (proc.stdout or ""))
        self.assertIn("seed pick ok", proc.stdout)


class LongformDirectorNoFlickerTests(unittest.TestCase):
    """导演台不能每来一次 job 事件就整块重画（2026-12-20 用户：「页面一直闪烁」）。

    轮询每 2 秒派一次 lfd:job：原来无条件 d._force = true，整块 innerHTML 每 2 秒
    重建一次；同一次轮询还无条件 h3().render() 重画整张画布。两条都改成「只有真
    变了才重画」，大面积描边也不再挂无限脉冲动画。
    """

    def test_job_tick_does_not_force_full_rebuild(self):
        js = (ROOT / "static/js/canvas-longform-director.js").read_text(encoding="utf-8")
        self.assertIn("function jobFp(", js)
        self.assertIn("if (fp !== d._jobFp) { d._jobFp = fp; d._force = true; }", js)
        self.assertNotIn("if (String(n.id) === String(d.openNode)) d._force = true;", js)

    def test_poll_only_rerenders_canvas_on_change(self):
        js = (ROOT / "static/js/canvas-longform.js").read_text(encoding="utf-8")
        self.assertIn("var changed = before !== after;", js)
        self.assertIn("if (changed) {", js)

    def test_running_borders_have_no_infinite_pulse(self):
        css = (ROOT / "static/css/canvas-longform-director.css").read_text(encoding="utf-8")
        self.assertNotIn("animation:lfdClipRun", css)


class NodeBarTitleOverlapTests(unittest.TestCase):
    """选中节点浮动工具条：长标题不能压到右侧按钮上（2026-12-27 截图「多参E2E ·
    12s（2×6s）」标题与下载图标重叠）。flex 子项默认 min-width:auto，中文长名
    撑到 max-width 后按钮被挤进来，必须 min-width:0 + 收缩。"""

    def test_title_shrinks_and_ellipsizes(self):
        import re
        css = (ROOT / "static/css/canvas-node-ux.css").read_text(encoding="utf-8")
        m = re.search(r"\.nux-bar-title\s*\{([^}]*)\}", css)
        self.assertTrue(m)
        body = m.group(1)
        # 标准 CSS 写法带空格，压缩过的 min-width:0 同样生效
        self.assertRegex(body, r"min-width:\s*0\b")
        self.assertIn("text-overflow: ellipsis", body)
        self.assertIn("white-space: nowrap", body)


if __name__ == "__main__":
    unittest.main()
