// 路线样条 + 地形高度场（共享同一套高度函数，保证路面与地形吻合）
import * as THREE from 'three';
import { ROUTE_POINTS, ZONE_WIDTH, ZONE_LABEL, WATER_LEVEL } from './config.js';
import { fbm2, smoothstep, clamp, lerp } from './util.js';

/** 平滑的地形基面高度（不考虑路面抬升） */
export function terrainBase(x, z) {
  const hills = fbm2(x * 0.0032 + 11.3, z * 0.0032 - 5.7, 5);
  const detail = fbm2(x * 0.013 + 3.1, z * 0.013 + 8.4, 4);
  const micro = fbm2(x * 0.055 - 2.2, z * 0.055 + 4.9, 3);
  let h = (hills - 0.5) * 30 + (detail - 0.5) * 5.0 + (micro - 0.5) * 0.9 + 4.0;

  // 中心区域更平缓（给城市/公园让路），但仍保留起伏
  const r = Math.hypot(x, z);
  const flat = 1 - smoothstep(160, 360, r);
  h = lerp(h, 2.6 + (h - 2.6) * 0.28, flat);

  // 北侧山脉抬升（与远景衔接）
  h += smoothstep(-190, -430, z) * 74;
  h += smoothstep(-320, -600, z) * 88;
  // 两侧山脊
  h += smoothstep(430, 700, Math.abs(x)) * 60;

  // 南侧压向海平面
  const south = smoothstep(190, 330, z);
  h = lerp(h, -7, south);
  // 东侧入海
  const east = smoothstep(400, 640, Math.abs(x));
  h = lerp(h, -5, east);

  // 木桥所在的湖盆（挖深，桥下为水面）
  const ld = Math.hypot(x - LAKE.cx, z - LAKE.cz);
  h -= smoothstep(LAKE.r + 50, LAKE.r * 0.25, ld) * 16;

  return h;
}

// ---------------- 路线样条 ----------------
const curve = new THREE.CatmullRomCurve3(
  ROUTE_POINTS.map((p) => new THREE.Vector3(p.x, 0, p.z)),
  true,
  'centripetal',
  0.5
);

export const ROUTE_LENGTH = curve.getLength();
export const SAMPLE_COUNT = 1200;
const samples = [];
for (let i = 0; i < SAMPLE_COUNT; i++) {
  const t = i / SAMPLE_COUNT;
  const p = curve.getPointAt(t);
  const tan = curve.getTangentAt(t);
  const tanLen = Math.hypot(tan.x, tan.z) || 1;
  samples.push({
    t,
    x: p.x,
    z: p.z,
    tanX: tan.x / tanLen,
    tanZ: tan.z / tanLen,
  });
}

// 分区：按控制段划分并在段末平滑过渡
const N = ROUTE_POINTS.length;
for (let i = 0; i < SAMPLE_COUNT; i++) {
  const s = samples[i];
  const ctrl = s.t * N;
  const idx = Math.floor(ctrl) % N;
  const f = ctrl - Math.floor(ctrl);
  const z = ROUTE_POINTS[idx].zone;
  const nz = ROUTE_POINTS[(idx + 1) % N].zone;
  s.ctrlIdx = idx;
  s.zone = z;
  s.nextZone = nz;
  s.blend = z !== nz ? smoothstep(0.72, 1.0, f) : 0;
}

export function zoneAt(t) {
  const i = clamp(Math.floor(t * SAMPLE_COUNT), 0, SAMPLE_COUNT - 1);
  return samples[i].zone;
}

export function zoneLabelAt(t) {
  return ZONE_LABEL[zoneAt(t)] || '';
}

export function widthAt(t) {
  const i = clamp(Math.floor(t * SAMPLE_COUNT), 0, SAMPLE_COUNT - 1);
  const s = samples[i];
  const a = ZONE_WIDTH[s.zone] ?? 7;
  const b = ZONE_WIDTH[s.nextZone] ?? a;
  return lerp(a, b, s.blend);
}

/** 该 t 是否在桥上（桥面连续覆盖整个桥段，含过渡带） */
export function bridgeWeightAt(t) {
  const i = clamp(Math.floor(t * SAMPLE_COUNT), 0, SAMPLE_COUNT - 1);
  const s = samples[i];
  const a = s.zone === 'bridge' ? 1 : 0;
  const b = s.nextZone === 'bridge' ? 1 : 0;
  return lerp(a, b, s.blend);
}

export function routePointAt(t, out = new THREE.Vector3()) {
  const tt = ((t % 1) + 1) % 1;
  curve.getPointAt(tt, out);
  return out;
}

export function routeTangentAt(t, out = new THREE.Vector3()) {
  const tt = ((t % 1) + 1) % 1;
  const v = curve.getTangentAt(tt, out);
  v.y = 0;
  v.normalize();
  return v;
}

/** 路面高程：控制点 y 平滑插值 */
export function roadHeightAt(t) {
  const tt = ((t % 1) + 1) % 1;
  const ctrl = tt * N;
  const i0 = Math.floor(ctrl) % N;
  const i1 = (i0 + 1) % N;
  const f = ctrl - Math.floor(ctrl);
  const s = f * f * (3 - 2 * f);
  return lerp(ROUTE_POINTS[i0].y, ROUTE_POINTS[i1].y, s);
}

/** 桥面额外抬升（引桥）：桥中段最高，两端落地，保证连续不断 */
export function bridgeLiftAt(t) {
  const w = bridgeWeightAt(t);
  if (w <= 0.001) return 0;
  return w * 1.6;
}

/** 实际骑行路面高度（含桥面抬升） */
export function deckHeightAt(t) {
  return roadHeightAt(t) + bridgeLiftAt(t);
}

/**
 * 桥面覆盖的采样区间（闭环可能跨 0 点，返回若干段）。
 * 判据必须与“沥青路面的排除条件”完全一致，否则两者之间会留出断口。
 */
export const BRIDGE_ON = 0.5;
export function bridgeRuns() {
  const runs = [];
  let cur = null;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const on = bridgeWeightAt(samples[i].t) > BRIDGE_ON;
    if (on) {
      if (!cur) cur = { start: i, end: i };
      else cur.end = i;
    } else if (cur) {
      runs.push(cur);
      cur = null;
    }
  }
  if (cur) {
    if (runs.length && runs[0].start === 0) runs[0].start = cur.start;
    else runs.push(cur);
  }
  return runs;
}

// ---------------- 最近路面点 ----------------
const GRID_CELL = 24;
const grid = new Map();
const gkey = (cx, cz) => cx + ',' + cz;
for (let i = 0; i < SAMPLE_COUNT; i++) {
  const s = samples[i];
  const cx = Math.floor(s.x / GRID_CELL);
  const cz = Math.floor(s.z / GRID_CELL);
  for (let ox = -1; ox <= 1; ox++) {
    for (let oz = -1; oz <= 1; oz++) {
      const k = gkey(cx + ox, cz + oz);
      let arr = grid.get(k);
      if (!arr) { arr = []; grid.set(k, arr); }
      arr.push(i);
    }
  }
}

export function nearestRoadInfo(x, z) {
  const cx = Math.floor(x / GRID_CELL);
  const cz = Math.floor(z / GRID_CELL);
  const cands = grid.get(gkey(cx, cz));
  if (!cands) return { d: 999, t: 0, x: 0, z: 0, roadY: 0, index: 0, bridge: 0 };
  let best = Infinity, bestI = 0;
  for (let k = 0; k < cands.length; k++) {
    const s = samples[cands[k]];
    const dx = x - s.x, dz = z - s.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < best) { best = d2; bestI = cands[k]; }
  }
  const s = samples[bestI];
  return {
    d: Math.sqrt(best), t: s.t, x: s.x, z: s.z,
    roadY: deckHeightAt(s.t), index: bestI, bridge: bridgeWeightAt(s.t),
  };
}

/**
 * 最终地形高度：路面走廊内贴合路高（略低），桥段则压低到水面以下留出净空。
 */
export function terrainHeight(x, z) {
  const base = terrainBase(x, z);
  const info = nearestRoadInfo(x, z);
  const corridor = 30;
  if (info.d < corridor) {
    const k = 1 - smoothstep(4.5, corridor, info.d);
    const target = info.roadY - 0.30;
    let h = lerp(base, target, k * 0.95);
    if (info.bridge > 0.5) {
      let cap = info.roadY - 2.6;
      if (isInLake(x, z)) cap = Math.min(cap, WATER_LEVEL - 1.6);
      if (h > cap) h = lerp(h, cap, Math.min(1, k * 1.7));
    }
    return h;
  }
  return base;
}

/**
 * 地形网格的真实高度（不是解析高度）。
 * 地形是 PlaneGeometry(size,size,res,res) 的三角网格，顶点很少（8m 一格），
 * 网格表面与 terrainHeight() 解析值之间在高差大的地方能差半米以上。
 * 草、灌木、石头如果直接用解析高度摆放，就会“浮在网格上方”或陷进去。
 * 这里按 PlaneGeometry 的精确三角剖分做插值，摆放物才真正贴地。
 */
export function meshHeightAt(x, z, res, size) {
  const half = size / 2;
  const step = size / res;
  const gx = clamp((x + half) / step, 0, res);
  const gz = clamp((z + half) / step, 0, res);
  const ix = Math.min(res - 1, Math.max(0, Math.floor(gx)));
  const iz = Math.min(res - 1, Math.max(0, Math.floor(gz)));
  const u = gx - ix;
  const v = gz - iz;
  const x0 = -half + ix * step, x1 = x0 + step;
  const z0 = -half + iz * step, z1 = z0 + step;
  const h00 = terrainHeight(x0, z0), h10 = terrainHeight(x1, z0);
  const h01 = terrainHeight(x0, z1), h11 = terrainHeight(x1, z1);
  // PlaneGeometry 的剖分对角线：(x0,z1) ~ (x1,z0)
  if (u + v <= 1) return h00 + (h01 - h00) * v + (h10 - h00) * u;
  return h11 + (h01 - h11) * (1 - u) + (h10 - h11) * (1 - v);
}

/** 湖（木桥所在）与海 */
export const LAKE = { level: WATER_LEVEL, cx: -160, cz: 20, r: 108 };

export function isInLake(x, z) {
  return Math.hypot(x - LAKE.cx, z - LAKE.cz) < LAKE.r;
}

export { curve, samples };
