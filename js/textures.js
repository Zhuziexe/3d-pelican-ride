// 程序化 PBR 贴图生成：柏油 / 木板 / 草地 / 岩石 / 沙滩 / 混凝土 / 建筑外墙 / 树叶 / 天空全景
// 全部用 Canvas 在运行时生成，无外部贴图依赖；生成一次后复用。
import * as THREE from 'three';
import { mulberry32, makeCanvas, fbm2 } from './util.js';

const TAU = Math.PI * 2;

function hash(x, y, seed) {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}

/** 双线性插值的值噪声（可平铺） */
function tileNoise(x, y, period, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const wrap = (n) => ((n % period) + period) % period;
  const a = hash(wrap(xi), wrap(yi), seed);
  const b = hash(wrap(xi + 1), wrap(yi), seed);
  const c = hash(wrap(xi), wrap(yi + 1), seed);
  const d = hash(wrap(xi + 1), wrap(yi + 1), seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}

function tileFbm(x, y, period, oct, seed) {
  let sum = 0, amp = 0.5, norm = 0, f = 1;
  for (let i = 0; i < oct; i++) {
    sum += amp * tileNoise(x * f, y * f, period * f, seed + i * 13);
    norm += amp;
    f *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}

/** 从高度场生成法线贴图 */
function normalFromHeight(heightFn, size, strength) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) h[y * size + x] = heightFn(x, y);
  }
  const at = (x, y) => h[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      // 法线 = normalize(-dx, -dy, 1)
      const len = Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      d[i] = ((-dx / len) * 0.5 + 0.5) * 255;
      d[i + 1] = ((-dy / len) * 0.5 + 0.5) * 255;
      d[i + 2] = ((1 / len) * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

function dataTexture(canvas, srgb = true) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 4;
  return t;
}

// ---------------------------------------------------------------- 柏油路面
export function makeAsphalt(size = 512) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(101);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 8, v = (y / size) * 8;
      const grit = tileFbm(u * 6, v * 6, 48, 3, 7);
      const macro = tileFbm(u * 1.1, v * 1.1, 9, 3, 21);
      // 深色沥青：基础亮度 48~104（比之前明显更深，白线对比更强烈）
      let shade = 48 + grit * 34 + macro * 22;
      // 细砂粒
      shade += (rnd() - 0.5) * 22;
      // 裂纹
      const crack = Math.abs(tileFbm(u * 2.2 + 4, v * 2.2, 18, 3, 55) - 0.5);
      if (crack < 0.014) shade *= 0.6;
      const i = (y * size + x) * 4;
      d[i] = shade * 0.96;
      d[i + 1] = shade * 0.99;
      d[i + 2] = shade * 1.04;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const normal = normalFromHeight((x, y) => {
    const u = (x / size) * 8, v = (y / size) * 8;
    return tileFbm(u * 7, v * 7, 56, 3, 7) * 0.7 + tileFbm(u * 1.2, v * 1.2, 10, 2, 21) * 0.3;
  }, 256, 1.6);

  const roughCanvas = makeCanvas(size, size);
  const rctx = roughCanvas.getContext('2d');
  const rimg = rctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 8, v = (y / size) * 8;
      const r = 150 + tileFbm(u * 4, v * 4, 32, 3, 91) * 70;
      const i = (y * size + x) * 4;
      rimg.data[i] = rimg.data[i + 1] = rimg.data[i + 2] = r;
      rimg.data[i + 3] = 255;
    }
  }
  rctx.putImageData(rimg, 0, 0);
  return { map: dataTexture(c), normalMap: normal, roughnessMap: dataTexture(roughCanvas, false) };
}

// ---------------------------------------------------------------- 木板 / 桥面
export function makeWood(size = 512) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const planks = 8;
  const ph = size / planks;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pi = Math.floor(y / ph);
      const inPlank = (y - pi * ph) / ph;
      const seedv = pi * 3.77;
      const grain = tileFbm((x / size) * 26, (y / size) * 3 + seedv, 26, 3, pi + 3);
      const rings = Math.sin((x / size) * 34 + grain * 7) * 0.5 + 0.5;
      let shade = 96 + grain * 44 + rings * 20;
      // 板缝
      if (inPlank < 0.045 || inPlank > 0.955) shade *= 0.42;
      // 木节
      const knot = Math.hypot(((x / size) * 14) % 7 - 3.5, ((y / size) * 26 + pi) % 13 - 6.5);
      if (knot < 0.35) shade *= 0.62;
      // 风化色偏
      const i = (y * size + x) * 4;
      d[i] = shade * 1.06;
      d[i + 1] = shade * 0.86;
      d[i + 2] = shade * 0.62;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // 垂直方向的板缝压暗
  const normal = normalFromHeight((x, y) => {
    const pi = Math.floor(y / ph);
    const inPlank = (y - pi * ph) / ph;
    let hh = tileFbm((x / size) * 26, (y / size) * 3 + pi * 3.77, 26, 3, pi + 3) * 0.35;
    if (inPlank < 0.05 || inPlank > 0.95) hh -= 0.9;
    return hh;
  }, 256, 2.2);
  return { map: dataTexture(c), normalMap: normal };
}

// ---------------------------------------------------------------- 草地 / 地表
export function makeGround(size = 512) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(313);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 10, v = (y / size) * 10;
      const patch = tileFbm(u * 0.9, v * 0.9, 9, 3, 5);
      const blade = tileFbm(u * 14, v * 9, 140, 2, 17);
      const dry = tileFbm(u * 0.5 + 11, v * 0.5, 5, 2, 41);
      let g = 0.30 + patch * 0.22 + blade * 0.20;
      let r = 0.20 + patch * 0.14 + dry * 0.30 + blade * 0.06;
      let b = 0.10 + patch * 0.08 + blade * 0.05;
      const n = (rnd() - 0.5) * 0.07;
      r += n; g += n; b += n;
      // 少量土斑
      if (dry > 0.66) { r = 0.34 + dry * 0.12; g = 0.27 + dry * 0.08; b = 0.18; }
      const i = (y * size + x) * 4;
      d[i] = Math.min(255, r * 255);
      d[i + 1] = Math.min(255, g * 255);
      d[i + 2] = Math.min(255, b * 255);
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const normal = normalFromHeight((x, y) => {
    const u = (x / size) * 10, v = (y / size) * 10;
    return tileFbm(u * 14, v * 9, 140, 2, 17) * 0.6 + tileFbm(u * 3, v * 3, 30, 2, 5) * 0.4;
  }, 256, 1.2);
  return { map: dataTexture(c), normalMap: normal };
}

// ---------------------------------------------------------------- 岩石
export function makeRock(size = 512) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(717);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 6, v = (y / size) * 6;
      const strata = Math.sin(v * 6.5 + tileFbm(u * 1.5, v * 1.5, 15, 3, 9) * 4) * 0.5 + 0.5;
      const rough = tileFbm(u * 5, v * 5, 30, 4, 23);
      let shade = 74 + strata * 34 + rough * 50;
      shade += (rnd() - 0.5) * 18;
      const i = (y * size + x) * 4;
      d[i] = shade * 1.02;
      d[i + 1] = shade * 0.99;
      d[i + 2] = shade * 0.93;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const normal = normalFromHeight((x, y) => {
    const u = (x / size) * 6, v = (y / size) * 6;
    return tileFbm(u * 5, v * 5, 30, 4, 23);
  }, 256, 2.4);
  return { map: dataTexture(c), normalMap: normal };
}

// ---------------------------------------------------------------- 沙滩
export function makeSand(size = 256) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(929);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 8, v = (y / size) * 8;
      const ripple = Math.sin(u * 5 + tileFbm(u * 1.2, v * 1.2, 12, 2, 3) * 6) * 0.5 + 0.5;
      const grain = tileFbm(u * 20, v * 20, 160, 2, 61);
      let shade = 168 + ripple * 14 + grain * 26 + (rnd() - 0.5) * 16;
      const i = (y * size + x) * 4;
      d[i] = shade * 1.0;
      d[i + 1] = shade * 0.94;
      d[i + 2] = shade * 0.80;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const normal = normalFromHeight((x, y) => {
    const u = (x / size) * 8, v = (y / size) * 8;
    return Math.sin(u * 5 + tileFbm(u * 1.2, v * 1.2, 12, 2, 3) * 6) * 0.5 + tileFbm(u * 20, v * 20, 160, 2, 61) * 0.2;
  }, size, 0.9);
  return { map: dataTexture(c), normalMap: normal };
}

// ---------------------------------------------------------------- 混凝土 / 人行道
export function makeConcrete(size = 256) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(451);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 4, v = (y / size) * 4;
      const n = tileFbm(u * 4, v * 4, 16, 3, 13);
      let shade = 150 + n * 40 + (rnd() - 0.5) * 12;
      // 分块缝
      const bx = (x / size) * 4 % 1, by = (y / size) * 4 % 1;
      if (bx < 0.03 || by < 0.03) shade *= 0.72;
      const i = (y * size + x) * 4;
      d[i] = shade; d[i + 1] = shade * 0.99; d[i + 2] = shade * 0.96;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { map: dataTexture(c) };
}

// ---------------------------------------------------------------- 水面法线
export function makeWaterNormal(size = 256) {
  const normal = normalFromHeight((x, y) => {
    const u = x / size, v = y / size;
    let h = 0;
    h += Math.sin((u * 7 + v * 3) * TAU) * 0.30;
    h += Math.sin((u * -4 + v * 9) * TAU) * 0.22;
    h += Math.sin((u * 13 + v * -11) * TAU) * 0.12;
    h += tileFbm(u * 24, v * 24, 24, 3, 77) * 0.36;
    return h;
  }, size, 1.1);
  return normal;
}

/** 细浪（第二个方向，用于叠加流动） */
export function makeWaterNormal2(size = 256) {
  return normalFromHeight((x, y) => {
    const u = x / size, v = y / size;
    let h = 0;
    h += Math.sin((u * -9 + v * 5) * TAU) * 0.26;
    h += Math.sin((u * 5 + v * 15) * TAU) * 0.18;
    h += tileFbm(u * 31, v * 17, 31, 3, 131) * 0.4;
    return h;
  }, size, 0.9);
}

// ---------------------------------------------------------------- 树叶 / 草叶（带 alpha）
export function makeLeafTexture(size = 256) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  const rnd = mulberry32(1234);
  for (let i = 0; i < 46; i++) {
    const cx = rnd() * size, cy = rnd() * size;
    const r = size * (0.055 + rnd() * 0.075);
    const g = ctx.createRadialGradient(cx, cy, r * 0.2, cx, cy, r);
    const tint = 0.55 + rnd() * 0.45;
    g.addColorStop(0, `rgba(${Math.round(96 * tint)},${Math.round(160 * tint)},${Math.round(72 * tint)},1)`);
    g.addColorStop(1, `rgba(${Math.round(40 * tint)},${Math.round(92 * tint)},${Math.round(36 * tint)},1)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(cx, cy, r, r * (0.5 + rnd() * 0.4), rnd() * TAU, 0, TAU);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export function makeGrassTuftTexture(size = 128) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  const rnd = mulberry32(5678);
  for (let i = 0; i < 34; i++) {
    const bx = size * (0.12 + rnd() * 0.76);
    const h = size * (0.35 + rnd() * 0.6);
    const lean = (rnd() - 0.5) * size * 0.3;
    ctx.strokeStyle = `rgba(${70 + rnd() * 60},${120 + rnd() * 70},${48 + rnd() * 40},${0.75 + rnd() * 0.25})`;
    ctx.lineWidth = 1 + rnd() * 2.2;
    ctx.beginPath();
    ctx.moveTo(bx, size);
    ctx.quadraticCurveTo(bx + lean * 0.4, size - h * 0.6, bx + lean, size - h);
    ctx.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ---------------------------------------------------------------- 树皮
export function makeBark(size = 256) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const rnd = mulberry32(8181);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 6, v = (y / size) * 3;
      const streak = tileFbm(u * 6, v * 0.8, 36, 3, 31);
      const rough = tileFbm(u * 16, v * 4, 96, 3, 57);
      let shade = 58 + streak * 46 + rough * 26 + (rnd() - 0.5) * 14;
      const i = (y * size + x) * 4;
      d[i] = shade * 1.1; d[i + 1] = shade * 0.95; d[i + 2] = shade * 0.78;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const normal = normalFromHeight((x, y) => {
    const u = (x / size) * 6, v = (y / size) * 3;
    return tileFbm(u * 16, v * 4, 96, 3, 57) * 0.6 + tileFbm(u * 6, v * 0.8, 36, 3, 31) * 0.4;
  }, 256, 2.6);
  return { map: dataTexture(c), normalMap: normal };
}

// ---------------------------------------------------------------- 建筑外墙
/**
 * 小镇建筑立面：统一按「1 个底层店面 + 2 个居住层」构思，
 * 贴到 2~3 层的房子上，层高与窗格尺度才对得上。
 * variant: 0 灰泥+木格窗  1 浅色涂料+百叶  2 红砖
 */
export function makeFacade(variant, w = 512, h = 240) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  const rnd = mulberry32(2000 + variant * 97);

  // 整幅「正好三层楼」的立面：一张贴图 1:1 铺满整面墙（repeat = 1,1），
  // 不再平铺/拉伸。房子高度固定 = 3 × 层高，贴图高度正好等于房子高度。
  const FLOORS = 3;                 // 底层店面 + 2 层居住
  const floorH = h / FLOORS;
  const base = ['#ddd3c2', '#e6dfd0', '#a8664d'][variant];

  // 墙体底色 + 细微污渍
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 260; i++) {
    ctx.fillStyle = `rgba(0,0,0,${rnd() * 0.035})`;
    ctx.fillRect(rnd() * w, rnd() * h, 10 + rnd() * 20, 10 + rnd() * 20);
  }

  // 砖纹（仅 variant 2）
  if (variant === 2) {
    const bh = Math.max(6, Math.round(floorH / 26)), bw = Math.round(bh * 2.4);
    for (let y = 0, row = 0; y < h; y += bh, row++) {
      for (let x = -bw; x < w; x += bw) {
        const ox = (row % 2) * (bw / 2);
        const sh = 0.84 + rnd() * 0.3;
        ctx.fillStyle = `rgba(${Math.round(150 * sh)},${Math.round(92 * sh)},${Math.round(72 * sh)},0.55)`;
        ctx.fillRect(x + ox + 1, y + 1, bw - 2, bh - 2);
      }
    }
  }

  // 楼层分隔线（檐口/腰线）
  for (let f = 1; f < FLOORS; f++) {
    const y = f * floorH;
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillRect(0, y - 5, w, 3);
    ctx.fillStyle = 'rgba(0,0,0,0.16)';
    ctx.fillRect(0, y - 2, w, 4);
  }
  // 顶部檐口
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillRect(0, 0, w, 8);
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  ctx.fillRect(0, 8, w, 4);

  // 长条联排：整面墙约 26m 长 / 10.2m 高，横向排 6 个开间
  const cols = 6;
  const padL = w * 0.035, padR = w * 0.035;
  const span = w - padL - padR;
  // ---- 上层居住层（含 2 层）：大窗 + 窗台 + 百叶
  for (let f = 0; f < FLOORS - 1; f++) {
    const y0 = f * floorH;
    for (let cx = 0; cx < cols; cx++) {
      const cw = span / cols;
      const ww = cw * 0.54, hh = floorH * 0.48;
      const x = padL + (cx + 0.5) * cw - ww / 2;
      const y = y0 + floorH * 0.28;

      // 窗套
      ctx.fillStyle = 'rgba(250,248,242,0.95)';
      ctx.fillRect(x - 5, y - 5, ww + 10, hh + 10);
      // 玻璃
      const g = ctx.createLinearGradient(x, y, x + ww, y + hh);
      const lit = rnd() > 0.86;
      if (lit) {
        g.addColorStop(0, '#ffecc4');
        g.addColorStop(1, '#c9974f');
      } else {
        g.addColorStop(0, '#6d93ad');
        g.addColorStop(0.45, '#33526a');
        g.addColorStop(1, '#16262f');
      }
      ctx.fillStyle = g;
      ctx.fillRect(x, y, ww, hh);
      // 窗格十字
      ctx.fillStyle = 'rgba(245,240,232,0.85)';
      ctx.fillRect(x + ww / 2 - 1.5, y, 3, hh);
      ctx.fillRect(x, y + hh * 0.45, ww, 3);
      // 窗台
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(x - 7, y + hh + 5, ww + 14, 5);
      ctx.fillStyle = 'rgba(0,0,0,0.2)';
      ctx.fillRect(x - 7, y + hh + 10, ww + 14, 3);
      // 百叶（variant 1 的偶数开间）
      if (variant === 1 && cx % 2 === 0) {
        ctx.fillStyle = 'rgba(90,120,100,0.75)';
        for (let k = 0; k < 9; k++) ctx.fillRect(x - 2, y + 4 + k * (hh / 10), 4, 2.5);
      }
    }
  }

  // ---- 底层店面：一长排"店招雨篷 + 橱窗 + 门"，符合长条联排的观感
  const gy = (FLOORS - 1) * floorH;
  // 店面上沿雨篷带（横贯整面墙）
  ctx.fillStyle = variant === 2 ? '#2f5d4a' : '#8a4a3f';
  ctx.fillRect(0, gy + 1, w, floorH * 0.10);
  ctx.fillStyle = 'rgba(255,255,255,0.20)';
  for (let i = 0; i < w / 26; i++) {
    ctx.fillRect(Math.round(i * 26), gy + 1, 13, floorH * 0.10);
  }
  // 橱窗 / 门交替：每开间一个（偶数开间当门，奇数当橱窗）
  const bayW = span / cols;
  for (let cx = 0; cx < cols; cx++) {
    const bx = padL + cx * bayW;
    const isDoor = cx === 2 || cx === 4;
    const sw = bayW * 0.62;
    const sh = floorH * 0.50;
    const sx = bx + (bayW - sw) / 2;
    const sy = gy + floorH - sh - floorH * 0.08;
    // 窗套/门套
    ctx.fillStyle = 'rgba(250,248,242,0.92)';
    ctx.fillRect(sx - 5, sy - 5, sw + 10, sh + 10);
    if (isDoor) {
      const dg = ctx.createLinearGradient(sx, 0, sx + sw, 0);
      dg.addColorStop(0, '#6c5239');
      dg.addColorStop(0.5, '#8a6a4a');
      dg.addColorStop(1, '#5a4330');
      ctx.fillStyle = dg;
      ctx.fillRect(sx, sy, sw, sh);
      // 门把手
      ctx.fillStyle = '#d8c07a';
      ctx.beginPath();
      ctx.arc(sx + sw * 0.80, sy + sh * 0.5, 3, 0, Math.PI * 2);
      ctx.fill();
    } else {
      const sg = ctx.createLinearGradient(sx, sy, sx + sw * 0.6, sy + sh);
      sg.addColorStop(0, '#8fb0c4');
      sg.addColorStop(0.55, '#42647d');
      sg.addColorStop(1, '#1e3442');
      ctx.fillStyle = sg;
      ctx.fillRect(sx, sy, sw, sh);
      // 橱窗内暖光
      ctx.fillStyle = 'rgba(255,220,150,0.35)';
      ctx.fillRect(sx + 3, sy + sh * 0.55, sw - 6, sh * 0.33);
      // 中梃
      ctx.fillStyle = 'rgba(240,236,228,0.8)';
      ctx.fillRect(sx + sw / 2 - 1.5, sy, 3, sh);
    }
  }
  // 雨篷阴影
  const sh2 = ctx.createLinearGradient(0, gy + floorH * 0.12, 0, gy + floorH * 0.22);
  sh2.addColorStop(0, 'rgba(0,0,0,0.26)');
  sh2.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = sh2;
  ctx.fillRect(0, gy + floorH * 0.11, w, floorH * 0.11);

  return dataTexture(c);
}

// ---------------------------------------------------------------- 商场玻璃幕墙
/**
 * 牛奶缤纷城的幕墙：蓝色反光玻璃 + 竖向明框，可平铺（wrap = Repeat）。
 * 整幅是"窗格阵列"，因此 repeat 多少都不会出现接缝错位。
 */
export function makeMallGlass(size = 512) {
  const W = size, H = size;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  const rnd = mulberry32(6060);

  // 玻璃底色：自上而下由浅蓝到深蓝（模拟天空反射）
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#8fc4de');
  bg.addColorStop(0.35, '#4d8fb4');
  bg.addColorStop(0.72, '#2c6688');
  bg.addColorStop(1, '#1b4661');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 窗格：4 列 × 4 行，每格是一个独立的玻璃板
  const COLS = 4, ROWS = 4;
  const cw = W / COLS, ch = H / ROWS;
  for (let r = 0; r < ROWS; r++) {
    for (let col = 0; col < COLS; col++) {
      const x = col * cw, y = r * ch;
      // 每块玻璃略微不同的色调（反射角差异）
      const t = 0.86 + rnd() * 0.30;
      ctx.fillStyle = `rgba(${Math.round(74 * t)},${Math.round(140 * t)},${Math.round(178 * t)},0.55)`;
      ctx.fillRect(x + 2, y + 2, cw - 4, ch - 4);
      // 斜向高光条（玻璃反射）
      const g = ctx.createLinearGradient(x, y, x + cw, y + ch);
      g.addColorStop(0, 'rgba(210,238,252,0.42)');
      g.addColorStop(0.42, 'rgba(210,238,252,0.06)');
      g.addColorStop(0.58, 'rgba(255,255,255,0.0)');
      g.addColorStop(1, 'rgba(150,195,220,0.20)');
      ctx.fillStyle = g;
      ctx.fillRect(x + 2, y + 2, cw - 4, ch - 4);
      // 少量窗内暗部（有人/家具的暗示，避免全部一样亮）
      if (rnd() > 0.72) {
        ctx.fillStyle = `rgba(18,44,62,${0.18 + rnd() * 0.22})`;
        ctx.fillRect(x + cw * 0.12, y + ch * 0.42, cw * (0.3 + rnd() * 0.4), ch * 0.44);
      }
    }
  }

  // 竖向明框（浅色铝框，最显眼的"玻璃幕墙"特征）
  for (let col = 0; col <= COLS; col++) {
    const x = col * cw;
    ctx.fillStyle = 'rgba(226,234,240,0.95)';
    ctx.fillRect(x - 3, 0, 6, H);
    ctx.fillStyle = 'rgba(0,0,0,0.20)';
    ctx.fillRect(x + 3, 0, 2, H);
  }
  // 横向层间框（较细）
  for (let r = 0; r <= ROWS; r++) {
    const y = r * ch;
    ctx.fillStyle = 'rgba(206,218,228,0.85)';
    ctx.fillRect(0, y - 2, W, 4);
  }

  const t = dataTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

// ---------------------------------------------------------------- 屋顶
export function makeRoofTexture(size = 256) {
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 8, v = (y / size) * 8;
      const wave = (Math.sin(v * Math.PI * 2 * 3) * 0.5 + 0.5) * 0.3;
      const n = tileFbm(u * 6, v * 6, 48, 3, 71) * 0.7 + wave;
      const shade = 78 + n * 44;
      const i = (y * size + x) * 4;
      d[i] = shade * 1.0; d[i + 1] = shade * 0.96; d[i + 2] = shade * 0.92;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return dataTexture(c);
}

// ---------------------------------------------------------------- 天空全景（等距圆柱）
export function makeSkyEquirect(size = 1024, sunDir) {
  const W = size, H = size / 2;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(W, H);
  const d = img.data;
  const rnd = mulberry32(4242);

  const sunX = sunDir.x, sunY = sunDir.y, sunZ = sunDir.z;
  const sunLen = Math.hypot(sunX, sunY, sunZ);
  const sx = sunX / sunLen, sy = sunY / sunLen, sz = sunZ / sunLen;

  for (let y = 0; y < H; y++) {
    const v = y / H;
    const theta = v * Math.PI;           // 0=天顶
    const st = Math.sin(theta), ct = Math.cos(theta);
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const phi = u * TAU;
      // 与 SphereGeometry 一致的方向
      const dx = -Math.cos(phi) * st;
      const dy = ct;
      const dz = Math.sin(phi) * st;

      const elev = dy;                    // -1..1
      let r, g, b;
      if (elev >= 0) {
        const t = Math.pow(elev, 0.62);
        r = 0.36 + (0.18 - 0.36) * t;
        g = 0.55 + (0.42 - 0.55) * t;
        b = 0.76 + (0.74 - 0.76) * t;
        // 地平线雾带
        const hz = Math.exp(-elev * 9.0);
        r += hz * 0.26; g += hz * 0.20; b += hz * 0.10;
      } else {
        const t = Math.min(1, -elev * 6);
        r = 0.66 * (1 - t) + 0.18 * t;
        g = 0.68 * (1 - t) + 0.26 * t;
        b = 0.70 * (1 - t) + 0.32 * t;
      }

      // 太阳与光晕
      const cosS = dx * sx + dy * sy + dz * sz;
      if (cosS > 0.9994) {
        r = 1.0; g = 0.98; b = 0.92;
      } else if (cosS > 0) {
        const glow = Math.pow(cosS, 220) * 1.5 + Math.pow(cosS, 18) * 0.30 + Math.pow(cosS, 4) * 0.10;
        r += glow * 1.0; g += glow * 0.86; b += glow * 0.62;
      }

      // 云层（只在上半球）
      if (elev > 0.02) {
        const cu = u * 26, cv = v * 9;
        const n1 = fbm2(cu * 0.9, cv * 1.6, 4);
        const n2 = fbm2(cu * 2.3 + 40, cv * 3.4 + 12, 3);
        let cover = (n1 * 0.72 + n2 * 0.28 - 0.50) * 3.4;
        cover *= Math.min(1, elev * 5.5);
        if (cover > 0) {
          const c2 = Math.min(1, cover);
          const shade = 0.72 + 0.28 * Math.min(1, cover * 1.6);
          const cr = 1.0 * shade, cg = 0.99 * shade, cb = 0.97 * shade;
          r = r + (cr - r) * c2;
          g = g + (cg - g) * c2;
          b = b + (cb - b) * c2;
          // 云被太阳照亮的边缘
          if (cosS > 0.4) {
            const rim = Math.pow(cosS, 8) * 0.5 * c2;
            r += rim; g += rim * 0.92; b += rim * 0.75;
          }
        }
      }

      const i4 = (y * W + x) * 4;
      d[i4] = Math.min(255, r * 255);
      d[i4 + 1] = Math.min(255, g * 255);
      d[i4 + 2] = Math.min(255, b * 255);
      d[i4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  void rnd;
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------- 商场招牌
/**
 * 招牌贴图。宽高比必须与牌子平面的宽高比一致（由调用方传入），
 * 否则文字会被拉伸/超出牌子边界。
 * 之前固定 H = size/2（2:1），而牌子是 23.4 x 5.0（4.68:1），
 * 文字按 2:1 画好后被横向压扁，同时 5 个字的实际宽度 1125px > 画布 1024px，
 * 结果是「文字长度超出牌子」。
 */
export function makeMallSign(size = 1024, aspect = 4.68) {
  const W = Math.max(256, Math.round(size));
  const H = Math.max(96, Math.round(W / aspect));
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');

  // 深色石材底
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#20272e');
  bg.addColorStop(1, '#10161b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 只保留中文「牛奶缤纷城」（去掉牛奶瓶图标与英文）
  const text = '牛奶缤纷城';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';

  // 先按占画布宽度算字号，再用 measureText 精确回收，
  // 保证文字总宽 <= 画布宽度的 78%（左右各留 11% 边距），永不溢出。
  const maxTextW = W * 0.78;
  let fontPx = Math.round(H * 0.52);
  const family = '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif';
  ctx.font = `bold ${fontPx}px ${family}`;
  const measured = ctx.measureText(text).width || fontPx * text.length;
  if (measured > maxTextW) {
    fontPx = Math.floor((fontPx * maxTextW) / measured);
    ctx.font = `bold ${fontPx}px ${family}`;
  }
  // 双保险：仍然超出就继续压（部分环境 measureText 返回 0）
  let guard = 0;
  while (guard++ < 24) {
    const w = ctx.measureText(text).width || fontPx * text.length;
    if (w <= maxTextW) break;
    fontPx = Math.floor(fontPx * 0.94);
    ctx.font = `bold ${fontPx}px ${family}`;
  }

  ctx.shadowColor = 'rgba(140,205,255,0.65)';
  ctx.shadowBlur = Math.max(2, Math.round(H * 0.07));
  ctx.fillText(text, W * 0.5, H * 0.50);
  ctx.shadowBlur = 0;

  // 底部灯带
  const band = ctx.createLinearGradient(0, H * 0.86, 0, H);
  band.addColorStop(0, 'rgba(120,200,255,0)');
  band.addColorStop(1, 'rgba(120,200,255,0.5)');
  ctx.fillStyle = band;
  ctx.fillRect(0, H * 0.86, W, H * 0.14);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.userData = { fontPx, maxTextW, W, H };
  return tex;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ---------------------------------------------------------------- 统一入口
/**
 * 贴图生成任务列表。每项独立生成一张贴图 —— 主线程分段执行，
// 避免一次性占用 1s+ 导致页面「无响应」。
 */
function textureTasks(q) {
  const s = Math.max(128, Math.min(512, q.textureSize));
  const facadeW = Math.max(256, Math.round(s * 2));
  const facadeH = Math.round(facadeW * (480 / 1024));
  const skySize = q.textureSize >= 1024 ? 2048 : q.textureSize >= 512 ? 1024 : 512;
  const SIGN_ASPECT = 23.4 / 5.0;

  return [
    ['asphalt', () => makeAsphalt(s)],
    ['wood', () => makeWood(s)],
    ['ground', () => makeGround(s)],
    ['rock', () => makeRock(Math.round(s * 0.75))],
    ['sand', () => makeSand(Math.round(s * 0.5))],
    ['concrete', () => makeConcrete(Math.round(s * 0.5))],
    ['bark', () => makeBark(Math.round(s * 0.5))],
    ['roof', () => makeRoofTexture(Math.round(s * 0.5))],
    ['facade0', () => makeFacade(0, facadeW, facadeH)],
    ['facade1', () => makeFacade(1, facadeW, facadeH)],
    ['facade2', () => makeFacade(2, facadeW, facadeH)],
    ['leaf', () => makeLeafTexture(Math.round(s * 0.5))],
    ['grass', () => makeGrassTuftTexture(128)],
    ['waterN', () => makeWaterNormal(q.waterDetail >= 2 ? 256 : 128)],
    ['waterN2', () => makeWaterNormal2(q.waterDetail >= 2 ? 256 : 128)],
    ['sky', () => makeSkyEquirect(skySize, { x: 0.46, y: 0.4, z: -0.79 })],
    ['mallSign', () => makeMallSign(q.textureSize >= 512 ? 1024 : 512, SIGN_ASPECT)],
    ['mallGlass', () => makeMallGlass(q.textureSize >= 512 ? 512 : 256)],
  ];
}

function packTextures(acc) {
  return {
    asphalt: acc.asphalt, wood: acc.wood, ground: acc.ground, rock: acc.rock,
    sand: acc.sand, concrete: acc.concrete, bark: acc.bark, roof: acc.roof,
    facade: [acc.facade0, acc.facade1, acc.facade2],
    leaf: acc.leaf, grass: acc.grass,
    waterN: acc.waterN, waterN2: acc.waterN2,
    sky: acc.sky, mallSign: acc.mallSign, mallGlass: acc.mallGlass,
    adUrl: './iwuji_ad.jpg',
  };
}

/**
 * 分片生成整套贴图：每张之间让出主线程。
 * @param {object} q 画质对象
 * @param {(done:number,total:number,name:string)=>void} onProgress
 */
export async function buildTextureSetAsync(q, onProgress) {
  const tasks = textureTasks(q);
  const acc = {};
  for (let i = 0; i < tasks.length; i++) {
    const [name, fn] = tasks[i];
    acc[name] = fn();
    if (onProgress) onProgress(i + 1, tasks.length, name);
    await new Promise((r) => setTimeout(r, 0));
  }
  return packTextures(acc);
}

/** 同步版本（测试/兜底用） */
export function buildTextureSet(q) {
  const acc = {};
  for (const [name, fn] of textureTasks(q)) acc[name] = fn();
  return packTextures(acc);
}

export function disposeTextureSet(ts) {
  if (!ts) return;
  const seen = new Set();
  const walk = (v) => {
    if (!v) return;
    if (v.isTexture) { if (!seen.has(v)) { seen.add(v); v.dispose(); } return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(ts);
}
