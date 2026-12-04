// 全局配置：画质四轴 / 路线 / 调色板 / 光照
// 主页用四个独立维度组合出运行时画质，不再是三个写死的预设。

export const WATER_LEVEL = 0.35;
export const SEA_LEVEL = 0.35;
export const LAKE_LEVEL = 0.35;

/** 太阳方向（单位向量）：天空着色器、环境贴图与方向光共用 */
export const SUN_DIR = { x: 0.46, y: 0.40, z: -0.79 };
export const SKY_COLORS = {
  zenith: 0x2f6fb4,
  horizon: 0xcfdde6,
  sun: 0xfff2d8,
};

/* =========================================================
   四个调节轴
   ========================================================= */

/** 画质：devicePixelRatio 上限 */
export const DPR_AXIS = [
  { key: 'd1', label: '1.0', dpr: 1.0, antialias: false },
  { key: 'd125', label: '1.25', dpr: 1.25, antialias: true },
  // 1.5 在 4K/高刷屏上是像素数 2.25 倍于 1.0，是最贵的一档
  { key: 'd15', label: '1.5', dpr: 1.5, antialias: true },
];

/**
 * 视野：只保留「中 / 远」两档（「近」档雾只有 340m，站着像被雾墙围住，没法用）。
 *
 * 剔除仍是原来的「太远就销毁」—— 不做运行时低模替换，因为低模在中距离
 * 切换的样子很丑（树冠从球簇变成单球、树干变成棱柱）。模型精度统一交给
 * 「精细度」轴，建场景时一次定死。
 *
 * 为缓解「远处东西突然消失」，这里做了两件事：
 *   1) 把雾的尽头推远。原来 mid 的雾 680m 而远山第一层在 980m，
 *      等于远山整片被雾吃掉 —— 看起来就是"视野被砍到底"。
 *      现在雾尽头 1100~1300m，远山能正常露出来当背景。
 *   2) cull 距离略微放宽（mid 380→480，chunkCull 340→440），
 *      路面大块不再在 340m 处突然断掉。
 * 「远」档的主体距离保持 700m 不变 —— 满配 74% GPU 已经刚好了，不再加负担。
 */
export const VIEW_AXIS = [
  { key: 'mid', label: '中', lodFar: 480, fogNear: 140, fogFar: 1100, chunkCull: 440, farLayers: 3 },
  { key: 'far', label: '远', lodFar: 700, fogNear: 185, fogFar: 1300, chunkCull: 660, farLayers: 4 },
];

/**
 * 精细度：贴图分辨率、地形细分、法线贴图、水面细节、草/装饰密度。
 *
 * 「高」档的定位：只在**视觉差别明显**的地方加，在几乎看不出的地方不加。
 *   - 地形 384 -> 288：三角形从 29.5 万降到 16.6 万。
 *     地形是最大的一块 GPU 成本，但它的细分只影响极远处山坡的轮廓平滑度，
 *     骑车时根本分辨不出来（还有雾遮着）。
 *   - 草 7000 -> 4200：草地上 3000 株和 7000 株，肉眼差别远小于 GPU 成本差别
 *   - 房子 3 排 -> 2 排（第三排永远被前两排挡住）
 *   - 远景树 1.7x -> 1.25x
 */
export const DETAIL_AXIS = [
  {
    key: 'low', label: '低',
    textureSize: 256, terrainRes: 128, normalMaps: false, waterDetail: 0,
    grassTufts: 1600, propDensity: 0.62, treeDensity: 0.62,
    lampLights: 2, lampEmissive: 2.2,
    buildingRows: 1, scatterScale: 0.5,
  },
  {
    key: 'mid', label: '中',
    textureSize: 512, terrainRes: 192, normalMaps: true, waterDetail: 1,
    grassTufts: 3000, propDensity: 0.62, treeDensity: 0.62,
    lampLights: 3, lampEmissive: 2.8,
    buildingRows: 2, scatterScale: 1.0,
  },
  {
    key: 'high', label: '高',
    textureSize: 1024, terrainRes: 288, normalMaps: true, waterDetail: 2,
    grassTufts: 4200, propDensity: 0.72, treeDensity: 0.72,
    lampLights: 3, lampEmissive: 3.2,
    buildingRows: 2, scatterScale: 1.25,
  },
];

/** 光影：阴影开/关、阴影分辨率、IBL 环境光、骑手投影 */
export const LIGHT_AXIS = [
  {
    key: 'off', label: '关',
    shadow: false, shadowMapSize: 0, shadowRadius: 0, envMap: false,
    riderShadow: false, exposure: 1.10,
  },
  {
    key: 'std', label: '标准',
    shadow: true, shadowMapSize: 1024, shadowRadius: 58, envMap: true,
    riderShadow: true, exposure: 1.05,
  },
  {
    // 精致：2048 -> 1536。2048 阴影贴图的填充成本是 1024 的 4 倍，
    // 而阴影边缘锐度提升在 1080p 下几乎看不出来。
    key: 'hi', label: '精致',
    shadow: true, shadowMapSize: 1536, shadowRadius: 78, envMap: true,
    riderShadow: true, exposure: 1.05,
  },
];

/** 默认组合：1.25 / 中 / 中 / 标准 */
export const DEFAULT_SETTINGS = { dpr: 'd125', view: 'mid', detail: 'mid', light: 'std' };

/**
 * 按 key 找轴定义。找不到（例如会话里残留了已删除的 'near'）时，
 * 回退到该轴的**第一档**（最省的那档）—— 而不是中间档。
 * 这样万一读到无效值，结果是"更省"而不是"更贵"，不会反过来炸 GPU。
 */
const findAxis = (arr, key) => arr.find((a) => a.key === key) || arr[0];

/**
 * 把四个轴组合成完整画质对象。
 * 产出的字段与旧 QUALITY 预设完全一致，world/textures 无需知道轴的存在。
 */
export function composeQuality(settings) {
  const dpr = findAxis(DPR_AXIS, settings.dpr);
  const view = findAxis(VIEW_AXIS, settings.view);
  const detail = findAxis(DETAIL_AXIS, settings.detail);
  const light = findAxis(LIGHT_AXIS, settings.light);

  // 贴图缓存键：贴图只受精细度影响
  const texKey = detail.key;

  return {
    key: texKey,
    // 用于贴图缓存（避免不同视野/光影重复生成同一份贴图）
    texKey,
    label: `${dpr.label}x · 视野${view.label} · 精细${detail.label} · 光影${light.label}`,
    sub: `DC 预算 ${Math.round(60 + detail.textureSize / 16)}`,

    dprCap: dpr.dpr,
    dprFloor: Math.max(0.6, dpr.dpr * 0.7),
    antialias: dpr.antialias,

    shadow: light.shadow,
    shadowMapSize: light.shadowMapSize,
    shadowRadius: light.shadowRadius,
    riderShadow: light.riderShadow,
    envMap: light.envMap,

    textureSize: detail.textureSize,
    normalMaps: detail.normalMaps,
    waterDetail: detail.waterDetail,
    terrainRes: detail.terrainRes,
    terrainSize: 1800,
    grassTufts: detail.grassTufts,
    treeDensity: detail.treeDensity,
    propDensity: detail.propDensity,
    buildingRows: detail.buildingRows,
    scatterScale: detail.scatterScale,
    lampLights: detail.lampLights,
    lampEmissive: detail.lampEmissive,

    lodFar: view.lodFar,
    lodMid: Math.round(view.lodFar * 0.55),
    fogNear: view.fogNear,
    fogFar: view.fogFar,
    chunkCull: view.chunkCull,
    farLayers: view.farLayers,

    // 路面只切 5 大块（同材质合并，减少 DC）
    chunkCount: 5,
    bucketSize: 200,
    maxLights: light.shadow ? 2 : 1,
    exposure: light.exposure,
    targetRatio: [0.85, 1.0],
    fogColor: SKY_COLORS.horizon,
  };
}

// 性能检测用的采样参数（直接测真实帧率，不切固定配置）
export const BENCH_FRAMES = 96;
export const BENCH_WARMUP = 12;

/**
 * 画质档位阶梯：从最省到最费，单调递增。
 *
 * 顶端放开到「1.5x / 视野远 / 精细高 / 光影精致」——
 * 只要实测帧率撑得住，就应该让用户享受到最好的画面。
 * （之前为了防烧 GPU 把顶端砍到「1.25x + 光影标准」，
 *   结果满配只用 34% GPU 的机器也被建议用标准档，明显不合理。）
 *
 * 真正的防烧手段已经落实在别处，不再靠限制档位：
 *   - 夜景自动关阴影
 *   - 点光源硬上限 3 盏
 *   - 地形/草密度收敛到合理值
 *   - 水面透明层去掉无用的顶点细分
 */
export const LADDER = [
  { dpr: 'd1', view: 'mid', detail: 'low', light: 'off' },      // 0 最省
  { dpr: 'd1', view: 'mid', detail: 'mid', light: 'off' },      // 1
  { dpr: 'd1', view: 'mid', detail: 'mid', light: 'std' },      // 2
  { dpr: 'd125', view: 'mid', detail: 'mid', light: 'std' },    // 3 默认
  { dpr: 'd125', view: 'far', detail: 'mid', light: 'std' },    // 4
  { dpr: 'd125', view: 'far', detail: 'high', light: 'std' },   // 5
  { dpr: 'd15', view: 'far', detail: 'high', light: 'std' },    // 6
  { dpr: 'd15', view: 'far', detail: 'high', light: 'hi' },     // 7 最费
];

/** 某个设置组合在阶梯上的位置（找不到就用最接近的） */
export function ladderIndex(settings) {
  for (let i = 0; i < LADDER.length; i++) {
    const l = LADDER[i];
    if (l.dpr === settings.dpr && l.view === settings.view
      && l.detail === settings.detail && l.light === settings.light) return i;
  }
  // 按各轴粗略估一个位置
  const rank = (arr, v) => Math.max(0, arr.findIndex((a) => a.key === v));
  const sum = rank(DPR_AXIS, settings.dpr) + rank(VIEW_AXIS, settings.view)
    + rank(DETAIL_AXIS, settings.detail) + rank(LIGHT_AXIS, settings.light);
  return Math.min(LADDER.length - 1, Math.max(0, Math.round(sum * (LADDER.length - 1) / 8)));
}

/** 阶梯位置 -> 设置组合 */
export function ladderSettings(i) {
  const idx = Math.min(LADDER.length - 1, Math.max(0, i));
  return { ...LADDER[idx] };
}

/**
 * 根据「当前设置 + 实测帧率」决定下一步怎么调。
 *
 * 设计原则：**不追求跑满刷新率**，目标是「稳、凉、够用」：
 *   - 绝对帧率 ≥ 50 FPS 就算够用，不为了多几帧把 GPU 拉爆
 *   - 降档只在真的卡（<45 FPS）时才做
 *   - 升档只在明显有余量（≥ 刷新率 92% 且帧时间稳定）时才试
 *   - 每次调用只走一步，由调用方循环试探，直到 keep 或到达上限
 *
 * @param {{fps:number, refreshHz:number, index:number, triedUp?:boolean, stable?:boolean}} p
 *   triedUp: 本次连测中「刚刚升过一档又掉帧回退」过。置真后不再上探，
 *            避免「升→掉→退→再升」的死循环。它不代表"永远不许升"。
 */
export function adaptiveStep({ fps, refreshHz = 60, index = 3, triedUp = false, stable = true }) {
  const f = Number.isFinite(fps) && fps > 0 ? fps : 60;
  const hz = Number.isFinite(refreshHz) && refreshHz > 0 ? refreshHz : 60;
  const ratio = Math.min(1, f / hz);
  const round = Math.round(f);
  const maxI = LADDER.length - 1;
  const cur = Math.min(maxI, Math.max(0, index));

  /* 「够用」判定 —— 整个自适应最关键的一处。
  
     难点：60Hz 屏幕上垂直同步把帧率锁在 60，所以「60FPS」既可能是
     刚好撑住、也可能轻松跑 200，光看数字分辨不出余量。
     
     因此必须用「相对刷新率的比例」作主判据：
       - 达到刷新率 85% 以上 = 够用
         60Hz -> 51FPS+    90Hz -> 77FPS+    120Hz -> 102FPS+
       - 高刷屏上不接受「只跑 60~70FPS」—— 那说明当前档位太重，
         虽然绝对值不低，但没理由在一台 120Hz 机器上只给 60。
       - 唯一例外：已经降到最低档还是跑不满时，只能接受现状。

     用 85% 而不是 88%/95%：60Hz 上 51FPS 确实够用了，
     没必要为了 3 帧把画质一路砍下去（用户明确说"不要求跑满"）。 */
  const REL_OK = 0.85;
  const ok = ratio >= REL_OK;

  // ---- 不够用：建议降档
  if (!ok && cur > 0) {
    const next = cur - 1;
    return {
      index: next, settings: ladderSettings(next), action: 'down',
      note: `实测约 ${round} FPS（${Math.round(ratio * 100)}% 刷新率），需要降档`,
    };
  }

  // ---- 够用且还没到顶：建议升档试探
  if (ok && stable && ratio >= 0.92 && cur < maxI && !triedUp) {
    const next = cur + 1;
    return {
      index: next, settings: ladderSettings(next), action: 'up',
      note: `实测约 ${round} FPS 且帧时间稳定，画质还有余量，可再上调`,
    };
  }

  // ---- 够用：停在这里
  if (ok) {
    return {
      index: cur, settings: ladderSettings(cur), action: 'keep',
      note: cur === maxI
        ? `实测约 ${round} FPS，已是最高画质`
        : `实测约 ${round} FPS（${Math.round(ratio * 100)}% 刷新率），当前档位最平衡`,
    };
  }

  // ---- 最低档仍不够用
  return {
    index: cur, settings: ladderSettings(cur), action: 'keep',
    note: `实测约 ${round} FPS，已是能开的最低画质`,
  };
}

/** 把设置组合压到阶梯上最接近的档位 */
export function snapToLadder(settings) {
  return ladderSettings(ladderIndex(settings));
}

// ---------------- 路线（闭环） ----------------
export const ROUTE_POINTS = [
  { x: -205, z: 80, y: 4.6, zone: 'bridge' },
  { x: -212, z: 25, y: 7.0, zone: 'bridge' },
  { x: -186, z: -55, y: 4.2, zone: 'bridge' },
  { x: -130, z: -140, y: 2.9, zone: 'city' },
  { x: -30, z: -175, y: 2.1, zone: 'city' },
  { x: 78, z: -158, y: 2.2, zone: 'city' },
  { x: 152, z: -92, y: 3.3, zone: 'park' },
  { x: 172, z: 2, y: 4.4, zone: 'park' },
  { x: 112, z: 96, y: 3.2, zone: 'park' },
  { x: 10, z: 152, y: 2.5, zone: 'seaside' },
  { x: -92, z: 168, y: 2.1, zone: 'seaside' },
  { x: -192, z: 132, y: 3.4, zone: 'seaside' },
];

export const ZONE_WIDTH = { bridge: 7.4, city: 10.4, park: 5.6, seaside: 9.6 };
export const ZONE_LABEL = {
  bridge: '水上木桥',
  city: '牛奶城小镇',
  park: '公园',
  seaside: '海边公路',
};

export const RIDE_SPEED = 15;
export const LAP_LENGTH_TOLERANCE = 1.0;

export const CAMERA = {
  distance: 8.4,
  minDistance: 4.0,
  maxDistance: 26,
  /* 俯仰范围大幅放宽。
     原来 pitchMin 只有 -0.12（约 -7°），镜头基本只能平视或略微俯视，
     抬头看不到天空 —— 而天空是本场景最漂亮的部分之一。
     现在下限 -0.70：相机降到地面附近（会被 terrain+1.0 的判据托住），
     但 lookAt 仍然瞄向骑手的头顶，于是视线自然扬起约 40°，能看清整片天空。
     上限 1.15 接近俯视。 */
  pitchMin: -0.70,
  pitchMax: 1.15,
  defaultPitch: 0.26,
  defaultYaw: 0,
  dragSensitivity: 0.006,
  far: 6000,
};
