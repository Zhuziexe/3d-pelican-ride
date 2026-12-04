// 性能：刷新率估算 / 帧率采样 / 自适应降级 / 基准检测
import { BENCH_FRAMES, BENCH_WARMUP } from './config.js';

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

    /* 判断是否「需要降级」时，不能只看「相对刷新率的达成率」。
       90Hz/120Hz 屏幕上，流畅模式的 targetRatio 下限 0.70 意味着要 63/84 FPS，
       中端机本来就只有 60 FPS 左右 —— 达成率永远不达标，会误判成性能不足
       一路降级到底，但降到 dpr 下限也没用，纯属白降还伤画质。

       正确做法：取「相对帧率」与「绝对帧率」两个门槛里更宽松的那个。
       即：只要能稳住 55 FPS（肉眼流畅），就不再降级，
       哪怕屏幕是 120Hz、达成率只有 46%。 */
    const ABS_FLOOR_FPS = 55;      // 绝对流畅下限
    const relOk = ratio >= q.targetRatio[0] - 0.04;
    const absOk = avgFps >= ABS_FLOOR_FPS;
    // 两者只要有一个满足就不降级
    const ok = relOk || absOk;

    if (!ok) {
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

    /* 自适应降级只做「不重建世界」的事：
       1) 降 devicePixelRatio（立即生效，零重建）
       2) 缩短远景剔除距离（改运行时字段，零重建）
       3) 减少装饰物实例数（改 mesh.count，零重建）
       绝不在这里改贴图分辨率或重建几何 —— 那会阻塞主线程，正是要避免的。 */

    // 阶段 0：降 DPR，一直到下限
    if (this.stage === 0) {
      const cur = app.renderer.getPixelRatio();
      const next = Math.max(q.dprFloor, Math.round((cur - 0.2) * 100) / 100);
      if (next < cur - 0.001) {
        app.setPixelRatio(next);
        app.notify('已自动降低分辨率以保持流畅');
        return;
      }
      this.stage = 1;
    }

    // 阶段 1：缩短远景距离
    if (this.stage === 1) {
      if (app.world) {
        app.world.q.lodFar = Math.max(140, Math.round(q.lodFar * 0.75));
        app.world.q.chunkCull = Math.max(110, Math.round(q.chunkCull * 0.8));
      }
      this.stage = 2;
      app.notify('已自动缩短远景距离以保持流畅');
      return;
    }

    // 阶段 2：减少装饰物实例数
    if (this.stage === 2) {
      if (app.world) {
        app.world.setDecorationScale(0.7);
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
 * 性能检测：在当前画质下跑固定帧数，采样真实 avgFPS 与 p95 帧时间。
 * 不再切换任何「基准配置」—— 测的就是用户眼前这一套设置的真实表现，
 * 结果直接用于自适应升/降档（见 config.adaptiveStep）。
 * 采样期间锁住自适应降级，避免它自己改动 DPR 干扰测量。
 */
export async function benchmark(app, refreshHz) {
  const waitFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

  // 锁住自适应降级，保证采样期间画质不被自己改动
  const adapterWasLocked = app.adapter ? app.adapter.lock : undefined;
  if (app.adapter) app.adapter.lock = true;
  app.stats && app.stats.reset();

  try {
    // 预热：丢掉前几帧（shader 编译、GC、贴图上传等都集中在这里）
    for (let i = 0; i < BENCH_WARMUP; i++) await waitFrame();

    // 采样
    const deltas = [];
    let last = performance.now();
    for (let i = 0; i < BENCH_FRAMES; i++) {
      await waitFrame();
      const now = performance.now();
      const dt = now - last;
      last = now;
      // 过滤掉极端值（切标签页、系统卡顿）
      if (dt > 0 && dt < 500) deltas.push(dt);
    }

    const avgMs = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
    const sorted = deltas.slice().sort((a, b) => a - b);
    const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || avgMs;
    const stable = p95Ms < avgMs * 2.2;
    const avgFps = 1000 / avgMs;
    const ratio = Math.min(1, avgFps / refreshHz);

    return { avgFps, p95Ms, avgMs, ratio, refreshHz, stable };
  } finally {
    // 恢复原来的锁定状态
    if (app.adapter) app.adapter.lock = adapterWasLocked === undefined ? false : adapterWasLocked;
  }
}

/* 升/降档决策在 config.js 的 adaptiveStep()：用实测帧率在当前档位阶梯上走一步。
   这里保留一个兼容包装，避免旧调用点报错。 */
export function recommendMode({ avgMs }) {
  const fps = avgMs > 0 ? 1000 / avgMs : 60;
  return { fps };
}