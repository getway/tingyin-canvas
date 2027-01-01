/* 软绒玩偶。六个角色共用一张本地透明图集，按原生绣线位置对齐眼睑、口型和衣领。 */
const url = new URL('/static/images/soft-pets.webp', import.meta.url);
url.search = new URL(import.meta.url).search;
const atlas = new Image();
atlas.src = url.href;
export const ready = atlas.decode();
const unit = 512;
const faces = {
  // 格号、左眼、右眼、眼高、嘴中心、嘴高、颈部支点、眼睑绒毛底色
  softBunny:   [0,185,322,243,254,268,330,'#efdfce'],
  softPanda:   [1,186,312,224,251,261,319,'#753f2a'],
  softPenguin: [2,190,328,228,258,240,331,'#ebdbc3'],
  softPuppy:   [3,193,327,180,261,228,289,'#e6c399'],
  softCat:     [4,183,321,192,253,226,292,'#cbb5c6'],
  softBear:    [5,191,338,189,268,226,284,'#d9ac8d']
};
const portraits = new Map();

function surface(size) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const c = canvas.getContext('2d');
  c.imageSmoothingQuality = 'high';
  return c;
}

function drawCell(c, i, size) {
  c.drawImage(atlas, (i % 3) * unit, Math.floor(i / 3) * unit, unit, unit, 0, 0, size, size);
}

export function portrait(kind) {
  if (!portraits.has(kind)) {
    const c = surface(160);
    drawCell(c, faces[kind][0], 160);
    portraits.set(kind, c.canvas.toDataURL());
  }
  return portraits.get(kind);
}

function layer(cell, neck, head) {
  const c = surface(unit);
  drawCell(c, cell, unit);
  const seam = c.createLinearGradient(0, neck - (head ? 4 : 33), 0, neck + (head ? 24 : -9));
  seam.addColorStop(0, head ? '#000' : 'transparent');
  seam.addColorStop(1, head ? 'transparent' : '#000');
  c.globalCompositeOperation = 'destination-in';
  c.fillStyle = seam;
  c.fillRect(0, 0, unit, unit);
  return c.canvas;
}

// 闭眼时用同一只玩偶眼睛上方的绒毛衔接眼皮，避开鼻尖和眼下的粉色腮红。
function eyelid(head, x, y, tint) {
  const c = surface(72);
  c.fillStyle = tint;
  c.fillRect(0, 0, 72, 72);
  c.globalAlpha = .56;
  c.drawImage(head, x - 27, y - 58, 54, 35, 0, 0, 72, 72);
  c.globalAlpha = 1;
  const fade = c.createRadialGradient(36, 36, 19, 36, 36, 35);
  fade.addColorStop(0, '#000');
  fade.addColorStop(1, 'transparent');
  c.globalCompositeOperation = 'destination-in';
  c.fillStyle = fade;
  c.fillRect(0, 0, 72, 72);
  return c.canvas;
}

function oval(c, x, y, w, h, color) {
  c.beginPath(); c.ellipse(x,y,w,h,0,0,Math.PI*2);
  c.fillStyle = color; c.fill();
}

function eye(c, lid, x, y, p, wink) {
  const joy = wink ? 0 : p.joy;
  const open = (1 - p.blink * (wink ? 1 - p.joy : 1)) * (1 - p.doze) * (1 - joy);
  const dx = p.gazeX * 1.05, dy = p.gazeY * .85;
  c.save(); c.translate(x,y);
  if (open < .94) {
    c.globalAlpha = Math.min(1, (1 - open) * 5);
    c.drawImage(lid,-36,-36);
    c.globalAlpha = 1;
    if (open < .25) {
      c.beginPath(); c.moveTo(-16,2);
      c.quadraticCurveTo(0,16 - 34 * joy,16,2);
      c.strokeStyle = '#4c302b'; c.lineWidth = 5.6; c.stroke();
    } else {
      c.translate(0,6 * (1 - open));
      c.scale(1,open);
      oval(c,dx,dy,16,16,'#30221f');
      oval(c,dx+1,dy+6,10,6,'#523729');
      oval(c,dx+6,dy-6,4,4,'#fff9ef');
    }
  } else {
    oval(c,-5+dx,5+dy,2.9,2.6,'#fff7dfbb');
  }
  if (p.tender > .05) {
    c.globalAlpha = p.tender * .76; c.translate(0,-27); c.rotate(x < 256 ? -.35 : .35);
    c.beginPath(); c.moveTo(-10,0); c.quadraticCurveTo(0,-5,10,0);
    c.lineWidth = 4.2; c.strokeStyle = '#603926'; c.stroke();
  }
  c.restore();
}

function smile(c, x, y, p, beak) {
  const open = Math.max(p.mouth, p.joy * .82) * (1 - p.doze);
  if (open < .08) return;
  c.save(); c.translate(x,y); c.scale(1,open);
  c.beginPath(); c.moveTo(-19,0); c.quadraticCurveTo(0,beak ? -3 : 4,19,0);
  c.bezierCurveTo(14,34,-14,34,-19,0); c.closePath();
  c.fillStyle = beak ? '#a95720' : '#693232'; c.fill();
  c.lineWidth = 3; c.strokeStyle = beak ? '#bd7026' : '#633a2b'; c.stroke();
  c.clip(); oval(c,0,23,15,9,'#f59595');
  c.restore();
}

export function mount(canvas, kind, style) {
  const [cell,left,right,eyeY,mx,my,neck,tint] = faces[kind];
  const head = layer(cell,neck,true), body = layer(cell,neck,false);
  const lids = [eyelid(head,left,eyeY,tint),eyelid(head,right,eyeY,tint)];
  const depth = style === '2d' ? .4 : style === 'pseudo3d' ? .7 : 1;
  canvas.width = canvas.height = 384;
  const c = canvas.getContext('2d');
  c.scale(.75,.75); c.lineCap = 'round';
  let previous;
  return (p,state) => {
    const key = state + [p.breath*100,p.lean,p.headX,p.headY,p.gazeX,p.gazeY,p.blink,
      p.joy,p.tender,p.doze,p.mouth,p.focus].map(v => Math.round(v * 25)).join('/');
    if (key === previous) return;
    previous = key;
    c.clearRect(0,0,unit,unit);
    c.save();
    c.translate(256,491); c.scale(.925,.925 * p.breath); c.translate(-256,-unit);
    c.drawImage(body,0,0);
    c.translate(256 + p.headX * 2.9 * depth,neck + p.headY * 2 + p.doze * 12 + p.focus * 5);
    c.rotate(p.lean * .012 * depth);
    c.translate(-256,-neck);
    c.drawImage(head,0,0);
    eye(c,lids[0],left,eyeY,p,false);
    eye(c,lids[1],right,eyeY,p,state === 'poke');
    smile(c,mx,my,p,kind === 'softPenguin');
    c.restore();
  };
}
