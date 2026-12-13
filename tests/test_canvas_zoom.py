"""离线执行画布远近景补丁，模拟连续缩放、解码乱序和重定位。"""
import shutil
import subprocess
import unittest
from pathlib import Path


class ZoomTests(unittest.TestCase):
    def test_dense_overview_keeps_selection_without_continuous_repaint(self):
        css = (Path(__file__).resolve().parents[1] / "static/js/canvas-far-media.js").read_text("utf-8")
        rule = css.split("html[data-fm-large] #board.h3-far #wireLayer .h3-wire-flow")[1].split("}")[0]
        self.assertIn("animation-play-state:paused", rule)
        self.assertNotIn("display", rule)
        self.assertIn("html[data-fm-large] #wireLayer .h3-wire { filter:none; }", css)

    @unittest.skipUnless(shutil.which("node"), "需要 Node")
    def test_media_and_position(self):
        js = Path(__file__).resolve().parents[1] / "static/js/canvas-far-media.js"
        subprocess.run(["node", "-e", PROBE, str(js)], check=True, timeout=15)


PROBE = r"""
const assert = require('node:assert/strict');
const timers = new Set(), pending = [], writes = [];
global.window = global;
global.location = {href:'http://localhost/'};
global.innerWidth = global.innerHeight = 800;
global.clearTimeout = t => timers.delete(t);
global.setTimeout = fn => { timers.add(fn); return fn; };
function tick() { for (const f of [...timers]) if (timers.delete(f)) f(); }
global.Image = class {
  decode() { return {then:(ok, fail)=>pending.push({ok,fail})}; }
};
global.MutationObserver = class {
  constructor(fn) { this.fn=fn; }
  observe(el) { el.changed=this.fn; }
  disconnect() { if(node.changed===this.fn) delete node.changed; }
};
global.IntersectionObserver = class { observe(){} unobserve(){} };
const url = w => location.href+'api/media-preview?w='+w;
function media(key, lg) {
  const attrs = {[key]:url(96), [lg]:url(400)};
  return {
    attrs, isConnected:true, closest:()=>node,
    getBoundingClientRect:()=>({left:0,top:0,right:200,bottom:200}),
    getAttribute:k=>attrs[k]??null, removeAttribute:k=>delete attrs[k],
    setAttribute(k,v){ attrs[k]=v; if (k===key) writes.push(v); },
  };
}
const img=media('src','data-thumb-lg'), video=media('poster','data-poster-lg');
const node={nodeType:1, style:{transform:'translate3d(-45.5px, 32px, 0px)'},
  classList:{contains:()=>true}, querySelector:()=>null,
  querySelectorAll:k=>k==='img'?[img]:k==='video'?[video]:[]};
const layer={childElementCount:100,children:[node],classList:{add(){},remove(){}},
  querySelector:()=>null,querySelectorAll:k=>k==='.h3-node'?[node]:[img,video]};
node.parentNode=layer;
const world={style:{transform:'translate3d(-20.5px, 4px, 0px) scale(0.2)'}};
const grid={style:{transform:'translate3d(-20.5px, 4px, 0px)'}};
const flags=new Map();
let injected;
global.document={documentElement:{setAttribute:(k,v)=>flags.set(k,v),removeAttribute:k=>flags.delete(k)},
  createElement:()=>({}),head:{appendChild:style=>injected=style.textContent},
  getElementById:id=>id==='farMediaCss'?null:id==='world'?world:id==='grid'?grid:layer};
require(process.argv[1]);
tick();
assert.match(injected,/html\[data-fm-large\] #board\.h3-far #wireLayer \.h3-wire-flow\{animation-play-state:paused\}/);
assert.equal(flags.get('data-fm-large'),'1');
assert.equal(world.style.transform,'translate(-20.5px,4px) scale(0.2)');
assert.equal(grid.style.transform,'translate(-20.5px,4px)');
world.style.transform='translate3d(6px,-10px,0) scale(0.2)';
world.changed();
assert.equal(world.style.transform,'translate(6px,-10px) scale(0.2)');
function zoom(s) { world.style.transform='scale('+s+')'; world.changed(); }
assert.equal(node.style.transform,'translate(-45.5px,32px)');
node.style.transform='translate3d(7px,-10px,0)';
node.changed([{target:node}]);
assert.equal(node.style.transform,'translate(7px,-10px)');
node.style.transform='translate3d(7px,-10px,3px)';
node.changed([{target:node}]);
assert.equal(node.style.transform,'translate3d(7px,-10px,3px)');
zoom(.3); zoom(.21); zoom(.6); zoom(.1); tick();
assert.equal(pending.length,0);
zoom(.5); tick();
assert.equal(pending.length,2);
assert.deepEqual(writes,[]);
zoom(.14);
pending.shift().ok();
tick();
pending.shift().ok();
assert.deepEqual(writes,[]);
zoom(.5); tick();
pending.shift().ok(); pending.shift().ok();
assert.deepEqual(writes,[url(400),url(400)]);
zoom(.15); tick();
assert.equal(video.attrs.poster,url(400));
pending.shift().fail();
img.attrs.src='replacement';
pending.shift().ok();
assert.equal(video.attrs.poster,url(400));
assert.equal(img.attrs.src,'replacement');
assert.equal(writes.length,2);
layer.childElementCount=4;
layer.changed([{addedNodes:[]}]);
assert.equal(flags.has('data-fm-large'),false);
assert.equal(node.changed,undefined);
world.style.transform='translate3d(6px,0px,0px) scale(0.15)';
world.changed();
assert.equal(world.style.transform,'translate3d(6px,0px,0px) scale(0.15)');
layer.childElementCount=100;
node.style.transform='translate3d(2px,3px,0px)';
layer.changed([{addedNodes:[node]}]);
assert.equal(node.style.transform,'translate(2px,3px)');
"""


if __name__ == "__main__":
    unittest.main()
