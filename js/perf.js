// 性能：刷新率估算 / 帧率采样 / 自适应降级 / 基准检测
import { QUALITY, BENCH_FRAMES, BENCH_WARMUP, MODE_ORDER } from './config.js';

/** 估算屏幕刷新率：连续采 rAF 间隔取中位数，归一到常见值 */
export function estimateRefreshRate(samples = 40) {
  return new Promise((resolve) => {
    const deltas = [];
    let last = 0;
    let n = 0;
    // 先丢 5 帧
    let skip = 5;
    const step = (ts) => {
      if (skip > 0) { skip--; last = ts; requestAnimationFrame(step); return; }
      if (last) deltas.push(ts - last);
      last = ts;
      n++;
      if (n >= samples) {
        deltas.sort((a, b) => a - b);
        const mid = deltas[Math.floor(deltas.length / 2)] || 16.7;
        const hz = 1000 / mid;
        resolve(normalizeHz(hz));
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export function normalizeHz(hz) {
  const common = [30, 48, 60, 72, 75, 90, 120, 144, 165, 240];
  let best = 60, bestD = Infinity;
  for (const c of common) {
    const d = Math.abs(c - hz);
    if (d < bestD) { bestD = d; best = c; }
  }
  // 偏差太大时归到最近的 30 倍数近似
  if (bestD / hz > 0.12) return Math.round(hz / 30) * 30 || 60;
  return best;
}

/** 简易滑动窗口帧率统计 */
export class FrameStats {
  constructor(windowMs = 1000) {
    this.windowMs = windowMs;
    this.samples = [];
  }
  push(dt) {
    this.samples.push(dt);
    const cutoff = performance.now() - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) this.samples.shift();
  }
  get avgFps() {
    if (!this.samples.length) return 0;
    let sum = 0;
    for (const s of this.samples) sum += s.dt;
    const avg = sum / this.samples.length;
    return avg > 0 ? 1000 / avg : 0;
  }
  get p95() {
    if (!this.samples.length) return 0;
    const arr = this.samples.map((s) => s.dt).sort((a, b) => a - b);
    const i = Math.min(arr.length - 1, Math.floor(arr.length * 0.95));
    return arr[i];
  }
  reset() { this.samples.length = 0; }
}

/**
 * 自适应画质控制器
 * 连续 1.2s 达成率低于目标下限时按 dpr -> 远景 LOD -> 装饰物 顺序降级
 */
export class QualityAdapter {
  constructor(app) {
    this.app = app;
    this.stage = 0;            // 0=原始 1=dpr降 2=LOD降 3=装饰物降
    this.lowTimer = 0;
    this.cooldown = 0;
    this.refreshHz = 60;
    this.lastRatio = 1;
    this.lock = false;
  }
  reset(refreshHz) {
    this.stage = 0;
    this.lowTimer = 0;
    this.cooldown = 0;
    this.refreshHz = refreshHz;
    this.lock = false;
  }
  update(avgFps, dt) {
    if (this.lock) return;
    if (this.cooldown > 0) { this.cooldown -= dt; return; }
    const q = this.app.quality;
    const ratio = Math.min(1, avgFps / this.refreshHz);
    this.lastRatio = ratio;
    const target = q.targetRatio[0];
    // 留 4% 容忍
    if (ratio < target - 0.04) {
      this.lowTimer += dt;
    } else {
      this.lowTimer = Math.max(0, this.lowTimer - dt * 0.8);
    }
    if (this.lowTimer >= 1.2) {
      this.lowTimer = 0;
      this.cooldown = 1.0;
      this.degrade();
    }
  }
  degrade() {
    const app = this.app;
    const q = app.quality;

    // 阶段 0：先降 devicePixelRatio，一直降到该模式下限
    if (this.stage === 0) {
      const cur = app.renderer.getPixelRatio();
      const next = Math.max(q.dprFloor, Math.round((cur - 0.25) * 100) / 100);
      if (next < cur - 0.001) {
        app.setPixelRatio(next);
        app.notify('已自动降低分辨率以保持流畅');
        return;
      }
      this.stage = 1;
    }

    // 阶段 1：降远景 LOD 与分块剔除距离
    if (this.stage === 1) {
      if (app.world) {
        app.world.q.lodFar = Math.max(120, Math.round(q.lodFar * 0.78));
        app.world.q.lodMid = Math.max(70, Math.round(q.lodMid * 0.8));
        app.world.q.chunkCull = Math.max(110, Math.round(q.chunkCull * 0.8));
      }
      this.stage = 2;
      app.notify('已自动降低远景距离以保持流畅');
      return;
    }

    // 阶段 2：减少装饰物实例数
    if (this.stage === 2) {
      if (app.world) {
        app.world.q.treeDensity = Math.max(0.15, q.treeDensity * 0.7);
        app.world.q.propDensity = Math.max(0.2, q.propDensity * 0.7);
        app.world.setDecorationScale(0.72);
      }
      this.stage = 3;
      app.notify('已自动减少装饰物数量以保持流畅');
      return;
    }

    // 已经降到底，不再频繁提示
    this.cooldown = 3.0;
  }
}

/**
 * 性能检测：临时切到固定基准配置（标准模式）跑 72 帧，
 * 采样 avgFPS 与 p95 帧时间；不重建场景、不阻塞渲染。
 */
export async function benchmark(app, refreshHz) {
  const waitFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

  // 1. 固定基准配置（不重建世界，仅改运行时参数）
  app.enterBenchProfile();
  app.adapter && (app.adapter.lock = true);
  app.stats.reset();

  try {
    // 2. 预热
    for (let i = 0; i < BENCH_WARMUP; i++) await waitFrame();

    // 3. 采样
    const deltas = [];
    let last = performance.now();
    for (let i = 0; i < BENCH_FRAMES; i++) {
      await waitFrame();
      const now = performance.now();
      const dt = now - last;
      last = now;
      if (dt > 0 && dt < 500) deltas.push(dt);
    }

    const avgMs = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
    const sorted = deltas.slice().sort((a, b) => a - b);
    const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || avgMs;
    const stable = p95Ms < avgMs * 2.2;
    const avgFps = 1000 / avgMs;
    const ratio = Math.min(1, avgFps / refreshHz);

    const hw = app.hardware || {};
    const recommend = recommendMode({ ratio, p95Ms, avgMs, refreshHz, hw });
    return {
      avgFps,
      p95Ms,
      avgMs,
      ratio,
      refreshHz,
      stable,
      recommend: recommend.mode,
      note: recommend.note,
    };
  } finally {
    // 4. 恢复用户当前选择
    app.exitBenchProfile();
    app.adapter && (app.adapter.lock = false);
  }
}

export function recommendMode({ ratio, p95Ms, avgMs, refreshHz, hw }) {
  const stable = p95Ms < avgMs * 2.2;
  const lowEndMobile = hw.mobile && ((hw.cores && hw.cores <= 4) || (hw.memory && hw.memory <= 4));
  let mode = 'standard';
  let note = '';

  if (ratio >= 0.92 && stable) {
    mode = 'ultra';
    if (refreshHz <= 65) {
      note = '屏幕为 60Hz，可尝试精致模式提升画面';
    } else if (hw.discreteGpu) {
      note = '检测到独立显卡，可尝试更高帧率';
    } else {
      note = '性能充足，可开启精致模式';
    }
  } else if (ratio >= 0.72) {
    mode = 'standard';
    if (refreshHz >= 90) note = '你的屏幕支持高刷，流畅/标准模式可尝试跑更高帧率';
    else note = '性能适中，标准模式更均衡';
  } else {
    mode = 'smooth';
    note = '为保证流畅，优先推荐流畅模式';
  }

  if (mode !== 'smooth' && lowEndMobile) {
    mode = 'smooth';
    note = '检测到低端移动设备，推荐流畅模式';
  }

  return { mode, note };
}

export function modeLabel(key) {
  return QUALITY[key]?.label || key;
}

export function nextMode(key) {
  const i = MODE_ORDER.indexOf(key);
  return MODE_ORDER[Math.min(MODE_ORDER.length - 1, i + 1)] || key;
}