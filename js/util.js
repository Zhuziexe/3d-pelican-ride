// 通用数学 / 噪声 / 画布贴图 / 资源释放
import * as THREE from 'three';

export const TAU = Math.PI * 2;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

function hash2(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

export function noise2(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

export function fbm2(x, y, oct = 4) {
  let sum = 0, amp = 0.5, freq = 1, norm = 0;
  for (let i = 0; i < oct; i++) {
    sum += amp * noise2(x * freq + i * 17.3, y * freq - i * 9.1);
    norm += amp;
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum / norm;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

const CN_FONT = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB",sans-serif';

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** 巨型商场外墙贴图：牛奶图标 + 中文“牛奶缤纷城” */
export function makeMallTexture() {
  const W = 1024, H = 512;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#fdf8ec');
  bg.addColorStop(1, '#e6dcc8');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#1f6fa8';
  ctx.fillRect(0, 0, W, 74);
  ctx.fillStyle = '#eaf5ff';
  ctx.font = `bold 32px ${CN_FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('MILK CITY MALL · 城市生活中心', 34, 40);

  // ---- 牛奶瓶图标 ----
  const bx = 90, by = 128, bw = 132, bh = 214;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#bfd2df';
  ctx.lineWidth = 4;
  roundRect(ctx, bx, by + 46, bw, bh - 46, 18);
  ctx.fill(); ctx.stroke();
  roundRect(ctx, bx + 26, by + 2, bw - 52, 52, 12);
  ctx.fillStyle = '#3b8fd0'; ctx.fill();
  ctx.strokeStyle = '#2a6c9f'; ctx.stroke();
  ctx.fillStyle = '#f7fbfe';
  roundRect(ctx, bx + 10, by + 84, bw - 20, bh - 96, 14);
  ctx.fill();
  ctx.fillStyle = '#ffcf5c';
  roundRect(ctx, bx + 8, by + 130, bw - 16, 62, 10);
  ctx.fill();
  ctx.fillStyle = '#1f4d70';
  ctx.font = `bold 30px ${CN_FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText('MILK', bx + bw / 2, by + 164);
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  roundRect(ctx, bx + 18, by + 60, 14, bh - 80, 7);
  ctx.fill();

  // ---- 中文主标题 ----
  ctx.textAlign = 'left';
  ctx.fillStyle = '#14405f';
  ctx.font = `bold 104px ${CN_FONT}`;
  ctx.fillText('牛奶缤纷城', 280, 222);
  ctx.fillStyle = '#3b8fd0';
  ctx.font = `bold 38px ${CN_FONT}`;
  ctx.fillText('MILK  PLANET', 288, 288);
  ctx.fillStyle = '#7b6a52';
  ctx.font = `26px ${CN_FONT}`;
  ctx.fillText('一层生鲜 · 二层童趣 · 三层美食 · 顶层牧场', 288, 338);

  // ---- 窗户 ----
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = '#cfe4f2';
    roundRect(ctx, 58 + i * 118, 396, 92, 74, 8);
    ctx.fill();
    ctx.strokeStyle = '#b4cfe0';
    ctx.lineWidth = 3;
    roundRect(ctx, 58 + i * 118, 396, 92, 74, 8);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(59,143,208,0.16)';
  ctx.beginPath(); ctx.arc(952, 112, 46, 0, TAU); ctx.fill();
  ctx.beginPath(); ctx.arc(900, 70, 22, 0, TAU); ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export function makeWindowTexture() {
  const c = makeCanvas(64, 64);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#d9ecfa';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#79a6c6';
  ctx.fillRect(4, 4, 56, 56);
  ctx.fillStyle = '#eaf6ff';
  ctx.fillRect(8, 8, 44, 20);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 回收一棵对象树（几何体 / 材质 / 纹理） */
export function disposeObject(root, keepTextures) {
  if (!root) return;
  const textures = new Set();
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : null;
    if (!mats) return;
    for (const m of mats) {
      if (!m) continue;
      for (const key of ['map', 'emissiveMap', 'alphaMap', 'normalMap']) {
        if (m[key]) textures.add(m[key]);
      }
      m.dispose();
    }
  });
  if (!keepTextures) for (const t of textures) t.dispose();
}
