"""大画布主题回归：无变化不写DOM、折叠恢复、视口外尺寸和强调色文字对比。"""
from __future__ import annotations

import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

LONGFORM = r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('static/js/canvas-longform.js','utf8');
function cut(a,b){let start=src.indexOf(a),end=src.indexOf(b,start);assert(start>=0&&end>start);return src.slice(start,end);}
let queries=0,writes=0;
function element(id){
 const attrs={},classes=new Set(['h3-wire']);let display='';
 return {id,attrs,classList:{contains:c=>classes.has(c),toggle:(c,on)=>on?classes.add(c):classes.delete(c)},
  style:{get display(){return display},set display(v){display=v;writes++}},
  getAttribute:k=>Object.hasOwn(attrs,k)?attrs[k]:null,setAttribute:(k,v)=>attrs[k]=String(v),removeAttribute:k=>delete attrs[k]};
}
let state={nodes:[],connections:[]},hits=[],nodes={};
const doc={getElementById:id=>nodes[id]||null,
 querySelector:()=>{throw Error('不能逐连线查DOM')},
 querySelectorAll:()=>{queries++;return hits;}};
const code=cut('  function isAnchorConn(', '  function syncChildren(')+
 cut('  function applyChildVisibility(', '  lf.applyChildVisibility =');
const api=new Function('stateOf','nodeById','isChild','findSeg','segAnchorOn','document',code+
 ';return {applyChildVisibility,decorateAnchorWires};')(
 ()=>state,()=>{throw Error('装饰循环应使用节点索引')},n=>!!(n&&n.lfChild),
 (p,sid)=>(p.segments||[]).find(s=>s.segmentId===sid),()=>true,doc);
function connect(id,from,to){let line=element('line-'+id),hit=element(id);
 hit.attrs['data-wire']=id;hit.previousElementSibling=line;hits.push(hit);
 state.connections.push({id,from,to});return {line,hit};}
'''

GEOMETRY = r'''
const vm=require('vm'),fs=require('fs'),assert=require('assert');
let changes=[],callback;
function element(w=332,h=244){const attrs={},set=new Set();return {
 nodeType:1,tagName:'DIV',style:{},
 get offsetWidth(){changes.push('read');return w},get offsetHeight(){changes.push('read');return h},
 classList:{contains:k=>set.has(k),add:k=>{set.add(k);changes.push('write')},remove:k=>set.delete(k)},
 getAttribute:k=>attrs[k]??null,setAttribute:(k,v)=>attrs[k]=v,removeAttribute:k=>delete attrs[k],
 querySelectorAll:()=>[],hasAttribute:k=>k in attrs,appendChild(){},remove(){}};}
const a=element(),b=element(124,332),selected=element();selected.classList.add('sel');changes=[];
let nodes=[a,b,selected,...Array.from({length:201},()=>element())];
const root=element(),head=element();
const doc={documentElement:root,head,readyState:'complete',hidden:false,addEventListener(){},
 createElement:()=>element(),getElementById:id=>id==='nodeLayer'?{querySelectorAll:()=>nodes}:null,
 querySelectorAll:sel=>sel.includes('ui-offscreen')?nodes.filter(n=>n.classList.contains('ui-offscreen')):[]};
function Observer(cb){callback=cb;this.observe=()=>{};this.disconnect=()=>{};}
const ctx={document:doc,console,IntersectionObserver:Observer,MutationObserver:function(){this.observe=()=>{}},
 setTimeout:()=>1,clearTimeout(){},requestAnimationFrame:()=>1,cancelAnimationFrame(){},
 performance:{now:()=>0},matchMedia:()=>({matches:false,addEventListener(){}})};
ctx.window=ctx;vm.createContext(ctx);
vm.runInContext(fs.readFileSync('bundled-extensions/ui-theme/static/js/ui-perf.js','utf8'),ctx);
callback([{target:a,isIntersecting:false},{target:b,isIntersecting:false},{target:selected,isIntersecting:false}]);
assert.strictEqual(a.style.containIntrinsicSize,'332px 244px');
assert.strictEqual(b.style.containIntrinsicSize,'124px 332px');
assert.strictEqual(a.getAttribute('data-ui-sized'),'1');
assert(!selected.classList.contains('ui-offscreen'));
assert(changes.lastIndexOf('read')<changes.indexOf('write'),'批量测量必须在class写入前完成');
callback([{target:a,isIntersecting:true}]);
assert(!a.classList.contains('ui-offscreen'),'进入预取范围必须恢复真实内容');
assert.strictEqual(ctx.UIPerf.stats().offscreen,1);
'''


PET = r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('bundled-extensions/ui-theme/static/js/ui-modern.js','utf8');
function cut(a,b){
 const start=src.indexOf(a),end=src.indexOf(b,start);
 assert(start>=0 && end>start);return src.slice(start,end);
}
const rig=cut('  var petParams =','  var petRenderers =')+
 cut('  function setPetState(', '  function posePet(')+
 cut('  function petMotionPaused(', "  document.addEventListener('visibilitychange', refreshPetRig)");
const setup=`
let reads=0,drag=null,petSleeping=false,REDUCED=false,gaBusySeen=false,activeRenderer=null;
const petState={jobs:0},PET_STATES=['idle','sleep','working','celebrate','comfort','poke'];
let petEl={getBoundingClientRect(){reads++;return {left:0,top:0,width:100,height:100}},
  dataset:{},classList:{toggle(){},add(){},remove(){}}};
let seq=0;
const frames=new Set(),attrs={},document={hidden:false,documentElement:{getAttribute:k=>attrs[k]}};
function requestAnimationFrame(){frames.add(++seq);return seq}
function cancelAnimationFrame(id){frames.delete(id)}
function posePet(){}
const p=petParams;
`;
function check(code){new Function('assert',rig+setup+code)(assert)}
'''


@unittest.skipUnless(shutil.which("node"), "需要Node执行前端行为回归")
class ThemePerformanceTests(unittest.TestCase):
    def run_node(self, code):
        result = subprocess.run(["node", "-e", code], cwd=ROOT, capture_output=True, text=True,
                                encoding="utf-8", timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_plain_canvas_does_not_rewrite_each_wire(self):
        self.run_node(LONGFORM + r'''
for(let i=0;i<500;i++)state.nodes.push({id:'n'+i});
for(let i=0;i<1500;i++)connect('w'+i,'n'+(i%500),'n'+((i+1)%500));
api.applyChildVisibility();api.applyChildVisibility();
assert.strictEqual(writes,0);assert(queries<=4,'每轮最多批量查两次DOM');
''')

    def test_collapsed_wires_restore_only_their_own_display_values(self):
        self.run_node(LONGFORM + r'''
const parent={id:'p',expanded:false,segments:[{segmentId:'s'}]};
state.nodes=[parent,{id:'c',lfChild:{parentId:'p',segmentId:'s'}},{id:'other'}];
nodes.n_c=element('c');
const own=connect('owned','c','other'),foreign=connect('foreign','p','other');
own.hit.style.display='inline';foreign.hit.style.display='none';writes=0;
api.applyChildVisibility();assert.strictEqual(own.hit.style.display,'none');
const count=writes;api.applyChildVisibility();assert.strictEqual(writes,count,'无变化不能重写样式');
parent.expanded=true;api.applyChildVisibility();
assert.strictEqual(own.hit.style.display,'inline');assert.strictEqual(foreign.hit.style.display,'none');
assert(!nodes.n_c.classList.contains('lfd-child-hidden'));
const decoration=element('decoration');decoration.classList.toggle('h3-wire',false);
decoration.style.display='inline';own.hit.previousElementSibling=decoration;
parent.expanded=false;api.applyChildVisibility();
assert.strictEqual(decoration.style.display,'inline','不能把旁边的非连线装饰隐藏');
''')

    def test_offscreen_intrinsic_size_is_measured_before_hiding(self):
        self.run_node(GEOMETRY)

    def test_focus_clips_wires_without_dropping_crossings(self):
        self.run_node(r'''
const fs=require('fs'),assert=require('assert'),shapes=new Map();
const src=fs.readFileSync('static/js/canvas-perf-virtual.js','utf8');
const a=src.indexOf('  function wireViewport('),b=src.indexOf('  function clipSvgWires(',a);
const {wireViewport,inViewport}=new Function('wireShapes',src.slice(a,b)+
  ';return {wireViewport,inViewport};')(shapes);
const box=wireViewport({x:-400,y:-200,s:2},200,200);
assert.deepStrictEqual(box,{left:160,right:340,top:60,bottom:240});
const visible=coords=>inViewport(box,coords,0);
assert(visible([-1000,150,0,150,900,150,1500,150]),'两端均在屏外也能穿过视口');
assert(visible([0,0,200,300,300,300,500,0]),'曲线弯入视口');
assert(!visible([0,0,0,600,600,600,600,0]),'控制点包围盒相交但整条曲线绕开视口');
assert(!visible([0,241,200,241,400,241,600,241]));
assert(visible([0,240,200,240,400,240,600,240]),'保留预取区边缘');
shapes.set(0,{left:10,top:50,right:500,bottom:200});
assert(visible(new Float32Array(8)),'折线按真实路径范围保守保留');
shapes.get(0).right=120;
assert(!visible(new Float32Array(8)));
''')

    def test_poster_queue_follows_viewport_and_restores_video_quality(self):
        self.run_node(r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('static/js/canvas-perf-virtual.js','utf8');
const a=src.indexOf('  var enabled ='),b=src.indexOf('  function boot()',a);
function element(){
 const props={},events={};
 return {isConnected:true, getAttribute(k){return props[k]},setAttribute(k,v){props[k]=v},
  addEventListener(k,f){events[k]=f},removeEventListener(k){delete events[k]},
  complete(k){events[k]()},get src(){return props.src},set src(v){props.src=v},
  replaceWith(v){this.isConnected=false;this.newVideo=v},closest(){return this.card}};
}
const w={},doc={createElement:element,querySelectorAll(){return []},addEventListener(){}};
const api=new Function('window','document','setTimeout','clearTimeout',src.slice(a,b)+
 ';enabled=thin=true;io={};return {onIntersect,zoom(){thin=false}};')(w,doc,()=>1,()=>{});
const cards=Array.from({length:9},(_,i)=>{
 const img=element();img.setAttribute('data-pv-poster','small'+i);
 img.setAttribute('data-pv-src','video'+i);img.setAttribute('data-poster-lg','full'+i);
 return img.card={img,isConnected:true,querySelector(){return img},querySelectorAll(){return [img]}};
});
function enter(nodes,isIntersecting=true){api.onIntersect(nodes.map(target=>({target,isIntersecting})))}
enter(cards.slice(0,8));enter(cards.slice(0,8));
assert.strictEqual(w.__perfVirtual.stats().posterInFlight,6);
assert.strictEqual(w.__perfVirtual.stats().posterQueued,2);
assert.strictEqual(cards[0].img.loading,'eager');
enter([cards[6]],false);cards[0].img.complete('error');
assert(!cards[6].img.src,'移出预取区后不应挤占带宽');
assert.strictEqual(cards[7].img.src,'small7');
for(const i of [1,2,3,4,5,7])cards[i].img.complete('load');
assert.strictEqual(w.__perfVirtual.stats().posterInFlight,0);
api.zoom();enter([cards[8]]);
const v=cards[8].img.newVideo;
assert.strictEqual(v.src,'video8');assert.strictEqual(v.getAttribute('preload'),'none');
assert.strictEqual(v.getAttribute('data-fm-poster'),'full8','远景未请求的卡片也保留近景封面');
assert.strictEqual(v.getAttribute('data-fm-held'),'video');
''')

    def test_preview_sound_survives_play_and_video_remount(self):
        self.run_node(r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('static/js/canvas-node-dock.js','utf8');
const a=src.indexOf('  function syncPreviewSound('),b=src.indexOf('  function boot()',a);
const capture={},bubble={},events={};
let button,video,watch,expanded;
const bar={querySelector:s=>s==='[data-preview-sound]'?button:null,
 insertBefore(el){assert(!button);button=el}};
const media={querySelector:s=>s==='.h3-playbar'?bar:bar.querySelector(s),
 classList:{contains:k=>k==='h3-media'},closest:()=>node};
const node={isConnected:true,dataset:{},querySelector:()=>video};
const layer={querySelectorAll:()=>[node],addEventListener(k,f,c){(c?capture:bubble)[k]=f}};
const doc={getElementById:()=>layer,querySelector:()=>expanded,addEventListener(k,f){events[k]=f},
 createElement:()=>({dataset:{},classList:{toggle(){}},setAttribute(k,v){this[k]=v},closest:()=>node})};
const makeVideo=()=>({dataset:{},tagName:'VIDEO',volume:1,muted:false,paused:true,src:'sample',
  parentElement:media,matches:()=>true});
video=makeVideo();
new Function('document','MutationObserver',src.slice(a,b)+';watchPreviewSound();')(
 doc,class{constructor(f){watch=f} observe(){}});
const toggle=()=>capture.click({type:'click',target:{closest:()=>button},stopPropagation(){}});
const play=()=>events.click({target:{closest:()=>node}});
const remount=()=>{video=makeVideo();watch([{target:media,addedNodes:[video]}])};
assert.strictEqual(button['aria-label'],'静音');
video.muted=true;capture.volumechange({target:video});
assert.strictEqual(button.title,'开启声音');
play();assert(!video.muted,'手动播放默认解除悬停静音');
toggle();assert(video.muted && video.paused,'切换声音不播放');
play();assert(video.muted,'播放键不能覆盖显式静音');
remount();assert(video.muted && video.dataset.userPlayed);
expanded={src:video.src,muted:false};
bubble.click({type:'click',target:{closest:()=>node}});
assert(expanded.muted,'展开不能突然出声');
toggle();assert(!video.muted && video.paused);
remount();assert(!video.muted);
video.volume=0;capture.volumechange({target:video});toggle();
assert(video.volume>0 && !video.muted);
assert.strictEqual(button['aria-label'],'静音');
''')

    def test_preview_repair_only_retries_failed_same_origin_media(self):
        self.run_node(r'''
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const origin='http://localhost',base=origin+'/api/media-preview?url=';
let fail,observe,finish,rewrites=0,queries=0;
const pending=[],requests=[];
const img={tagName:'IMG',complete:true,naturalWidth:0,get src(){return base+'1'},
  set src(v){assert.strictEqual(v,base+'1');rewrites++}};
const context={window:{},URL,location:{origin,href:origin+'/'},localStorage:{getItem(){},setItem(){}},
  document:{addEventListener(k,f){if(k==='error')fail=f},removeEventListener(){},
    querySelectorAll(){queries++;return [img]}},
  PerformanceObserver:class{constructor(f){observe=f}observe(){}disconnect(){}},
  fetch(url,o){assert.strictEqual(o.cache,'reload');requests.push(url);return new Promise(r=>pending.push(r))},
  setTimeout(f){finish=f}};
vm.runInNewContext(fs.readFileSync('static/js/canvas-preview-cache.js','utf8'),context);
const entry=(name,responseStatus,initiatorType='img')=>observe({getEntries:()=>[{name,responseStatus,initiatorType}]});
entry(base+'good',200);entry(base+'self',404,'fetch');entry('http://other.invalid/api/media-preview',404);
entry(origin+'/api/media-preview-other',403);
assert.strictEqual(queries,0);assert.strictEqual(requests.length,0);
fail({target:img});entry(base+'1',404);entry(base+'2',415,'video');entry(base+'3',500);
assert.deepStrictEqual(requests,[base+'1',base+'2']);
pending.shift()({ok:false});
setImmediate(()=>{
 assert.deepStrictEqual(requests,[base+'1',base+'2',base+'3']);
 assert.strictEqual(rewrites,0);
 pending.shift()({ok:true});pending.shift()({ok:true});
 setImmediate(()=>{
  assert.strictEqual(rewrites,0,'其他封面重试成功不应刷新该图');
  finish();entry(base+'4',404);assert.strictEqual(requests.length,3);
 });
});
''')

    def test_pet_gaze_blink_and_speech(self):
        self.run_node(PET + r'''
check(`
assert(Math.abs(approach(approach(0,1,20,62),1,20,62)-approach(0,1,40,62))<1e-8);
assert.deepStrictEqual([0,70,90,210].map(blinkAt),[0,1,1,0]);
assert(blinkAt(150)>0 && blinkAt(150)<1);
pointer={x:450,y:36}; pointerAt=100;
lookAround(p,100,33,'idle');
assert(p.gazeX>p.headX && p.headX>0);
for(let i=1;i<=20;i++)lookAround(p,100+i*33,33,'idle');
assert.strictEqual(reads,1,'同一指针位置只测量一次');
assert(p.headX>2.9);
nextGlance=0;
lookAround(p,2300,70,'working');
assert(p.gazeY>.7 && p.gazeX<3,'停止跟随后低头工作');
speakPet('好，呀');
assert(mouthAt(speechStart+65)>.45);
assert.strictEqual(mouthAt(speechStart+220),0,'逗号处合嘴');
assert(mouthAt(speechStart+400)>.45);
assert.strictEqual(mouthAt(speechStart+650),0);
stopSpeakPet();
assert(!p.speaking && p.mouth===0);
`);
''')

    def test_pet_expression_timing_and_sleep(self):
        self.run_node(PET + r'''
check(`
setPetState('poke',{ms:820});
const start=petMachine.since;
for(let i=0;i<=22;i++){
 const t=start-1+i*35;
 petExpression(p,'poke',t,35);petPosture(p,t,35);
 assert(p.squash<=1.04 && p.squash>.85);
 if(i===7)assert(p.joy>.9);
}
assert(p.joy<.16 && p.squash===1,'点按后逐渐放松');
petState.jobs=1;
setPetState('sleep',{ms:2000});derivePetState();
assert.strictEqual(petMachine.state,'sleep','旧回调不能截断新表情');
for(let i=1;i<=20;i++) petExpression(p,'sleep',start+i*35,35);
assert(p.doze>.97 && p.joy<.01);
petSleeping=true;
setPetState('celebrate');assert.strictEqual(petMachine.state,'sleep');
petSleeping=false;petMachine.until=0;derivePetState();
assert.strictEqual(petMachine.state,'working');
petState.jobs=0;gaBusySeen=true;derivePetState();
assert.strictEqual(petMachine.state,'working');
gaBusySeen=false;derivePetState();assert.strictEqual(petMachine.state,'idle');
`);
''')

    def test_pet_stops_animation_when_hidden_or_in_overview(self):
        self.run_node(PET + r'''
check(`
function active(n){refreshPetRig();refreshPetRig();assert.strictEqual(frames.size,n)}
active(1);
attrs['data-h3-far']='1';active(0);
setPetState('sleep');assert.strictEqual(p.doze,1,'暂停后保留静态表情');
delete attrs['data-h3-far'];active(1);
attrs['data-ui-perf']='low';active(0);
delete attrs['data-ui-perf'];active(1);
document.hidden=true;active(0);
document.hidden=false;active(1);
REDUCED=true;active(0);
REDUCED=false;active(1);
petEl=null;active(0);
`);
''')

    def test_accent_foreground_meets_contrast_for_all_builtin_palettes(self):
        self.run_node(r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('bundled-extensions/ui-theme/static/js/ui-modern.js','utf8');
const a=src.indexOf('  function accentForeground('),b=src.indexOf('  function apply()',a);
const foreground=new Function(src.slice(a,b)+';return accentForeground;')();
function lum(hex){const c=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return c[0]*.2126+c[1]*.7152+c[2]*.0722;}
for(const bg of ['#7c6cff','#5b4ee6','#ff6fa5','#00e5ff','#4e9464','#0e9bd8','#f06a9a','#b06a35','#34d399','#000000','#ffffff','#777777','#757575','#737373']){
 const f=lum(foreground(bg)),l=lum(bg),ratio=(Math.max(f,l)+.05)/(Math.min(f,l)+.05);
 assert(ratio>=4.5,bg+' 对比度不足 '+ratio);
}
''')

    def test_dense_overview_limits_wire_ink_without_losing_focus(self):
        self.run_node(r'''
const fs=require('fs'),assert=require('assert');
const src=fs.readFileSync('static/js/canvas-perf-virtual.js','utf8');
const a=src.indexOf('  function wireBudget('),b=src.indexOf('  function drawWireCanvas()',a);
const budget=new Function('THIN_S','WIRE_CANVAS_THRESHOLD',src.slice(a,b)+';return wireBudget;')(.26,300);
const near=budget(1,1500,500),far=budget(.1,1500,500),small=budget(.1,300,1);
assert.strictEqual(near.alpha,1);assert.strictEqual(near.litAlpha,1);
assert(far.alpha<.5&&far.alpha>0);assert(far.minWidth<near.minWidth);
assert(far.litAlpha>=.3);assert(far.litWidth>far.minWidth,'选中线仍须明显');
assert.strictEqual(small.alpha,1);assert.strictEqual(small.litAlpha,1);
assert(Number.isFinite(budget(.1,0,0).alpha));
''')


if __name__ == "__main__":
    unittest.main(verbosity=2)
