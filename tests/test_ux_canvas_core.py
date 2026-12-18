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


if __name__ == "__main__":
    unittest.main()
