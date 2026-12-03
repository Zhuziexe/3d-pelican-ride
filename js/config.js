// 全局配置：画质预算表 / 路线 / 调色板 / 光照
// 所有魔法数字集中在此。

export const WATER_LEVEL = 0.35;
export const SEA_LEVEL = 0.35;
export const LAKE_LEVEL = 0.35;

/** 太阳方向（单位向量）：天空着色器、环境贴图与方向光共用，保证阴影与日面一致 */
export const SUN_DIR = { x: 0.46, y: 0.40, z: -0.79 };
export const SKY_COLORS = {
  zenith: 0x2f6fb4,
  horizon: 0xcfdde6,
  sun: 0xfff2d8,
};

/**
 * 三档画质性能预算表（硬指标）
 *  - dprCap/dprFloor：devicePixelRatio 上限与动态降级下限
 *  - shadow：阴影开关、阴影贴图尺寸、阴影相机半径
 *  - drawCallBudget / triangleBudget / maxLights：同屏预算
 *  - lodFar：远景剔除距离；textureSize：程序化贴图基准分辨率
 *  - targetRatio：[下限, 目标] —— 相对屏幕刷新率的达成率
 */
export const QUALITY = {
  // 低端手机/平板：无阴影、无 IBL、无草、贴图 256、DPR≤1
  smooth: {
    key: 'smooth',
    label: '流畅模式',
    sub: '低端机也能玩',
    dprCap: 1.0,
    dprFloor: 0.7,
    antialias: false,
    shadow: false,
    shadowMapSize: 0,
    shadowRadius: 0,
    // 低端机都在 60Hz，DC 上限放到 90 仍能稳 60 帧
    drawCallBudget: 90,
    triangleBudget: 160000,
    maxLights: 1,
    textureSize: 256,
    envMap: false,
    normalMaps: false,
    lodFar: 200,
    lodMid: 110,
    fogNear: 90,
    fogFar: 400,
    terrainRes: 128,
    terrainSize: 1800,
    // 场景布局（树/房子位置与数量）三档统一，只有视距/面数/阴影/贴图精度不同
    treeDensity: 0.62,
    propDensity: 0.62,
    grassTufts: 3000,
    farLayers: 3,
    chunkCount: 12,
    chunkCull: 190,
    bucketSize: 280,
    waterDetail: 0,
    targetRatio: [0.7, 1.0],
    fogColor: SKY_COLORS.horizon,
  },
  // 主流手机/平板：1536 阴影、IBL、草 4200、DPR≤1.5
  standard: {
    key: 'standard',
    label: '标准模式',
    sub: '标准模式罢了',
    dprCap: 1.5,
    dprFloor: 1.0,
    antialias: true,
    shadow: true,
    shadowMapSize: 1536,
    shadowRadius: 62,
    drawCallBudget: 140,
    triangleBudget: 380000,
    maxLights: 2,
    textureSize: 512,
    envMap: true,
    normalMaps: true,
    lodFar: 360,
    lodMid: 200,
    fogNear: 130,
    fogFar: 660,
    terrainRes: 224,
    terrainSize: 1800,
    treeDensity: 0.62,
    propDensity: 0.62,
    grassTufts: 3000,
    farLayers: 3,
    chunkCount: 12,
    chunkCull: 320,
    bucketSize: 200,
    waterDetail: 1,
    targetRatio: [0.9, 1.0],
    fogColor: SKY_COLORS.horizon,
  },
  // 集显定位但“放开跑”：DPR≤1.5、2048 阴影、IBL、密集植被与草、远景 620m
  ultra: {
    key: 'ultra',
    label: '精致模式',
    sub: '你的GPU要炸了',
    dprCap: 1.5,
    dprFloor: 1.0,
    antialias: true,
    shadow: true,
    shadowMapSize: 2048,
    shadowRadius: 85,
    drawCallBudget: 260,
    triangleBudget: 900000,
    maxLights: 2,
    textureSize: 1024,
    envMap: true,
    normalMaps: true,
    lodFar: 620,
    lodMid: 340,
    fogNear: 170,
    fogFar: 820,
    terrainRes: 384,
    terrainSize: 1800,
    treeDensity: 0.62,
    propDensity: 0.62,
    grassTufts: 3000,
    farLayers: 3,
    chunkCount: 12,
    chunkCull: 560,
    bucketSize: 150,
    waterDetail: 2,
    targetRatio: [0.95, 1.0],
    fogColor: SKY_COLORS.horizon,
  },
};

export const MODE_ORDER = ['smooth', 'standard', 'ultra'];
export const DEFAULT_MODE = 'standard';

// 性能检测使用的固定基准配置（= 标准模式）
export const BENCH_PROFILE = 'standard';
export const BENCH_FRAMES = 96;
export const BENCH_WARMUP = 12;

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
  minDistance: 4.5,
  maxDistance: 20,
  pitchMin: -0.12,
  pitchMax: 1.12,
  defaultPitch: 0.26,
  defaultYaw: 0,
  dragSensitivity: 0.006,
  far: 4000,
};
