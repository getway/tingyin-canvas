/* 潮玩与二次元伙伴。坐标系 200×200，动作取自桌面宠物的同一个时钟。
 * 小图和节点探头只绘一次，只有当前佩戴的角色会重绘。 */
const previews = new Map();
const neutral = {
  lean: 0, headX: 0, headY: 0, gazeX: 0, gazeY: 0, breath: 1, earRot: 0,
  joy: 0, mouth: 0, doze: 0, focus: 0, tender: 0, blink: 0, phase: 0
};
export function portrait(kind) {
  if (!previews.has(kind)) {
    const canvas = document.createElement('canvas');
    mount(canvas, kind, '3d', 144)(neutral, 'idle');
    previews.set(kind, canvas.toDataURL());
  }
  return previews.get(kind);
}

export function mount(canvas, kind, style, size = 360) {
  canvas.width = canvas.height = size;
  const c = canvas.getContext('2d');
  c.lineCap = c.lineJoin = 'round';
  c.scale(size / 200, size / 200);
  const illustrated = kind.startsWith('ani');
  const painter = illustrated ? anime(c, kind) : toy(c, kind);
  // 转头时给耳尖、长须和头饰留出活动空间，外层点击区仍按用户设置的尺寸。
  const fit = kind === 'aniDragon' ? .89 : illustrated ? .94 : 1;
  const depth = style === '2d' ? .22 : style === 'pseudo3d' ? .64 : 1;
  let last = '';
  return (p, state) => {
    // 量化至亚像素，静止或重复的回调不唤醒绘制。
    const wave = Math.sin(p.phase - .55) * (1 - p.doze);
    const key = state + [p.lean, p.headX, p.headY, p.gazeX, p.gazeY, p.breath * 100,
      p.joy, p.mouth, p.doze, p.focus, p.tender, p.blink, wave, p.earRot]
      .map(v => Math.round(v * 24)).join('|');
    if (key === last) return;
    last = key;
    c.clearRect(0, 0, 200, 200);
    c.save();
    if (illustrated) {
      c.translate(100, 105);
      c.scale(fit, fit);
      c.translate(-100, -100);
    }
    c.translate(100, 184);
    c.scale(1, p.breath);
    c.translate(-100, -184);
    painter(p, state, wave, depth);
    c.restore();
  };
}

function facePose(p, state, s) {
  const wink = state === 'poke' && s === 1;
  const smile = p.joy * (wink ? .08 : 1);
  const blink = p.blink * (wink ? 1 - p.joy : 1);
  return { smile, open: (1 - blink) * (1 - p.doze) * (1 - smile) * (1 - .18 * p.focus - .13 * p.tender) };
}

function drawing(c) {
  function finish(path, fill, stroke, weight) {
    if (fill) { c.fillStyle = fill; c.fill(path); }
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = weight; c.stroke(path); }
  }
  function oval(x, y, w, h, fill, stroke, weight = 2, angle = 0) {
    const path = new Path2D();
    path.ellipse(x, y, w, h, angle, 0, Math.PI * 2);
    finish(path, fill, stroke, weight);
  }
  function shape(d, fill, stroke, weight = 2.8) {
    finish(new Path2D(d), fill, stroke, weight);
  }
  function line(d, stroke, weight) { shape(d, null, stroke, weight); }
  function wash(x, y, w, h, color) {
    c.save(); c.translate(x, y); c.scale(w, h);
    const grad = c.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, color); grad.addColorStop(1, color.slice(0, 7) + '00');
    oval(0, 0, 1, 1, grad); c.restore();
  }
  function lips(x, y, p, ink, width) {
    c.save(); c.translate(x, y);
    c.scale(width / 10, 1);
    const o = Math.max(p.joy * .8, p.mouth) * (1 - p.doze);
    const d = 7 - 5 * p.tender - 3 * p.focus - 3 * p.doze;
    if (o < .1) {
      line('M-9 0 Q-4 ' + d + ' 0 0 Q4 ' + d + ' 9 0', ink, 2.6);
    } else {
      c.scale(1, .16 + o);
      shape('M-9 0 Q0 2 9 0 C8 16 -8 16 -9 0Z', '#692842', ink, 2.5);
      shape('M-5 7 Q0 4 5 7 Q0 14 -5 7', '#ff92a2');
    }
    c.restore();
  }
  return { oval, shape, line, wash, lips };
}

// 共享半球法线光照图。主光来自左上方，右边冷轮廓光，下半部暖反光。
// 材质只在第一次使用时着色，小配件也复用同一贴图，不需要图形加速上下文。
const surfaces = new Map();
const diameter = 208;
let lighting;
function lightMap() {
  const map = new Float32Array(diameter * diameter * 5);
  let i = 0;
  for (let j = 0; j < diameter; j++) for (let k = 0; k < diameter; k++) {
    const x = (2 * k + 1) / diameter - 1, y = (2 * j + 1) / diameter - 1;
    const r = x * x + y * y, z = Math.sqrt(Math.max(0, 1 - r));
    const key = Math.min(1, Math.max(0, .58 - x * .28 - y * .51 + z * .32));
    const spec = Math.pow(Math.max(0, -.33 * x - .49 * y + .806 * z), 29);
    const rim = (1 - z) ** 3, bounce = Math.max(y, 0) ** 3;
    map[i++] = .47 + .48 * key + .08 * z - .22 * spec - .28 * rim;
    map[i++] = 65 * spec + 78 * rim + 46 * bounce + 14;
    map[i++] = 61 * spec + 84 * rim + 30 * bounce + 3;
    map[i++] = 56 * spec + 101 * rim + 45 * bounce + 8;
    map[i++] = (1 - r) * diameter * 64;
  }
  return map;
}

function material(hex) {
  if (surfaces.has(hex)) return surfaces.get(hex);
  if (!lighting) lighting = lightMap();
  const t = document.createElement('canvas');
  t.width = t.height = diameter;
  const ctx = t.getContext('2d'), pixels = ctx.createImageData(diameter, diameter);
  const rgb = parseInt(hex.slice(1), 16), r = rgb >> 16, g = rgb >> 8 & 255, b = rgb & 255;
  const data = pixels.data;
  for (let i = 0, j = 0; i < data.length; i += 4, j += 5) {
    data[i] = r * lighting[j] + lighting[j + 1];
    data[i + 1] = g * lighting[j] + lighting[j + 2];
    data[i + 2] = b * lighting[j] + lighting[j + 3];
    data[i + 3] = lighting[j + 4];
  }
  ctx.putImageData(pixels, 0, 0);
  surfaces.set(hex, t);
  return t;
}

// 正交投影。把椭球的三根半轴随头部一起旋转，再将投影的协方差矩阵分解成屏幕椭圆。
function sculpture(c) {
  let cosX, sinX, cosY, sinY;
  function turn(yaw, pitch) {
    cosX = Math.cos(yaw); sinX = Math.sin(yaw);
    cosY = Math.cos(pitch); sinY = Math.sin(pitch);
  }
  function point(x, y, z) {
    return [x * cosX + z * sinX, y * cosY + (z * cosX - x * sinX) * sinY];
  }
  function orb(x, y, z, w, h, deep, color, a = 0) {
    const ct = Math.cos(a), st = Math.sin(a);
    const [u, v] = point(x, y, z);
    const [ax, ay] = point(w * ct, w * st, 0);
    const [bx, by] = point(-h * st, h * ct, 0);
    const [cx, cy] = point(0, 0, deep);
    const rx = Math.hypot(ax, bx, cx);
    const skew = (ax * ay + bx * by + cx * cy) / rx;
    const ry = Math.sqrt(ay * ay + by * by + cy * cy - skew * skew);
    c.save(); c.transform(rx, skew, 0, ry, u, v);
    c.drawImage(material(color), -1, -1, 2, 2);
    c.restore();
  }
  return { turn, point, orb };
}

// 头宽、头高、头部支点高度、主体色、身体色、腹色、眼距的一半
const toys = {
  toyPanda:   [67, 54, 83, '#ef7745', '#743d38', '#ac5b41', 28],
  toyAxolotl: [61, 50, 84, '#ffd1df', '#ffa8c2', '#fff1df', 28],
  toyOtter:   [65, 55, 82, '#b98157', '#ac714a', '#ffebc5', 29],
  toySeal:    [67, 54, 87, '#fff8ea', '#efe6d8', '#fffbf0', 32],
  toyDino:    [64, 52, 88, '#87dfbb', '#63c9ae', '#fff2b5', 32],
  toyChick:   [62, 52, 87, '#ffdb56', '#ffc349', '#fff194', 27]
};
const sides = [-1, 1], milk = '#fff2d9', cocoa = '#58302c', gold = '#ffb532';
function toy(c, kind) {
  const [w,h,cy,fur,body,belly,gap] = toys[kind];
  const { oval, line, wash, lips } = drawing(c);
  const { turn, point, orb } = sculpture(c);
  const panda = kind === 'toyPanda', ax = kind === 'toyAxolotl', seal = kind === 'toySeal';
  const otter = kind === 'toyOtter', dino = kind === 'toyDino', chick = kind === 'toyChick';
  const ball = (x,y,z,r,color) => orb(x,y,z,r,r,r,color);
  function torso(p, wave) {
    turn(p.headX * .018, 0);
    c.save(); c.translate(100, 148);
    if (panda || otter || dino || ax) {
      c.save(); c.translate(panda ? 23 : 27, 10); c.rotate(wave * .12);
      orb(23, -3, -25, 37, 14, 15, body, -.63);
      orb(44, -23, -25, 15, 30, 15, fur, .38);
      if (panda) {
        orb(39, -14, -25, 16, 8, 15, cocoa, .52);
        orb(53, -39, -25, 14, 14, 13, cocoa);
      }
      if (ax) orb(50,-34,-23,9,19,6,'#fc6695',.6);
      if (dino) ball(58,-33,-24,7,gold);
      c.restore();
    }
    orb(0, -1, 0, seal ? 59 : 44, 40, 37, body);
    orb(0, 4, 23, seal ? 47 : 32, 32, 23, belly);
    wash(0, -19, 44, 33, '#522341ab');
    for (const s of sides) {
      if (!seal) {
        orb(s * 28, 26, 22, 17, chick ? 11 : 15, 19, chick ? '#ff9236' : body, s * .3);
        if (!chick) orb(s * 29, 27, 37, 10, 8, 6, panda ? '#b17263' : milk, s * .3);
      }
      if (otter) continue;
      const lift = s === 1 ? p.joy * 19 + p.focus * 4 : p.joy * 7;
      orb(s * (seal ? 53 : 42), 2 - lift, 18, 13, 23, 13, fur, s * (-.44 - p.joy * .85 - wave * .08));
    }
    if (panda) {
      orb(0,-13,25,42,11,14,'#f74242');
      ball(0,-4,40,10,gold); orb(0,-2,51,5,1.5,1,cocoa);
    }
    if (otter) {
      for (let i = -2; i <= 2; i++) orb(i * 8, 6 + Math.abs(i) * 3, 39, 8, 20, 6,
        i % 2 ? '#8fdcf5' : '#77bcec', i * .35);
      for (const s of sides) orb(s * 29, 4 - p.joy * 4, 40, 13, 21, 14, body, s * .74);
    }
    c.restore();
  }
  function ears(p, wave) {
    for (const s of sides) {
      const twitch = p.earRot * .035 + s * p.joy * .21;
      if (panda || otter) {
        const r = panda ? 23 : 16, x = s * (panda ? 44 : 52), y = panda ? -39 : -27;
        orb(x, y, -9, r, r * 1.13, 15, panda ? milk : fur, s * -.5 + twitch);
        orb(x, y, 2, r * .7, r * .8, 10, panda ? '#733b37' : '#743f35', s * -.5 + twitch);
      }
      if (ax) {
        for (let i = -1; i <= 1; i++) {
          const a = s * (i * .77 - .21 + wave * .06) + twitch;
          const x = s * (51 + 19 * Math.cos(a)), y = -3 + i * 13 + s * 23 * Math.sin(a);
          orb(x, y, -7, 25, 10, 10, '#ff648f', a);
          orb(x - s * 5, y, 1, 17, 4, 4, '#ff9bb4', a);
        }
      }
      if (dino) {
        for (let i = 0; i < 4; i++) {
          const a = .22 + i * .48;
          ball(s * Math.sin(a) * 59, -Math.cos(a) * 54 - 3, -19, 21, body);
          ball(s * Math.sin(a) * 68, -Math.cos(a) * 62 - 3, -12, 6, '#b7f3c0');
        }
      }
    }
  }
  function decoration(wave) {
    if (seal) {
      const a = wave * .075;
      orb(0,-56,9,23,19,19,'#ff9125',a);
      orb(10,-74,9,13,6,7,'#77bb59',-.38 + a);
      orb(-3,-73,10,3,6,3,'#578343',-.35);
      orb(-9,-63,29,5,2,2,'#ffe1a2',-.48);
    }
    if (chick) {
      orb(0,-45,-12,46,23,36,'#9a5534');
      orb(-5,-65,-15,6,14,5,fur,-.66);
      for (const s of sides) {
        orb(55*s,-8,3,10,20,11,'#9a5534',s * -.26);
        orb(24*s,-38,27,25,20,14,'#b45d31',s * .13);
        orb(24*s,-38,36,21,17,10,milk,s * .13);
        orb(24*s,-38,42,18,14,9,'#3e93bb',s * .13);
        orb(24*s-6,-42,51,6,3,2,'#d2ffff',-.5);
      }
    }
    if (dino) {
      for (const s of sides) orb(s * 33,-38,28,11,22,12,milk,s * .25);
      for (const x of [-14,0,14]) ball(x,-25 + Math.abs(x) * .34,48,x ? 4 : 6,'#45b598');
    }
  }
  function faceMarkings() {
    if (otter) orb(0,8,31,56,40,27,'#ffe1b7');
    for (const s of sides) {
      if (panda) {
        orb(43*s,19,31,22,14,12,milk,s * -.66);
        orb(28*s,9,38,19,23,10,'#974432',s * .42);
        orb(29*s,-17,43,15,7.5,7,milk,s * .32);
      }
      if (seal) {
        const [x,y] = point(s * 31, -9, 43);
        oval(x,y,6,2.2,'#967564',null,0,s*.18);
      }
    }
  }
  function eyes(p, state, s) {
    const { open, smile } = facePose(p, state, s);
    const [x, y] = point(s * gap, 3, 49);
    const [bx, by] = point(s * (gap + 10), 17, 42);
    wash(bx,by,17,11,p.joy > .4 ? '#ff5485ce' : '#ff758a9a');
    c.save(); c.translate(x + p.gazeX * 1.05, y + p.gazeY + 1 - open);
    if (open < .21) {
      line('M-8 1 Q0 ' + (8 - 17 * smile) + ' 8 1', '#3b2028', 3.5);
    } else {
      c.scale(1,open);
      const r = ax || seal ? 8.2 : 10;
      oval(0,0,r,r * 1.12,'#291923',panda ? '#5d3031' : '#512830a0',1.6);
      oval(0,4,r*.73,4,'#714137');
      oval(0,1,r*.78,5.7,'#251920');
      oval(-3,-4,3.4,3.5,'#fffdf7'); oval(3.6,3.6,1.6,1.5,'#ffddaa');
    }
    c.restore();
    if (p.tender > .18) {
      c.save(); c.globalAlpha = p.tender; c.translate(x,y-15); c.rotate(s*.29);
      line('M-6 0 Q0 -4 6 0',cocoa,2.8); c.restore();
    }
  }
  function muzzle(p) {
    if (panda || otter) orb(0,20,49,24,16,11,milk);
    if (dino) orb(0,19,50,31,20,18,'#d4f4bf');
    const [x,y] = point(0,ax ? 12 : dino ? 25 : 22,58);
    if (chick) {
      orb(0,20 + 9 * Math.max(p.joy,p.mouth),55,14,6,8,'#ea6920');
      orb(0,16,62,17,8,10,'#ff9823');
      return;
    }
    lips(x, y, p, cocoa, ax ? 13 : 10);
    if (dino) {
      for (const s of sides) orb(s*9,12,68,2.6,4,2,'#598a69',s * .3);
    } else if (!ax) {
      orb(0,14,63,9,6.4,6,'#472729');
      orb(-3,12,69,3,1.5,1,'#ffca9f',-.22);
    }
    if (seal || otter) {
      for (const s of sides) {
        c.save(); c.translate(x,y); c.scale(s,1);
        line('M16 -3 L35 -5 M15 2 L32 7','#92534199',1.8);
        c.restore();
      }
    }
  }
  return (p,state,wave,depth) => {
    torso(p, wave);
    c.save(); c.translate(100 + p.headX, cy + p.doze * 6 + p.focus * 3 + wave);
    c.rotate(p.lean * .017);
    turn(p.headX * .062 * depth, p.headY * .056 * depth + p.doze * .08);
    ears(p, wave);
    orb(0, 0, 0, w, h, 54, fur);
    decoration(wave);
    faceMarkings();
    for (const s of sides) eyes(p,state,s);
    muzzle(p);
    c.restore();
  };
}

// 二次元系列使用分色阴影、虹膜高光和独立的头饰、衣领与尾巴。
const animeColors = {
  // 线稿、毛色、暗面、配饰、虹膜、亮面
  aniFox:    ['#6d3044','#fff6eb','#ffc6cb','#f44356','#ff8144','#ffdd74'],
  aniCat:    ['#281b46','#524478','#342959','#a88afa','#66d9ec','#c7faff'],
  aniRabbit: ['#88415f','#fffafa','#ffccd9','#ff7caa','#da5298','#ffd48d'],
  aniWolf:   ['#29335c','#92cced','#5e83c2','#3161c1','#3872db','#7bfffc'],
  aniDragon: ['#19455b','#acfee0','#52cbbf','#08778a','#fa762c','#ffe75c'],
  aniSpirit: ['#304578','#82dfff','#5d8be6','#bda6ff','#5950cf','#ffabef']
};
function anime(c, kind) {
  const [ink, fur, shade, accent, iris, light] = animeColors[kind];
  const fox = kind === 'aniFox', cat = kind === 'aniCat', rabbit = kind === 'aniRabbit';
  const wolf = kind === 'aniWolf', dragon = kind === 'aniDragon', spirit = kind === 'aniSpirit';
  const { oval, shape, line, wash, lips } = drawing(c);
  const white = '#fffaf1', sun = '#ffc548', plum = '#382040';
  function jewel(x,y,r,color) {
    c.save(); c.translate(x,y); c.scale(r,r);
    shape('M0 -1 Q.12 -.16 .85 0 Q.12 .15 0 1 Q-.13 .14 -.85 0 Q-.11 -.17 0 -1Z',color);
    c.restore();
  }
  function mirror(draw) {
    for (const s of sides) { c.save(); c.scale(s, 1); draw(s); c.restore(); }
  }
  function tail(wave) {
    if (spirit) return;
    c.save(); c.translate(23,156); c.rotate(.16 * wave);
    if (cat) {
      const d = 'M5 11 Q40 28 59 6 C78 -25 40 -42 34 -17 C30 -5 42 0 47 -9';
      line(d,ink,20); line(d,fur,14); line('M61 -4 Q62 -11 60 -15',sun,15);
      jewel(46,-10,8,light);
    } else if (rabbit) {
      oval(21,-3,21,21,white,ink,3); oval(20,-9,16,10,fur);
    } else if (dragon) {
      shape('M0 11 Q26 17 34 0 Q46 -22 63 -11 Q46 -6 49 9 Q38 32 5 23Z',fur,ink);
      shape('M45 -2 Q23 -23 54 -41 L53 -29 L68 -40 Q73 -22 56 -16 L69 -15 Q60 -2 45 -2Z',accent,ink);
      shape('M46 -7 Q44 -17 59 -25 L54 -14 L60 -14Z',sun);
    } else {
      shape('M-9 9 Q6 -21 37 -25 Q55 -26 65 -47 Q78 -21 64 -3 L72 -5 Q61 22 25 24 Q10 24 -9 9Z',fox ? accent : shade,ink,3.5);
      shape('M34 -23 Q54 -26 64 -42 Q74 -19 60 -1 L45 7 L46 -5 L33 -1 L40 -15Z',white);
      line('M13 18 Q28 22 40 14',fox ? '#ff97a0' : fur,4);
    }
    c.restore();
  }
  function outfit(p,wave) {
    if (spirit) {
      c.save(); c.translate(0, wave * 2);
      shape('M-44 107 Q-51 156 -29 168 Q-9 182 11 169 Q42 200 62 153 Q39 169 37 136 L42 106Z',shade,ink,3.4);
      shape('M-42 119 Q-47 154 -27 158 Q-6 167 10 157 Q29 178 52 164 Q33 165 31 135Z',fur);
      mirror(() => {
        shape('M32 138 C52 137 57 106 87 112 Q84 125 73 130 L84 133 Q79 142 67 143 L73 148 Q54 162 32 138',white,ink,3);
        line('M46 141 L65 131',shade,3);
        jewel(60,158,8,light);
      });
      c.restore();
      return;
    }
    shape('M-35 102 Q-56 144 -39 174 Q-1 195 39 174 Q56 144 35 102Z',shade,ink,3.6);
    oval(0,153,32,26,cat ? fur : white);
    mirror(s => {
      oval(27,174,16,11,fur,ink,3,-.15);
      line('M25 181 L25 177 M32 180 L32 176',shade,2.6);
      c.save(); c.translate(43,143); c.rotate(s * wave * .085 - p.joy * 1.05);
      oval(0,0,12,22,fur,ink,3.4,-.43);
      oval(4,11,7,6,cat ? '#ff89bc' : shade);
      c.restore();
    });
    if (wolf) {
      shape('M-25 134 Q-72 112 -83 151 L-69 147 L-55 159 Q-46 144 -27 148Z',accent,ink);
      shape('M-44 112 Q-4 146 44 112 L45 138 Q-21 171 -45 136Z',accent,ink,3.5);
      line('M-30 137 Q-12 145 1 143',light,3);
      jewel(27,138,11,white);
    } else if (rabbit) {
      c.save(); c.translate(0,148); c.rotate(-.09);
      shape('M-27 -13 H27 V18 H-27Z','#fff5e0',ink,3);
      line('M-26 -12 L0 6 L26 -12',ink,2);
      shape('M0 -1 C-9 -11 -15 0 0 10 C15 0 9 -11 0 -1',accent,ink,1.8);
      c.restore();
    } else {
      shape('M-43 116 L-31 149 L-5 140 L0 165 L26 143 L38 148 L44 119Z',accent,ink,3);
      line('M-36 134 L-31 143 L-7 135 M10 149 L25 137 L33 141',cat ? light : sun,2.6);
      if (fox) {
        oval(0,145,11,11,sun,ink,2.6);
        line('M-9 146 H9 M0 146 V153',ink,2.4);
        oval(-3,140,3,2,white);
      } else {
        shape('M0 129 L13 143 L0 158 L-13 143Z',sun,ink,2.5);
        shape('M0 134 L8 143 L0 151 L-8 143Z',cat ? iris : accent);
        jewel(-1,140,4,white);
      }
    }
  }
  function ears(p,wave) {
    mirror(s => {
      c.rotate(s * p.earRot * .015);
      if (rabbit) {
        if (s > 0) {
          shape('M24 51 C28 -11 72 0 76 47 Q69 77 44 49Z',fur,ink,3.5);
          shape('M40 42 Q47 11 58 25 Q47 24 64 52Z',shade);
        } else {
          shape('M15 48 C6 4 47 -10 56 23 Q61 34 49 58Z',fur,ink,3.5);
          oval(36,33,10,18,shade,null,0,.35);
        }
      } else if (dragon) {
        const branch = 'M29 52 Q45 29 37 14 M40 32 Q56 30 55 17';
        line(branch,ink,13); line(branch,sun,7);
        shape('M40 59 Q55 24 90 34 Q85 60 61 71Z',fur,ink,3.5);
        shape('M56 53 Q68 41 81 40 Q74 56 64 58Z',accent);
      } else if (spirit) {
        shape('M39 61 Q74 63 84 34 Q97 62 81 77 L93 75 Q91 98 58 98Z',accent,ink,3.4);
        shape('M58 69 Q77 66 84 48 Q84 77 64 83Z',white);
      } else {
        const point = fox ? 11 : cat ? 24 : 14;
        shape('M9 53 Q24 29 58 ' + point + ' Q73 37 61 75Z',fox ? accent : fur,ink,3.7);
        shape('M21 50 Q43 33 55 ' + (point+11) + ' Q62 44 55 64Z',wolf ? ink : '#ff97b5');
        shape('M26 48 L36 36 L37 44 L49 32 L50 45 L58 41 L52 61Z',cat ? '#c2a3eb' : white);
      }
    });
    if (dragon) {
      shape('M-52 86 Q-79 80 -76 45 L-58 51 L-51 25 L-29 38 Q-16 20 8 18 L9 33 L46 23 L58 53 L77 48 L62 86Z',accent,ink,3);
    }
    if (spirit) {
      c.save(); c.translate(0,wave*2);
      shape('M0 40 Q-23 32 0 5 Q24 32 0 40Z',fur,ink,3.5);
      oval(-4,23,3,6,white,null,0,.45); c.restore();
    }
  }
  function head() {
    const outline = spirit ? 'M-63 86 C-63 12 63 12 63 86 C63 151 -63 151 -63 86Z' :
      'M-61 82 C-64 15 64 15 61 82 Q74 93 72 105 L62 103 L68 114 L52 113 C32 140 -32 140 -52 113 L-68 114 L-62 103 L-72 105 Q-73 94 -61 82Z';
    shape(outline,shade,ink,3.6);
    shape(spirit ? 'M-60 85 C-60 16 60 16 60 85 C58 132 -58 132 -60 85Z' :
      'M-59 82 C-61 18 61 18 59 82 L68 99 L54 94 L60 106 L48 104 C20 136 -26 133 -49 105 L-59 108 L-54 96 L-67 100Z',fur);
    if (wolf) {
      shape('M-59 86 Q-52 95 -43 80 Q-18 68 -10 94 L0 81 L10 94 Q20 69 43 80 Q52 95 59 86 L51 100 L59 106 L46 105 Q8 145 -46 105 L-59 106 L-51 100Z',white);
    } else if (spirit) {
      shape('M-54 73 C-40 29 39 25 56 74 Q30 52 4 70 Q6 62 1 55 Q-18 78 -54 73', '#cbfffd');
      oval(27,48,12,4,white,null,0,.31); oval(42,57,4,3,white);
      jewel(-32,54,10,white); jewel(-20,47,4,sun);
    } else if (rabbit) {
      mirror(() => {
        shape('M50 54 Q82 36 84 79 Q90 115 68 118 Q58 118 57 101 Q66 80 50 54Z',shade,ink,3.1);
        shape('M56 56 Q77 41 80 82 Q84 107 69 109 Q79 85 56 56Z',fur);
      });
    }
  }
  function hair() {
    if (spirit) return;
    if (cat) {
      shape('M-56 67 Q-26 26 14 51 Q-7 74 -26 77 L-19 65 L-43 75 L-39 62Z','#7361a4');
      line('M-31 60 Q-23 54 -8 54','#ad96d5',4);
      shape('M13 48 Q31 54 49 68 L35 65 L44 75 Q26 70 13 48Z',shade);
    } else if (dragon) {
      shape('M-34 57 Q-24 26 17 29 L8 37 L38 37 Q14 47 10 64 L3 54 L-13 67 L-11 53Z',accent,ink,2.5);
      line('M-20 45 Q-5 36 3 38',fur,3.2);
      shape('M0 50 L8 61 L0 73 L-8 61Z',sun,ink,2.4);
    } else if (wolf) {
      shape('M-40 61 Q-36 37 -16 32 L-20 23 L4 30 Q18 21 29 26 L20 33 Q34 40 38 61 L17 51 L19 62 L8 58 L-6 75 L-7 58 L-22 66 L-17 51Z',white,ink,3.3);
      shape('M-33 54 L-9 43 L-15 58 L0 51 L-3 65 L17 44 L16 54 L32 54 L18 47 L16 58 L7 55 L-4 69 L-5 54 L-17 61 L-13 47Z',fur);
    } else if (fox) {
      shape('M-8 49 Q-19 46 -16 35 Q-4 39 0 46 Q5 38 16 35 Q18 46 8 49 L0 64Z',accent);
      line('M-16 59 L-9 64 M16 59 L9 64',accent,3);
      mirror(() => {
        shape('M43 82 L59 72 L55 83Z M43 99 L61 92 L53 103Z',accent);
      });
    } else {
      shape('M-37 63 Q-22 36 13 42 Q1 58 -20 64 L-14 54Z',shade);
      shape('M-37 58 Q-18 29 22 39 Q-2 41 -18 57 L-13 46Z',fur);
    }
  }
  function accessories(wave) {
    if (cat) {
      c.save(); c.translate(13,44); c.rotate(.17 + wave*.021);
      shape('M-42 2 Q-33 -24 -11 -37 Q9 -47 30 -24 L14 -25 Q13 -13 35 1Z',shade,ink,3.6);
      shape('M-32 -10 Q-9 -21 21 -11 L26 0 L-38 6Z',accent,ink,2);
      oval(-3,1,57,11,shade,ink,3.5,-.02);
      oval(-5,-2,54,7,fur);
      shape('M-8 -27 A14 14 0 1 0 10 -10 Q-8 -5 -8 -27Z',sun,ink,2);
      jewel(4,-20,6,white);
      c.restore();
      line('M56 84 L59 105',sun,2.6); jewel(59,107,11,sun);
    }
    if (rabbit || fox) {
      c.save(); c.translate(fox ? 48 : -50,fox ? 55 : 54);
      c.rotate(wave*.06);
      if (fox) {
        line('M6 5 Q28 19 27 45 M9 2 Q36 13 34 34',accent,4);
        oval(27,44,6,6,sun,ink,2); oval(34,34,4,4,sun,ink,1.5);
      }
      for (let i = 0; i < 5; i++) {
        c.rotate(2*Math.PI/5);
        oval(0,-10,7.2,10,accent,ink,2);
        oval(0,-9,3,5,'#ffb6cd');
      }
      oval(0,0,6,6,sun,ink,2.1); jewel(-1,-1,4,white); c.restore();
    }
    if (wolf) {
      c.save(); c.translate(49,61); c.rotate(.3);
      shape('M0 -15 L5 -5 L13 0 L4 5 L0 16 L-5 5 L-12 0 L-4 -5Z',light,ink,2.6);
      jewel(0,0,9,white); c.restore();
    }
    if (dragon) mirror(() => {
      line('M18 109 Q44 133 66 112 T90 94',ink,5);
      line('M18 109 Q44 133 66 112 T90 94',sun,2.8);
      oval(90,94,4,4,sun,ink,2);
    });
  }
  function eye(p,state,s) {
    const { smile, open } = facePose(p, state, s);
    c.save(); c.translate(27, 86 + p.gazeY * .67);
    wash(9,18,15,8,cat ? '#ff82ccd9' : '#ff7699bd');
    line('M3 19 L5 16 M9 19 L11 16 M15 19 L17 16','#ff8fa5',1.9);
    if (open < .22) {
      line('M-12 4 Q0 ' + (16 - 29*smile) + ' 12 3 L15 1',plum,4);
    } else {
      c.save(); c.translate(0,5 - 5*open); c.scale(1,open);
      oval(0,0,14,17,white,ink,2.9);
      c.save(); c.translate(s * p.gazeX * .93 - 1, 0);
      oval(0,0,12,16,plum);
      oval(0,4,11,11,iris);
      oval(0,8,9,6,light);
      oval(0,-2,6,11,plum);
      oval(-4*s,-8,4.3,4.8,'#fff');
      oval(5*s,-3,2.2,2.3,'#fff');
      jewel(3*s,8,4.8,white);
      c.restore();
      shape('M-15 -7 Q-9 -23 9 -18 L19 -23 L16 -15 L21 -16 Q18 -10 13 -8 Q-1 -23 -15 -7Z',plum);
      c.restore();
    }
    c.save(); c.translate(0,-23); c.rotate(.46 * p.tender - .27 * p.focus);
    line('M-6 0 Q0 -3 6 0',cat ? '#d9b8ff' : ink,2.6); c.restore();
    c.restore();
  }
  return (p,state,wave,depth) => {
    c.save(); c.translate(100,spirit ? wave * 3 : 0);
    tail(wave); outfit(p,wave);
    c.translate(0,115 + p.doze*6 + p.focus*2 + wave);
    c.rotate(p.lean * .022); c.translate(p.headX*.85,-115);
    ears(p,wave); head();
    c.translate(p.headX*1.4*depth, p.headY*1.5*depth + p.doze*3);
    hair(); mirror(s => eye(p,state,s));
    if (!spirit) oval(0,99,3.5,2.5,cat ? '#fbafc3' : plum);
    lips(0,105,p,cat ? white : plum,10);
    accessories(wave); c.restore();
  };
}
