// 时间系统：按小时解析出「天空 / 光照 / 雾 / 曝光」参数。
//
// 设计要点：
// 1) 用「关键帧 + 平滑插值」而不是 if/else 硬切 —— 这样时间连续变化时，
//    天空和光照也是连续的，不会出现黄昏突然变夜晚那种跳变。
// 2) 天空球不再用 CPU 生成的贴图，改成着色器实时算。
//    之前每换一个天空状态就要重画一张 1024x512 的全景贴图（上百毫秒），
//    只能做成硬切；改成着色器后每帧只是改几个 uniform，完全平滑且零开销。
// 3) 天空输出的就是「显示空间 sRGB 值」，不做色调映射 —— 与原实现
//    （CanvasTexture + toneMapped:false）观感一致。
import * as THREE from 'three';
import { smoothstep } from './util.js';

/** 一整天真实耗时（秒）：越大流逝越慢 */
export const DAY_SECONDS = 420;
/** 自动流逝速度（游戏小时 / 真实秒） */
export const HOURS_PER_SECOND = 24 / DAY_SECONDS;

/** 默认时间：下午 2:30，太阳高度/方位与原来调好的画面接近 */
export const DEFAULT_HOUR = 14.5;

/**
 * 太阳方位偏移。原场景的太阳在 -z 方向（北侧山脉后面），
 * 这里把整条日弧旋转过去，避免改变已经调好的光照氛围。
 */
const SUN_AZ_OFFSET = -3.05;

/**
 * 关键帧表。相邻两帧之间按 smoothstep 插值。
 * zen/hor/sun 是「显示空间」颜色（直接进着色器）；
 * hs/hg 是半球光的天/地颜色；fog 是雾色；exp 是曝光系数。
 * night 0~1 控制星空与月亮，cloud 0~1 控制云量，star 0~1 控制星亮度。
 */
const KEYS = [
  // 深夜：sunI 此时代表月光强度，留 0.30 让夜景有立体感（不是死黑一片）
  { h: 0.0, zen: 0x05070f, hor: 0x0b1220, sun: 0x2a3f5c, sunI: 0.30,
    hs: 0x1a2436, hg: 0x0a0c10, hi: 0.20, fog: 0x0b1220, exp: 0.96, night: 1.00, cloud: 0.16, star: 1.00 },
  // 夜末微光
  { h: 4.2, zen: 0x0a1020, hor: 0x1d2436, sun: 0x33496a, sunI: 0.30,
    hs: 0x1c2740, hg: 0x0a0c10, hi: 0.24, fog: 0x1d2436, exp: 0.96, night: 0.86, cloud: 0.22, star: 0.80 },
  // 蓝调时刻（日出前）
  { h: 5.6, zen: 0x23324e, hor: 0x6a5a6a, sun: 0xff9a55, sunI: 0.45,
    hs: 0x3a4a6a, hg: 0x2a2620, hi: 0.42, fog: 0x6a5a6a, exp: 1.00, night: 0.48, cloud: 0.34, star: 0.25 },
  // 日出
  { h: 6.6, zen: 0x4a6f9e, hor: 0xffb070, sun: 0xff8f4a, sunI: 1.55,
    hs: 0x6a86ad, hg: 0x4a4038, hi: 0.68, fog: 0xffb070, exp: 1.05, night: 0.12, cloud: 0.42, star: 0.00 },
  // 早晨
  { h: 8.0, zen: 0x3f76b8, hor: 0xdfe6ea, sun: 0xffe8c0, sunI: 2.20,
    hs: 0x9fc2e8, hg: 0x6b7050, hi: 0.80, fog: 0xdfe6ea, exp: 1.05, night: 0.00, cloud: 0.46, star: 0.00 },
  // 正午
  { h: 12.0, zen: 0x2f6fb4, hor: 0xcfdde6, sun: 0xfff2d8, sunI: 2.65,
    hs: 0xbfd9f2, hg: 0x6b7050, hi: 0.85, fog: 0xcfdde6, exp: 1.05, night: 0.00, cloud: 0.50, star: 0.00 },
  // 午后
  { h: 15.0, zen: 0x356fae, hor: 0xd8e2e6, sun: 0xfff0d0, sunI: 2.50,
    hs: 0xbdd4ec, hg: 0x6b7050, hi: 0.84, fog: 0xd8e2e6, exp: 1.05, night: 0.00, cloud: 0.50, star: 0.00 },
  // 金色时刻
  { h: 17.4, zen: 0x4a6ea6, hor: 0xffc98a, sun: 0xffb060, sunI: 1.90,
    hs: 0x8fa8c8, hg: 0x5a4c38, hi: 0.74, fog: 0xffc98a, exp: 1.06, night: 0.04, cloud: 0.46, star: 0.00 },
  // 日落
  { h: 18.6, zen: 0x3d5478, hor: 0xff8a4a, sun: 0xff6a30, sunI: 1.05,
    hs: 0x6a7898, hg: 0x4a3a30, hi: 0.56, fog: 0xff8a4a, exp: 1.05, night: 0.16, cloud: 0.40, star: 0.05 },
  // 暮光
  { h: 19.5, zen: 0x23304f, hor: 0xb3526a, sun: 0xa04030, sunI: 0.35,
    hs: 0x3a4460, hg: 0x1e1a18, hi: 0.34, fog: 0xb3526a, exp: 1.00, night: 0.46, cloud: 0.30, star: 0.28 },
  // 入夜
  { h: 20.6, zen: 0x0c1224, hor: 0x243046, sun: 0x2c4160, sunI: 0.30,
    hs: 0x1e2a40, hg: 0x0c0e12, hi: 0.24, fog: 0x243046, exp: 0.98, night: 0.88, cloud: 0.20, star: 0.80 },
  // 深夜（与 0.0 衔接）
  { h: 22.0, zen: 0x06090f, hor: 0x0d1420, sun: 0x2a3f5c, sunI: 0.30,
    hs: 0x161e2e, hg: 0x08090c, hi: 0.18, fog: 0x0d1420, exp: 0.96, night: 1.00, cloud: 0.14, star: 1.00 },
];

/** 0xRRGGBB -> [r,g,b] 显示空间 0..1 */
function hexToRGB(hex) {
  return [
    ((hex >> 16) & 255) / 255,
    ((hex >> 8) & 255) / 255,
    (hex & 255) / 255,
  ];
}

// 预解析关键帧
const PARSED = KEYS.map((k) => ({
  h: k.h,
  zen: hexToRGB(k.zen),
  hor: hexToRGB(k.hor),
  sunRGB: hexToRGB(k.sun),
  sunColor: new THREE.Color(k.sun),
  hsColor: new THREE.Color(k.hs),
  hgColor: new THREE.Color(k.hg),
  fogColor: new THREE.Color(k.fog),
  fogRGB: hexToRGB(k.fog),
  sunI: k.sunI,
  hi: k.hi,
  exp: k.exp,
  night: k.night,
  cloud: k.cloud,
  star: k.star,
}));

// 月光颜色仅用于水面/环境反射的冷色调参考（方向光颜色来自关键帧）
const MOON_COLOR = new THREE.Color(0x9db4d8);

/** 太阳方向：hour 6 日出、12 正午、18 日落、0 午夜 */
export function sunDirectionAt(hour, out = new THREE.Vector3()) {
  const u = ((hour - 6) / 24) * Math.PI * 2;
  // 高度角：sin(u)，最高压到 0.92 避免太阳直顶天灵盖
  const y = Math.sin(u) * 0.92;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const az = u + SUN_AZ_OFFSET;
  out.set(Math.cos(az) * r, y, Math.sin(az) * r);
  return out.normalize();
}

/** 找到 hour 所在的插值区间（支持跨 0 点回绕） */
function findSegment(hour) {
  const n = PARSED.length;
  for (let i = 0; i < n; i++) {
    const a = PARSED[i];
    const b = PARSED[(i + 1) % n];
    const ah = a.h;
    const bh = i + 1 < n ? b.h : b.h + 24;
    const hh = hour >= ah ? hour : hour + 24;
    if (hh >= ah && hh <= bh) {
      const span = bh - ah;
      const raw = span > 1e-6 ? (hh - ah) / span : 0;
      return { a, b, f: smoothstep(0, 1, raw) };
    }
  }
  return { a: PARSED[0], b: PARSED[0], f: 0 };
}

const lerp = (a, b, t) => a + (b - a) * t;

// 复用的输出对象（调用方必须立即拷贝，不要长期持有引用）
const OUT = {
  hour: 0,
  sunDir: new THREE.Vector3(),
  lightDir: new THREE.Vector3(),
  lightColor: new THREE.Color(),
  lightIntensity: 0,
  hemiSky: new THREE.Color(),
  hemiGround: new THREE.Color(),
  hemiIntensity: 0,
  fogColor: new THREE.Color(),
  zenith: new THREE.Vector3(),   // 显示空间，给天空着色器
  horizon: new THREE.Vector3(),
  sunTint: new THREE.Vector3(),
  exposure: 1,
  night: 0,
  cloud: 0,
  star: 0,
  dayFactor: 0,
};

const _moonDir = new THREE.Vector3();
const _sunDirTmp = new THREE.Vector3();

/**
 * 取某个时刻的全部天空/光照参数。
 * 返回值是复用对象，调用方必须立刻消费（拷贝到自己的状态里）。
 */
export function skyParamsAt(hour) {
  const h = ((hour % 24) + 24) % 24;
  OUT.hour = h;

  const { a, b, f } = findSegment(h);

  // ---- 颜色（显示空间，给天空着色器）
  OUT.zenith.set(
    lerp(a.zen[0], b.zen[0], f),
    lerp(a.zen[1], b.zen[1], f),
    lerp(a.zen[2], b.zen[2], f)
  );
  OUT.horizon.set(
    lerp(a.hor[0], b.hor[0], f),
    lerp(a.hor[1], b.hor[1], f),
    lerp(a.hor[2], b.hor[2], f)
  );
  OUT.sunTint.set(
    lerp(a.sunRGB[0], b.sunRGB[0], f),
    lerp(a.sunRGB[1], b.sunRGB[1], f),
    lerp(a.sunRGB[2], b.sunRGB[2], f)
  );

  const sunI = lerp(a.sunI, b.sunI, f);
  OUT.night = lerp(a.night, b.night, f);
  OUT.cloud = lerp(a.cloud, b.cloud, f);
  OUT.star = lerp(a.star, b.star, f);
  OUT.exposure = lerp(a.exp, b.exp, f);
  OUT.hemiIntensity = lerp(a.hi, b.hi, f);

  // ---- 太阳方向
  sunDirectionAt(h, OUT.sunDir);
  const sy = OUT.sunDir.y;

  // ---- 白天/夜晚权重：只用来决定「方向光朝太阳还是朝月亮」，
  // 以及反射强度。不再用它去乘光强 —— 那样会在地平线附近把光强
  // 从 1.9 硬拽到 0.34，看起来像瞬间天黑。
  const up = smoothstep(-0.06, 0.16, sy);
  OUT.dayFactor = up;

  // 方向光：白天用太阳，夜里用月亮（太阳的反方向）。
  // 方向随 up 平滑旋转，不会出现阴影突然翻转。
  _moonDir.copy(OUT.sunDir).negate();
  _sunDirTmp.copy(OUT.sunDir);
  // 太阳贴地平线时把方向光抬高一点，避免阴影相机被压扁拉长
  if (_sunDirTmp.y < 0.06) { _sunDirTmp.y = 0.06; _sunDirTmp.normalize(); }
  if (_moonDir.y < 0.06) { _moonDir.y = 0.06; _moonDir.normalize(); }
  OUT.lightDir.copy(_moonDir).lerp(_sunDirTmp, up).normalize();

  // 光照颜色/强度：完全由关键帧插值决定。
  // 关键帧里的 sunI 在夜间就是月光强度（0.34），所以这条曲线本身就是连续的，
  // 不需要再乘一个过渡权重。
  OUT.lightColor.copy(a.sunColor).lerp(b.sunColor, f);
  OUT.lightIntensity = sunI;

  // ---- 半球光 / 雾
  OUT.hemiSky.copy(a.hsColor).lerp(b.hsColor, f);
  OUT.hemiGround.copy(a.hgColor).lerp(b.hgColor, f);
  OUT.fogColor.copy(a.fogColor).lerp(b.fogColor, f);

  return OUT;
}

/** 小时 -> "HH:MM" */
export function formatHour(hour) {
  const h = ((hour % 24) + 24) % 24;
  const hh = Math.floor(h);
  const mm = Math.floor((h - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** 时段名称（给 HUD / 提示用） */
export function phaseName(hour) {
  const h = ((hour % 24) + 24) % 24;
  if (h < 4.5) return '深夜';
  if (h < 6.2) return '拂晓';
  if (h < 7.4) return '日出';
  if (h < 11) return '早晨';
  if (h < 13.5) return '正午';
  if (h < 16.5) return '午后';
  if (h < 18.2) return '金色时刻';
  if (h < 19.2) return '日落';
  if (h < 20.4) return '暮光';
  return '夜晚';
}
