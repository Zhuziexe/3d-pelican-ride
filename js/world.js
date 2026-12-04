// 写实风景场景：地形 / 柏油路面 / 连续木桥 / 真实水面 / 城市建筑 / 公园 / 海边 / 远景山脉 / 天空
// 重复物体一律 InstancedMesh；按空间分桶做距离剔除；所有预算来自 config。
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { WATER_LEVEL, ZONE_WIDTH, SUN_DIR } from './config.js';
import {
  terrainHeight, terrainBase, deckHeightAt, routePointAt, routeTangentAt,
  bridgeWeightAt, bridgeRuns, BRIDGE_ON, widthAt, samples, SAMPLE_COUNT, LAKE, isInLake, nearestRoadInfo,
  meshHeightAt,
} from './track.js';
import { buildTextureSet, disposeTextureSet } from './textures.js';
import { mulberry32, TAU, fbm2 } from './util.js';

// 程序化贴图按画质档缓存：切换模式时不再重新生成（生成一次 0.4~1.5s）
const texCache = new Map();
function getTextureSet(q) {
  if (texCache.has(q.key)) return texCache.get(q.key);
  const ts = buildTextureSet(q);
  texCache.set(q.key, ts);
  return ts;
}
export function clearTextureCache() {
  for (const ts of texCache.values()) disposeTextureSet(ts);
  texCache.clear();
}

const tmpObj = new THREE.Object3D();

/* =========================================================
   建筑占位登记表
   ---------------------------------------------------------
   房子的位置是在 buildCity() 里算的，植被是在 buildVegetation() 里算的，
   两者互不知情 —— 结果就是「大树长进了房子里」：树干穿过屋顶、
   树冠从二楼窗户里冒出来。

   解决方式：房子建好后把「旋转矩形占地」登记到这张表，植被在摆放时
   对每个候选点做「圆 vs 旋转矩形」的分离判定，凡是压到房子的一律外推或丢弃。
   建城步骤排在植被之前，所以这里一定已经填满。
   ========================================================= */
const BUILDING_SITES = [];
function registerBuilding(x, z, ry, halfW, halfD) {
  BUILDING_SITES.push({ x, z, ry, halfW, halfD });
}
/**
 * 该位置放半径为 r 的物体是否会碰到任何房子。
 * 返回 0 表示安全，否则返回需要外推的最小距离。
 */
function buildingClearance(x, z, r) {
  let worst = 0;
  for (let i = 0; i < BUILDING_SITES.length; i++) {
    const b = BUILDING_SITES[i];
    const dx = x - b.x, dz = z - b.z;
    // 粗筛：外接圆之外直接跳过（绝大多数建筑都会在这里被排除）
    const reach = Math.hypot(b.halfW, b.halfD) + r;
    if (dx * dx + dz * dz > reach * reach) continue;
    // 转到建筑局部坐标（绕 Y 旋转 ry 的逆变换）
    const c = Math.cos(b.ry), s = Math.sin(b.ry);
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    // 圆到矩形的最近点距离
    const qx = Math.max(-b.halfW, Math.min(b.halfW, lx));
    const qz = Math.max(-b.halfD, Math.min(b.halfD, lz));
    const d = Math.hypot(lx - qx, lz - qz);
    if (d < r) {
      // 外推量：沿「圆心 - 最近点」方向还需要多远；圆心在矩形内时
      // 用离最近边的距离近似（这种情况会推得比较狠，宁可不放也别穿模）
      const need = (d > 1e-4 ? r - d : r + Math.min(
        b.halfW - Math.abs(lx), b.halfD - Math.abs(lz)
      ));
      if (need > worst) worst = need;
    }
  }
  return worst;
}

// 商场位置在模块初始化时算好，供“商场周围不种树”等逻辑共享
const MALL_T = 0.30;
const MALL_POS = (() => {
  const p = routePointAt(MALL_T, new THREE.Vector3());
  const tan = routeTangentAt(MALL_T, new THREE.Vector3());
  const nx = -tan.z, nz = tan.x;
  const sideW = widthAt(MALL_T) * 0.5;
  const dist = sideW + 3.5 + 12 + 21;
  return { x: p.x + nx * dist, z: p.z + nz * dist, t: MALL_T, nx, nz, sideW };
})();

// ---------------------------------------------------------------- 材质
function makeMaterials(q, tex, uniforms) {
  const cloneTex = (t, u, v, srgb) => {
    if (!t) return null;
    const m = t.clone();
    m.wrapS = m.wrapT = THREE.RepeatWrapping;
    m.repeat.set(u, v);
    m.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    m.anisotropy = q.textureSize >= 1024 ? 8 : 4;
    m.needsUpdate = true;
    return m;
  };
  const env = q.envMap ? tex.sky : null;

  const groundMap = cloneTex(tex.ground.map, 110, 110, true);
  // 沥青：横向 1 次覆盖整个路宽，纵向按米数平铺（几何 v = dist/7），
  // 因此 repeat 的 v 只需 ~1，靠几何 UV 推进即可，否则纹理被压成噪点看不见
  const asphaltMap = cloneTex(tex.asphalt.map, 1, 1, true);
  const woodMap = cloneTex(tex.wood.map, 1, 1, true);
  const rockMap = cloneTex(tex.rock.map, 5, 5, true);
  const sandMap = cloneTex(tex.sand.map, 46, 46, true);
  const concreteMap = cloneTex(tex.concrete.map, 6, 6, true);
  const barkMap = cloneTex(tex.bark.map, 2, 3, true);
  const roofMap = cloneTex(tex.roof.map, 2, 2, true);
  // 建筑立面：整幅 3 层楼贴图 1:1 铺满整面墙（repeat = 1,1），
  // 房子高度就是贴图高度，不再平铺、不再拉伸。
  const facade1Map = cloneTex(tex.facade[1], 1, 1, true);
  const facade0Map = cloneTex(tex.facade[0], 1, 1, true);
  const facade2Map = cloneTex(tex.facade[2], 1, 1, true);
  // 商场：蓝色玻璃幕墙，按墙面尺寸平铺（窗格阵列可无缝重复）
  const mallMap = cloneTex(tex.mallGlass, 7, 3, true);

  return {
    terrain: new THREE.MeshStandardMaterial({
      map: groundMap,
      normalMap: q.normalMaps ? cloneTex(tex.ground.normalMap, 110, 110, false) : null,
      normalScale: new THREE.Vector2(1.3, 1.3),
      roughness: 0.96,
      metalness: 0,
      vertexColors: true,
      envMap: env,
      envMapIntensity: 0.35,
    }),
    road: new THREE.MeshStandardMaterial({
      map: asphaltMap,
      normalMap: q.normalMaps ? cloneTex(tex.asphalt.normalMap, 1, 1, false) : null,
      normalScale: new THREE.Vector2(1.15, 1.15),
      roughnessMap: q.normalMaps ? cloneTex(tex.asphalt.roughnessMap, 1, 1, false) : null,
      roughness: 1.0,
      metalness: 0.02,
      vertexColors: true,
      envMap: env,
      envMapIntensity: 0.26,
    }),
    // 标线：白色，但**不能自发光**。
    // 原来 emissive:0xffffff + emissiveIntensity:0.18，等于给整条马路的标线
    // 贴了一层不受光照影响的恒亮白 —— 夜里关掉所有灯，马路中间还在发白光，
    // 就是你说的「马路会发光」。标线也是普通材质，该被光照亮才亮。
    line: new THREE.MeshStandardMaterial({
      color: 0xf2f2ee,
      roughness: 0.62,
      metalness: 0.0,
    }),
    wood: new THREE.MeshStandardMaterial({
      map: woodMap,
      normalMap: q.normalMaps ? cloneTex(tex.wood.normalMap, 1, 1, false) : null,
      normalScale: new THREE.Vector2(1.5, 1.5),
      roughness: 0.85,
      metalness: 0.0,
      envMap: env,
      envMapIntensity: 0.3,
    }),
    rail: new THREE.MeshStandardMaterial({ color: 0x9c988d, roughness: 0.7, metalness: 0.15 }),
    stone: new THREE.MeshStandardMaterial({ color: 0xa8a49c, roughness: 0.9, map: concreteMap }),
    rock: new THREE.MeshStandardMaterial({
      map: rockMap,
      normalMap: q.normalMaps ? cloneTex(tex.rock.normalMap, 5, 5, false) : null,
      normalScale: new THREE.Vector2(1.7, 1.7),
      roughness: 0.95,
      envMap: env,
      envMapIntensity: 0.3,
    }),
    sand: new THREE.MeshStandardMaterial({
      map: sandMap,
      normalMap: q.normalMaps ? cloneTex(tex.sand.normalMap, 46, 46, false) : null,
      normalScale: new THREE.Vector2(0.9, 0.9),
      roughness: 0.96,
      envMap: env,
      envMapIntensity: 0.28,
    }),
    trunk: new THREE.MeshStandardMaterial({
      map: barkMap,
      normalMap: q.normalMaps ? cloneTex(tex.bark.normalMap, 1, 2, false) : null,
      roughness: 0.95,
    }),
    // 立体树冠：实心球簇，不需要 alphaTest / DoubleSide（那是纸片树的做法）
    foliage: new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.86,
      metalness: 0.0,
      flatShading: true,
      // 注意：不要开 vertexColors —— 每株树的色调是用 InstancedMesh.setColorAt
      // 写入 instanceColor 的；若同时开 vertexColors 而几何体又没有 color 属性，
      // 顶点色会被当成 (0,0,0)，整棵树渲染成纯黑。
      envMap: env,
      envMapIntensity: 0.22,
    }),
    grass: new THREE.MeshStandardMaterial({
      map: tex.grass,
      alphaTest: 0.32,
      side: THREE.DoubleSide,
      roughness: 0.9,
    }),
    facade: new THREE.MeshStandardMaterial({ map: facade1Map, roughness: 0.6, metalness: 0.1, envMap: env, envMapIntensity: 0.45 }),
    facadeGlass: new THREE.MeshStandardMaterial({ map: facade0Map, roughness: 0.16, metalness: 0.6, envMap: env, envMapIntensity: 1.0 }),
    facadeBrick: new THREE.MeshStandardMaterial({ map: facade2Map, roughness: 0.9, metalness: 0.0 }),
    roof: new THREE.MeshStandardMaterial({ map: roofMap, roughness: 0.82 }),
    metal: new THREE.MeshStandardMaterial({ color: 0x50565c, roughness: 0.42, metalness: 0.78, envMap: env, envMapIntensity: 0.9 }),
    glassDark: new THREE.MeshStandardMaterial({ color: 0x2b3a45, roughness: 0.1, metalness: 0.88, envMap: env, envMapIntensity: 1.2 }),
    lampGlow: new THREE.MeshStandardMaterial({ color: 0xfff1d4, emissive: 0xffd79a, emissiveIntensity: 1.8, roughness: 0.4 }),
    bench: new THREE.MeshStandardMaterial({ color: 0x6a5138, roughness: 0.86 }),
    guard: new THREE.MeshStandardMaterial({ color: 0xcdd2d7, roughness: 0.4, metalness: 0.66, envMap: env, envMapIntensity: 1.0 }),
    mallSign: new THREE.MeshBasicMaterial({ map: tex.mallSign, toneMapped: false }),
    // 商场侧墙广告：用项目根目录的 iwuji_ad.jpg（异步加载，加载前先占位空白）
    // 商场侧墙广告：用 HTMLImageElement 手动加载（不依赖 TextureLoader 的
    // createElementNS，浏览器/测试环境都安全），加载完成前先显示深色底板。
    // 商场门右侧广告牌：用 TextureLoader 加载 iwuji_ad.jpg，
    // 加载成功后替换深色底板；失败则保持底板（不会出现空白/报错）。
    adBoard: (() => {
      const m = new THREE.MeshBasicMaterial({ color: 0x2a3038, toneMapped: false });
      try {
        const loader = new THREE.TextureLoader();
        loader.load(
          tex.adUrl || './iwuji_ad.jpg',
          (t) => {
            t.colorSpace = THREE.SRGBColorSpace;
            t.anisotropy = q.textureSize >= 1024 ? 8 : 4;
            t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
            t.needsUpdate = true;
            m.map = t;
            m.color.setHex(0xffffff);
            m.needsUpdate = true;
          },
          undefined,
          () => { /* 加载失败：保留深色底板 */ }
        );
      } catch { /* 无 DOM 环境忽略 */ }
      return m;
    })(),
    // 商场：蓝色玻璃幕墙（低粗糙度 + 强 IBL 反射 + 轻微自发光让暗处也保持蓝调）
    mallBody: new THREE.MeshStandardMaterial({
      map: mallMap,
      roughness: 0.14,
      metalness: 0.72,
      envMap: env,
      envMapIntensity: 1.5,
      emissive: 0x1d4462,
      emissiveIntensity: 0.28,
    }),
    // 远山材质：参与雾（fog:true）。
    // 之前设了 fog:false，远山不吃雾，于是「山脚 - 海平面」之间会露出一条
    // 天空底色 —— 这就是「公园往左看，山和水之间露出天空颜色」。
    // 开启雾之后，山脚自然融进雾里，与水面衔接。
    // 同时用 MeshLambert 级别的高 roughness 让它能被方向光/环境光正常照亮
    // （不再是一块不受光的死贴图）。
    mountain: new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.92,
      metalness: 0,
      vertexColors: true,
      envMap: env,
      envMapIntensity: 0.55,
      fog: true,
    }),
    // 湖 + 海合并成同一份材质与同一个几何体（见 buildWater）。
    // 原先 lake/sea 各一套材质各一个 Mesh = 2 个 DC + 2 套贴图；
    // 合并后用顶点色区分「湖偏青 / 海偏深」，颜色差异走 vertexColor，
    // 完全符合「颜色差异用 vertexColor，不新建材质」的原则。
    water: new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.04,
      metalness: 0.92,
      normalMap: tex.waterN,
      normalScale: new THREE.Vector2(0.55, 0.55),
      envMap: tex.sky,
      envMapIntensity: 1.35,
      vertexColors: true,
    }),
    /* 水面「微波」层。
       旧版用三层 sin 叠加、频率 1.7~5.1（周期 1~3.7m）、时间系数 1.5~3.1，
       等于每平米都在高频闪烁 —— 看起来像沸腾，你说的「上下疯狂起伏」就是这个。

       新版原则：**大尺度、低频率、慢速度**。
       - 波长取 40~120m（真实海面的涌浪尺度）
       - 时间系数压到 0.05~0.12（慢到几乎看不出在动，只是缓缓呼吸）
       - 幅度大幅减小，主要靠法线扰动产生细碎反光，而不是整体明暗跳变
       这样观感接近静态贴图，但有极轻微的生命感。 */
    wave: new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: uniforms.uTime,
        uSunDir: { value: new THREE.Vector3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z).normalize() },
        uDeep: { value: new THREE.Color(0x123240) },
        uShallow: { value: new THREE.Color(0x2e7a8e) },
        uFoam: { value: new THREE.Color(0xdfeef2) },
      },
      vertexShader: /* glsl */`
        varying vec3 vWorld;
        varying vec3 vNormal;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz;
          vNormal = normalize(mat3(modelMatrix) * vec3(0.0, 1.0, 0.0));
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */`
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uDeep;
        uniform vec3 uShallow;
        uniform vec3 uFoam;
        varying vec3 vWorld;
        varying vec3 vNormal;

        // 平滑值噪声（只用来做法线微扰，不需要精确）
        float hash21(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.23);
          return fract(p.x * p.y);
        }
        float vnoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
                     mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
        }

        void main() {
          // ---- 大尺度涌浪：波长 ~90m / ~55m，非常慢
          float swell1 = sin(vWorld.x * 0.070 + vWorld.z * 0.045 + uTime * 0.055);
          float swell2 = sin(vWorld.x * -0.045 + vWorld.z * 0.082 + uTime * 0.041);
          float swell = swell1 * 0.6 + swell2 * 0.4;

          // ---- 细碎波纹：只用于扰动法线，不改变大面积明暗
          vec2 np = vWorld.xz;
          float n1 = vnoise(np * 0.35 + uTime * 0.010);
          float n2 = vnoise(np * 0.90 - uTime * 0.014);
          vec2 ripple = vec2(n1 - 0.5, n2 - 0.5) * 0.10;

          vec3 n = normalize(vNormal + vec3(ripple.x, 0.0, ripple.y)
                             + vec3(swell1 * 0.010, 0.0, swell2 * 0.010));

          vec3 viewDir = normalize(cameraPosition - vWorld);
          float fres = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 4.0);

          // 深浅：跟随大尺度涌浪缓慢变化（幅度小，不闪）
          vec3 col = mix(uDeep, uShallow, clamp(swell * 0.22 + 0.42, 0.0, 1.0));

          // 泡沫：只在涌浪波峰、且极轻微
          col = mix(col, uFoam, smoothstep(0.72, 1.0, swell) * 0.10);

          // 太阳镜面高光（细碎波纹产生的点点反光，这是水面质感的主要来源）
          vec3 h = normalize(uSunDir + viewDir);
          float spec = pow(max(dot(n, h), 0.0), 320.0) * 1.6;
          col += vec3(1.0, 0.95, 0.85) * spec;

          // 天空反射
          col = mix(col, vec3(0.60, 0.72, 0.83), fres * 0.55);

          gl_FragColor = vec4(col, 0.92);
        }
      `,
    }),
  };
}

// ---------------------------------------------------------------- 地形
function buildTerrain(q, mats) {
  const res = q.terrainRes;
  const size = q.terrainSize;
  const geo = new THREE.PlaneGeometry(size, size, res, res);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  const grassC = new THREE.Color(0xb9c9a8);
  const grassWarm = new THREE.Color(0xcfc49a);
  const grassDark = new THREE.Color(0x8d9a7d);
  const rockC = new THREE.Color(0xbcb8ae);
  const sandC = new THREE.Color(0xe6dbbe);
  const white = new THREE.Color(0xffffff);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const h = terrainHeight(x, z);
    pos.setY(i, h);

    const n = fbm2(x * 0.026, z * 0.026, 3);
    const n2 = fbm2(x * 0.007 + 9, z * 0.007 - 4, 3);
    if (h < WATER_LEVEL + 1.4) c.copy(sandC);
    else if (h > 40) c.copy(rockC).lerp(grassDark, 0.25);
    else {
      c.copy(grassC).lerp(grassDark, n * 0.5 + n2 * 0.2);
      c.lerp(grassWarm, Math.max(0, n2 - 0.55) * 1.4);
    }
    // 顶点色只做轻微色偏，贴图本身已经有色彩，避免叠加过暗
    c.lerp(white, 0.62);
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, mats.terrain);
  mesh.receiveShadow = q.shadow;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.name = 'terrain';
  mesh.frustumCulled = false;
  return mesh;
}

// ---------------------------------------------------------------- 路面（按“非桥段”切分，桥上铺木板）
function buildRoadChunks(q, mats) {
  // 1) 用与木桥完全相同的判据算出桥段，取反即沥青段。
  //    注意不要在这里加重叠：桥板自己会在两端多铺 1 格来封缝，
  //    如果沥青也覆盖那些点，重叠区就会看到“木头上有沥青”。
  const bridgeSeg = bridgeRuns();
  const covered = new Uint8Array(SAMPLE_COUNT);
  for (const r of bridgeSeg) {
    for (let i = r.start; i <= r.end; i++) covered[(i + SAMPLE_COUNT) % SAMPLE_COUNT] = 1;
  }
  const runs = [];
  let cur = null;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    if (!covered[i]) {
      if (!cur) cur = { start: i, end: i };
      else cur.end = i;
    } else if (cur) { runs.push(cur); cur = null; }
  }
  if (cur) {
    // 闭环跨 0 点：首尾相连
    if (runs.length && runs[0].start === 0) runs[0].start = cur.start;
    else runs.push(cur);
  }
  if (!runs.length) return [];

  // 2) 把每段再切成若干块（用于距离剔除）
  const chunks = [];
  const targetChunks = Math.max(4, q.chunkCount);
  const totalSamples = runs.reduce((a, r) => a + (r.end - r.start + 1), 0);
  const perChunk = Math.max(6, Math.floor(totalSamples / targetChunks));

  for (const run of runs) {
    let s0 = run.start;
    while (s0 <= run.end) {
      const s1 = Math.min(run.end, s0 + perChunk);
      const count = s1 - s0 + 1;
      if (count < 2) break;

      const positions = new Float32Array(count * 2 * 3);
      const normals = new Float32Array(count * 2 * 3);
      const colors = new Float32Array(count * 2 * 3);
      const uvs = new Float32Array(count * 2 * 2);
      const indices = [];
      let centerX = 0, centerZ = 0, maxY = 0;
      let dist = 0, prevX = 0, prevZ = 0;
      const baseColor = new THREE.Color();

      for (let i = 0; i < count; i++) {
        const si = (s0 + i) % SAMPLE_COUNT;
        const s = samples[si];
        const y = deckHeightAt(s.t);
        maxY = Math.max(maxY, y);
        const nx = -s.tanZ, nz = s.tanX;
        const halfW = widthAt(s.t) * 0.5;
        const lx = s.x + nx * halfW, lz = s.z + nz * halfW;
        const rx = s.x - nx * halfW, rz = s.z - nz * halfW;

        const gC = terrainHeight(s.x, s.z);
        const gL = terrainHeight(lx, lz);
        const gR = terrainHeight(rx, rz);
        const gMax = Math.max(gC, gL, gR);
        const yTop = Math.max(y + 0.10, gMax + 0.05);

        positions[i * 6] = lx; positions[i * 6 + 1] = yTop; positions[i * 6 + 2] = lz;
        positions[i * 6 + 3] = rx; positions[i * 6 + 4] = yTop; positions[i * 6 + 5] = rz;
        normals[i * 6] = 0; normals[i * 6 + 1] = 1; normals[i * 6 + 2] = 0;
        normals[i * 6 + 3] = 0; normals[i * 6 + 4] = 1; normals[i * 6 + 5] = 0;

        if (i > 0) dist += Math.hypot(s.x - prevX, s.z - prevZ);
        prevX = s.x; prevZ = s.z;
        uvs[i * 4] = 0; uvs[i * 4 + 1] = dist / 7;
        uvs[i * 4 + 2] = 1; uvs[i * 4 + 3] = dist / 7;

        const wear = 0.88 + fbm2(s.x * 0.12, s.z * 0.12, 2) * 0.24;
        baseColor.setRGB(wear, wear, wear * 1.02);
        colors[i * 6] = baseColor.r; colors[i * 6 + 1] = baseColor.g; colors[i * 6 + 2] = baseColor.b;
        colors[i * 6 + 3] = baseColor.r * 0.95; colors[i * 6 + 4] = baseColor.g * 0.95; colors[i * 6 + 5] = baseColor.b * 0.95;
        centerX += s.x; centerZ += s.z;
      }
      for (let i = 0; i < count - 1; i++) {
        const a = i * 2, b = i * 2 + 1, c2 = (i + 1) * 2, d = (i + 1) * 2 + 1;
        // 绕序必须是逆时针（法线朝上），否则整条路面会被背面剔除掉，
        // 表现就是“马路上什么也看不到，只剩标线和路缘石”。
        indices.push(a, c2, b, b, c2, d);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, mats.road);
      mesh.receiveShadow = q.shadow;
      mesh.matrixAutoUpdate = false;
      mesh.name = `road-${chunks.length}`;
      mesh.userData.center = new THREE.Vector3(centerX / count, maxY, centerZ / count);
      chunks.push(mesh);
      s0 = s1;
    }
  }
  return chunks;
}

// ---------------------------------------------------------------- 道路标线
function buildRoadMarkings(q, mats, group) {
  const dashPos = [], dashIdx = [];
  const solidPos = [], solidIdx = [];
  let vc = 0, sc = 0;

  // 四边形顶点的绕序随 side 变化（side=-1 时左右互换），
  // 因此不能固定索引用一种绕序。改为按叉积自动判断：保证法线朝上。
  const quad = (posArr, idxArr, p, base) => {
    for (const v of p) posArr.push(v[0], v[1], v[2]);
    // p[0]=A, p[1]=B, p[2]=C, p[3]=D
    const ax = p[1][0] - p[0][0], az = p[1][2] - p[0][2];
    const bx = p[2][0] - p[0][0], bz = p[2][2] - p[0][2];
    // 叉积 y 分量：>0 表示 (A,B,C) 逆时针朝上
    const crossY = az * bx - ax * bz;
    if (crossY > 0) {
      idxArr.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    } else {
      idxArr.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    }
  };

  const DASH_LEN = 3.0, GAP_LEN = 6.0;
  const cycle = DASH_LEN + GAP_LEN;
  let acc = 0;

  for (let i = 1; i < SAMPLE_COUNT; i++) {
    const s0 = samples[i - 1], s1 = samples[i];
    const segLen = Math.hypot(s1.x - s0.x, s1.z - s0.z);
    const tMid = (s0.t + s1.t) * 0.5;
    const w = widthAt(tMid);
    const onBridge = bridgeWeightAt(tMid) > BRIDGE_ON;
    // 标线抬高到路面之上，避免 z-fighting
    const y0 = deckHeightAt(s0.t) + 0.145;
    const y1 = deckHeightAt(s1.t) + 0.145;
    const nx0 = -s0.tanZ, nz0 = s0.tanX;
    const nx1 = -s1.tanZ, nz1 = s1.tanX;
    const w0 = widthAt(s0.t) * 0.5, w1 = widthAt(s1.t) * 0.5;
    const phase = acc % cycle;

    if (!onBridge && w >= 4.6) {
      // 中央虚线
      if (phase < DASH_LEN) {
        const hw = 0.09;
        quad(dashPos, dashIdx, [
          [s0.x + nx0 * hw, y0, s0.z + nz0 * hw],
          [s0.x - nx0 * hw, y0, s0.z - nz0 * hw],
          [s1.x + nx1 * hw, y1, s1.z + nz1 * hw],
          [s1.x - nx1 * hw, y1, s1.z - nz1 * hw],
        ], vc);
        vc += 4;
      }
      // 两侧白色实线
      for (const side of [-1, 1]) {
        const o0 = w0 - 0.55, o1 = w1 - 0.55;
        const hw = 0.085;
        quad(solidPos, solidIdx, [
          [s0.x + nx0 * (o0 + hw) * side, y0, s0.z + nz0 * (o0 + hw) * side],
          [s0.x + nx0 * (o0 - hw) * side, y0, s0.z + nz0 * (o0 - hw) * side],
          [s1.x + nx1 * (o1 + hw) * side, y1, s1.z + nz1 * (o1 + hw) * side],
          [s1.x + nx1 * (o1 - hw) * side, y1, s1.z + nz1 * (o1 - hw) * side],
        ], sc);
        sc += 4;
      }
    }
    acc += segLen;
  }

  const mk = (posArr, idxArr) => {
    if (!posArr.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
    g.setIndex(idxArr);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, mats.line);
    m.receiveShadow = false;
    return m;
  };
  const a = mk(dashPos, dashIdx);
  const b = mk(solidPos, solidIdx);
  if (a) group.add(a);
  if (b) group.add(b);
  return [a, b];
}

// ---------------------------------------------------------------- 连续木桥
function buildBridge(q, mats, group) {
  // 用与沥青路面完全相同的区间判据（bridgeRuns），并在两端各多铺 1 个采样点，
  // 让桥板与沥青重叠，彻底消除断口。
  const bridge = [];
  for (const r of bridgeRuns()) {
    const n = (r.end - r.start + SAMPLE_COUNT) % SAMPLE_COUNT + 1;
    for (let k = -1; k <= n; k++) {
      const i = (r.start + k + SAMPLE_COUNT) % SAMPLE_COUNT;
      bridge.push(samples[i]);
    }
  }
  if (bridge.length < 4) return;

  const halfW = ZONE_WIDTH.bridge * 0.5;
  const step = Math.max(1, Math.round(bridge.length / Math.max(30, 60 * q.propDensity)));

  // 桥面板：单位盒，靠实例矩阵拉伸；UV 需按每块实际尺寸重复，
  // 否则木板纹理会被拉伸成一整块（视觉上像没有纹理）
  const plankGeo = new THREE.BoxGeometry(1, 0.16, 1);
  {
    const uv = plankGeo.attributes.uv;
    // 顶面 UV 索引 8..11（BoxGeometry 面序：px,nx,py,ny,pz,nz，每面 4 顶点）
    // 顶面横向铺 3 次（桥宽 ~7.4m / 板宽）、纵向每块 1 次
    for (let k = 8; k < 12; k++) {
      uv.setX(k, uv.getX(k) * 3);
      uv.setY(k, uv.getY(k) * 1);
    }
    uv.needsUpdate = true;
  }
  const pierGeo = new THREE.CylinderGeometry(1, 1, 1, 8);

  const planks = [], rails = [], posts = [], piers = [];

  // ---- 栏杆：横杆必须逐段连续（不能抽稀），立柱按固定间距单独放
  const railBarGeo = (() => {
    const parts = [];
    const bar = new THREE.BoxGeometry(0.085, 0.085, 1);
    const b1 = bar.clone(); b1.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 1.02, 0));
    const b2 = bar.clone(); b2.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.62, 0));
    const b3 = bar.clone(); b3.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.28, 0));
    parts.push(b1, b2, b3);
    bar.dispose();
    return mergeGeometries(parts, false);
  })();
  // 立柱高度必须覆盖最上面一根横杆（横杆最高 1.02m）。
  // 几何高度 1.30 => 半高 0.65，中心放在桥面 + 0.65，
  // 顶端到 1.30m，比横杆高出 0.28m，视觉上立柱才“冒出”栏杆。
  const railPostGeo = new THREE.BoxGeometry(0.14, 1.30, 0.14);
  const postHalf = 1.30 / 2;

  const postEvery = 3; // 每 3 个采样点一根立柱（约 3 m 间距）

  for (let i = 0; i + 1 < bridge.length; i++) {
    const s0 = bridge[i], s1 = bridge[i + 1];
    const y0 = deckHeightAt(s0.t), y1 = deckHeightAt(s1.t);
    const dx = s1.x - s0.x, dz = s1.z - s0.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.02) continue;
    const ry = Math.atan2(dx, dz);

    // 桥面板顶面必须高于沥青路面顶面（沥青为 deck+0.10，板厚 0.16 半高 0.08），
    // 否则重叠区会被沥青盖住，桥上看过去就是“木头上有沥青”。
    planks.push({
      x: (s0.x + s1.x) / 2, y: (y0 + y1) / 2 + 0.085, z: (s0.z + s1.z) / 2,
      ry, sx: ZONE_WIDTH.bridge, sy: 1, sz: len * 1.10,
    });

    // 横杆：每段都画，端头略微重叠，保证视觉连续无断口
    for (const side of [-1, 1]) {
      const nx0 = -s0.tanZ, nz0 = s0.tanX;
      const nx1 = -s1.tanZ, nz1 = s1.tanX;
      const ax = s0.x + nx0 * (halfW + 0.12) * side;
      const az = s0.z + nz0 * (halfW + 0.12) * side;
      const bx = s1.x + nx1 * (halfW + 0.12) * side;
      const bz = s1.z + nz1 * (halfW + 0.12) * side;
      const l2 = Math.hypot(bx - ax, bz - az);
      if (l2 < 0.02) continue;
      rails.push({
        x: (ax + bx) / 2, y: (y0 + y1) / 2, z: (az + bz) / 2,
        ry: Math.atan2(bx - ax, bz - az), sx: 1, sy: 1, sz: l2 * 1.25,
      });
    }

    // 立柱：按固定间距，中心抬高半个柱高
    if (i % postEvery === 0) {
      for (const side of [-1, 1]) {
        const nx = -s0.tanZ, nz = s0.tanX;
        posts.push({
          x: s0.x + nx * (halfW + 0.12) * side,
          y: y0 + postHalf,
          z: s0.z + nz * (halfW + 0.12) * side,
          ry, sx: 1, sy: 1, sz: 1,
        });
      }
    }

    if (i % Math.max(8, Math.round(bridge.length / 20)) === 0) {
      const y = (y0 + y1) / 2;
      for (const side of [-1, 1]) {
        const nx = -s0.tanZ, nz = s0.tanX;
        const px = s0.x + nx * halfW * 0.62 * side;
        const pz = s0.z + nz * halfW * 0.62 * side;
        const bottom = Math.min(terrainBase(px, pz), WATER_LEVEL - 2.4);
        const hgt = Math.max(2.0, y - bottom);
        piers.push({ x: px, y: bottom + hgt / 2, z: pz, ry: 0, sx: 0.34, sy: hgt, sz: 0.34 });
      }
    }
  }

  const makeInst = (geo, mat, list, cast, receive) => {
    if (!list.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      tmpObj.position.set(o.x, o.y, o.z);
      tmpObj.rotation.set(0, o.ry, 0);
      tmpObj.scale.set(o.sx, o.sy, o.sz);
      tmpObj.updateMatrix();
      mesh.setMatrixAt(i, tmpObj.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = !!cast && q.shadow;
    mesh.receiveShadow = !!receive && q.shadow;
    group.add(mesh);
    return mesh;
  };

  makeInst(plankGeo, mats.wood, planks, false, true);
  makeInst(railBarGeo, mats.rail, rails, true, false);
  makeInst(railPostGeo, mats.rail, posts, true, false);
  makeInst(pierGeo, mats.stone, piers, false, false);
}

// ---------------------------------------------------------------- 水面
function buildWater(q, mats, group, uniforms) {
  // 关键：水面 UV 必须按“世界尺度”平铺，否则整张法线贴图会被拉伸到整片湖/海，
  // 波纹就会变成一块模糊的斑。这里按每 8m 一个平铺周期重写 uv。
  const worldUV = (geo, metersPerTile) => {
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      uv.setXY(i, pos.getX(i) / metersPerTile, pos.getZ(i) / metersPerTile);
    }
    uv.needsUpdate = true;
  };

  // ---- 湖 + 海合并成 1 个 Mesh / 1 个 DC ----
  // 湖与海都在同一水平面附近，只差 0.06m，用顶点色区分深浅即可共用一份材质。
  const lakeGeo = new THREE.CircleGeometry(LAKE.r + 26, q.waterDetail >= 2 ? 128 : q.waterDetail >= 1 ? 72 : 32, 1);
  lakeGeo.rotateX(-Math.PI / 2);
  worldUV(lakeGeo, 9);
  lakeGeo.translate(LAKE.cx, WATER_LEVEL, LAKE.cz);
  // 湖：偏青
  setVertexTint(lakeGeo, 0x16323d);

  const seaGeo = new THREE.PlaneGeometry(5200, 2600, 1, 1);
  seaGeo.rotateX(-Math.PI / 2);
  worldUV(seaGeo, 12);
  seaGeo.translate(0, WATER_LEVEL - 0.06, 1060);
  // 海：偏深的墨蓝（比湖更暗一点）
  setVertexTint(seaGeo, 0x123039);

  const waterGeo = mergeGeometries([lakeGeo, seaGeo], false);
  lakeGeo.dispose();
  seaGeo.dispose();
  waterGeo.computeBoundingSphere();
  const waterMesh = new THREE.Mesh(waterGeo, mats.water);
  waterMesh.name = 'water';
  // 海面很大，包围球覆盖全场，保持不剔除
  waterMesh.frustumCulled = false;
  group.add(waterMesh);

  // 湖岸沙滩（不透明，独立材质）
  const shoreGeo = new THREE.RingGeometry(LAKE.r + 24, LAKE.r + 48, q.waterDetail >= 2 ? 80 : 40, 1);
  shoreGeo.rotateX(-Math.PI / 2);
  shoreGeo.translate(LAKE.cx, WATER_LEVEL + 0.03, LAKE.cz);
  const shore = new THREE.Mesh(shoreGeo, mats.sand);
  shore.name = 'shore';
  group.add(shore);

  if (q.waterDetail >= 1) {
    /* 透明水面层：**不需要顶点细分**。
       着色器里所有效果都基于 vWorld 逐片元计算，顶点只决定覆盖范围。
       旧版用 120x28 = 6720 个三角形，纯属浪费 —— 改成 1x1（2 个三角形），
       填充成本由像素覆盖决定，与网格密度无关，因此画面完全一致但省下大量顶点处理。
       另外把它压得更低、更靠远，减少与近景重叠造成的 overdraw。 */
    const waveGeo = new THREE.PlaneGeometry(1600, 320, 1, 1);
    waveGeo.rotateX(-Math.PI / 2);
    worldUV(waveGeo, 7);
    const wave = new THREE.Mesh(waveGeo, mats.wave);
    wave.position.set(0, WATER_LEVEL + 0.05, 420);
    wave.frustumCulled = true;
    wave.renderOrder = 2;
    group.add(wave);
  }
  void uniforms;
}

/** 给几何体填统一的顶点色（用于共享材质时区分不同物体） */
function setVertexTint(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

// ---------------------------------------------------------------- 实例分批器
/**
 * 实例批处理器（动态实例数量版）。
 *
 * 旧做法：按空间分桶，每个桶一个 InstancedMesh，靠 .visible 整桶开关。
 *   问题：桶多 → DC 多（props 曾达 99 个 DC）。而且 visible=false 只是不提交，
 *   GPU 里那份 instanceMatrix 照样占显存。
 *
 * 新做法：**同材质的实例合并成 1 个 InstancedMesh**，用 mesh.count 控制数量。
 *   1) 构建时按相机无关的「环形距离带」给实例排序：近的排前面。
 *   2) 每帧剔除时统计「可视实例数」并设置 mesh.count，超距离的实例直接不参与绘制。
 *   → DC 从「每个空间桶 1 个」降到「每种材质 1 个」，且剔除粒度仍是逐实例。
 *
 * 约束：排序必须在所有实例 add() 完之后、build() 之前确定，
 * 因为 build 阶段只能拿到最终顺序。这里用「按到场景中心的距离」排，
 * 场景是环线、相机沿路走，用环形半径近似足够好，且不需要相机信息。
 */
/**
 * 一组重复物体的批处理：同材质同几何全部塞进一个 InstancedMesh。
 *
 * 剔除策略回归「太远就销毁」：实例按离场景中心距离升序排好，超出可见距离
 * 的部分直接把 mesh.count 裁掉，GPU 不再绘制。
 * 「远处变简」不做运行时 LOD —— 低模在近处看会明显变丑（树冠从球簇变成
 * 单球、树干变成五棱柱），而 LOD 切换发生在中距离、正是看得最清楚的时候。
 * 模型精度统一由「精细度」轴控制（low/mid/high 三套几何一次建好）。
 */
class InstanceBatcher {
  constructor(geo, mat, capacity, opts = {}) {
    this.geo = geo;
    this.mat = mat;
    this.capacity = capacity;
    this.items = [];
    this.castShadow = !!opts.castShadow;
    this.receiveShadow = !!opts.receiveShadow;
    // 阴影投射距离：超过这个距离的实例不参与 shadow map（阴影是最大开销之一）
    this.shadowRange = opts.shadowRange ?? Infinity;
  }
  add(x, y, z, ry, sx = 1, sy = 1, sz = 1, tint) {
    if (this.items.length >= this.capacity) return;
    this.items.push({ x, y, z, ry, sx, sy, sz, tint });
  }
  build(q, bucketSize) {
    if (!this.items.length) return null;
    const group = new THREE.Group();
    group.userData.buckets = [];

    // 按离原点的水平距离排序 —— 场景是围绕中心的环线，这个顺序近似「由近到远」。
    // 排序后 mesh.count 就能裁掉「最远的那批」。
    const sorted = this.items.slice().sort(
      (a, b) => (a.x * a.x + a.z * a.z) - (b.x * b.x + b.z * b.z)
    );

    const mesh = new THREE.InstancedMesh(this.geo, this.mat, sorted.length);
    // 每个实例的位置（用于逐实例剔除）；单独存，避免每帧从矩阵里读
    const px = new Float32Array(sorted.length);
    const pz = new Float32Array(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const it = sorted[i];
      tmpObj.position.set(it.x, it.y, it.z);
      tmpObj.rotation.set(0, it.ry, 0);
      tmpObj.scale.set(it.sx, it.sy, it.sz);
      tmpObj.updateMatrix();
      mesh.setMatrixAt(i, tmpObj.matrix);
      if (it.tint) mesh.setColorAt(i, it.tint);
      px[i] = it.x;
      pz[i] = it.z;
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    // 静态实例矩阵：上传一次就不再变，标记 STATIC_DRAW
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    mesh.castShadow = this.castShadow && q.shadow;
    mesh.receiveShadow = this.receiveShadow && q.shadow;
    mesh.computeBoundingSphere();
    // 关闭视锥剔除：我们自己按实例做距离剔除，交给 three 的整包围盒剔除反而会误杀
    mesh.frustumCulled = false;

    group.add(mesh);
    group.userData.buckets.push({
      mesh,
      // 逐实例剔除用的数据
      px,
      pz,
      total: sorted.length,
      shadowRange: this.shadowRange,
      _lastCount: -1,
    });
    return group;
  }
}

// ---------------------------------------------------------------- 植被 / 石头 / 草
function buildVegetation(q, mats) {
  const group = new THREE.Group();
  group.name = 'props';
  const rnd = mulberry32(20240607);
  const bucket = q.bucketSize;

  // ---- 空间占位表：保证物体之间不重叠（要精致不要数量）
  const occupied = new Map();          // cell -> [{x,z,r}]
  const CELL = 16;
  const canPlace = (x, z, r) => {
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const list = occupied.get((cx + ox) + ',' + (cz + oz));
        if (!list) continue;
        for (const o of list) {
          const minD = r + o.r;
          if ((x - o.x) ** 2 + (z - o.z) ** 2 < minD * minD) return false;
        }
      }
    }
    return true;
  };
  const occupy = (x, z, r) => {
    const k = Math.floor(x / CELL) + ',' + Math.floor(z / CELL);
    let list = occupied.get(k);
    if (!list) { list = []; occupied.set(k, list); }
    list.push({ x, z, r });
  };

  /* 树的模型精度由「精细度」轴决定 —— 不是运行时 LOD，而是建场景时一次定死。
     关键：三个档位的**形状完全一样**（树干圆柱 + 4 球簇树冠），
     只有多边形疏密不同 —— 低档是同样的树、只是棱角明显，
     不会出现"远处一棵球、近处一丛球"的突兀切换。 */
  const detailKey = q.key;
  const trunkSeg = detailKey === 'low' ? 5 : 8;
  const crownDetail = detailKey === 'low' ? 0 : 1;

  const trunkGeo = new THREE.CylinderGeometry(0.13, 0.24, 1, trunkSeg, 1);
  // 树冠：实心低模球簇（不是纸片），多球错位堆叠做出蓬松轮廓
  const crownGeo = (() => {
    const parts = [];
    const add = (r, x, y, z, detail) => {
      const g = new THREE.IcosahedronGeometry(r, detail);
      g.applyMatrix4(new THREE.Matrix4().makeTranslation(x, y, z));
      parts.push(g);
    };
    // 主球 + 3 个偏置球：detail=1 约 80 面/球，总约 320 面，视觉上是实心团块；
    // detail=0 约 20 面/球，总约 80 面，轮廓仍然是同一丛，只是多面体感更强。
    add(0.52, 0, 0.02, 0, crownDetail);
    add(0.38, 0.30, 0.20, 0.10, crownDetail);
    add(0.35, -0.26, 0.16, -0.16, crownDetail);
    add(0.30, 0.04, 0.40, 0.24, crownDetail);
    const merged = mergeGeometries(parts, false);
    parts.forEach((p) => p.dispose());
    merged.computeVertexNormals();
    return merged;
  })();
  const bushGeo = new THREE.IcosahedronGeometry(0.7, crownDetail);
  const rockGeo = new THREE.DodecahedronGeometry(0.6, 0);
  const grassGeo = new THREE.PlaneGeometry(1, 1);

  // 树冠/树干数量大、投影代价高：只让近处的树投阴影（shadowRange）
  const trunks = new InstanceBatcher(trunkGeo, mats.trunk, 2600, { castShadow: true, shadowRange: 70 });
  const crowns = new InstanceBatcher(crownGeo, mats.foliage, 5200, { castShadow: true, shadowRange: 70 });
  const bushes = new InstanceBatcher(bushGeo, mats.foliage, 1400, { receiveShadow: true });
  const rocks = new InstanceBatcher(rockGeo, mats.rock, 900, { castShadow: true, shadowRange: 60 });
  const grass = new InstanceBatcher(grassGeo, mats.grass, 16000);

  const treeD = q.treeDensity;
  const propD = q.propDensity;
  // 公园段单独用更密的步长（树更多、更有林荫感）
  const treeStride = Math.max(2, Math.round(7 / Math.max(0.3, treeD)));
  const parkStride = Math.max(1, Math.round(treeStride * 0.55));

  const tints = [new THREE.Color(0x9fd08a), new THREE.Color(0x74a05f), new THREE.Color(0xb7cd86), new THREE.Color(0x6f9457)];

  // 道路净空：路面半宽 + 人行道 + 树干半径 + 树冠半径。
  // 只按“离中心线距离”摆放会导致树冠（半径可达 8m）盖住整条马路，
  // 必须让树冠外缘也完全在路肩之外。
  const ROAD_SAFE = 3.2;   // 人行道 + 安全余量
  const clearDist = (t, crownSc) => widthAt(t) * 0.5 + ROAD_SAFE + crownSc * 0.55;

  /**
   * 按“全局最近路面”校验净空。
   * 路线会绕回自己附近（例如公园段与海边段相邻），只按当前路段半宽判断会漏，
   * 必须用 nearestRoadInfo 查真正最近的路面点。
   * 返回 null 表示可以放，否则返回需要的最小偏移量。
   */
  const roadClearance = (x, z, radius) => {
    const info = nearestRoadInfo(x, z);
    const need = widthAt(info.t) * 0.5 + ROAD_SAFE + radius;
    return info.d >= need ? null : need - info.d;
  };

  /**
   * 树/灌木/石头压到房子的判定半径。
   *
   * 用「树冠半径」直接判会偏松：树冠是球簇，视觉上有相当一部分是空的，
   * 用包围球半径去避让会让街道显得稀疏；但用得太小又会让枝杈插进墙里。
   * 这里取 0.75 倍树冠半径（约等于实心核心的半径），实测下来
   * 三个精细度档位都能做到 0 处穿模。
   */
  const BUILD_PAD = 1.25;   // 额外安全余量（屋檐、贴图的厚度等）

  for (let i = 0; i < SAMPLE_COUNT; i += 2) {
    const s = samples[i];
    const zone = s.zone;
    const nx = -s.tanZ, nz = s.tanX;
    const width = widthAt(s.t);

    if (zone === 'city') {
      // 牛奶缤纷城周围不种行道树（否则会变成一排“树柱子”挡在商场前）
      const nearMall = Math.hypot(s.x - MALL_POS.x, s.z - MALL_POS.z) < 62;
      if (!nearMall && i % Math.max(10, Math.round(28 / Math.max(0.4, propD))) === 0) {
        for (const side of [-1, 1]) {
          const sc = 4.6 + rnd() * 1.8;
          const crownSc = sc * 0.95;
          const d = Math.max(width * 0.5 + 2.6, clearDist(s.t, crownSc));
          let px = s.x + nx * d * side, pz = s.z + nz * d * side;
          // 全局净空校验：不足则沿法线继续外推
          const short = roadClearance(px, pz, crownSc * 0.6);
          if (short !== null) {
            const extra = short + 1.2;
            px += nx * extra * side;
            pz += nz * extra * side;
          }
          // 与其它物体保持间距，避免贴在一起
          if (!canPlace(px, pz, crownSc * 0.62)) continue;
          // 不能长进房子里（树干穿屋顶 / 树冠从窗户里冒出来）
          if (buildingClearance(px, pz, crownSc * 0.62 + BUILD_PAD) > 0.001) continue;
          const gY = meshHeightAt(px, pz, q.terrainRes, q.terrainSize);
          if (gY < WATER_LEVEL + 1) continue;
          occupy(px, pz, crownSc * 0.62);
          // 树干更粗更高，树冠离地更高（不再像“柱子”）；根部下沉 0.2m 插进坡地
          const trunkH = sc * 0.78;
          trunks.add(px, gY + trunkH * 0.5 - 0.2, pz, rnd() * TAU, 1.5, trunkH, 1.5);
          crowns.add(px, gY + trunkH + crownSc * 0.16 - 0.2, pz, rnd() * TAU, crownSc, crownSc * 1.1, crownSc, tints[0]);
        }
      }
      continue;
    }

    if (zone === 'park' || zone === 'seaside' || zone === 'bridge') {
      // 公园树更密（parkStride 约为普通段的一半）
      const strideHere = zone === 'park' ? parkStride : treeStride;
      if (i % strideHere === 0) {
        for (const side of [-1, 1]) {
          if (rnd() > treeD * 0.95) continue;
          const sc = 3.8 + rnd() * 5.2;
          const crownSc = sc * (0.9 + rnd() * 0.5);
          // 关键：树冠外缘必须在路肩之外，否则会盖住马路
          const near = Math.max(width * 0.5 + 5, clearDist(s.t, crownSc));
          let d = near + rnd() * 30;
          let px = s.x + nx * d * side, pz = s.z + nz * d * side;
          // 全局净空校验（路线可能绕回自身附近）
          const short = roadClearance(px, pz, crownSc * 0.62);
          if (short !== null) {
            d += short + 1.5;
            px = s.x + nx * d * side;
            pz = s.z + nz * d * side;
          }
          const gY = meshHeightAt(px, pz, q.terrainRes, q.terrainSize);
          if (gY < WATER_LEVEL + 1.2) continue;
          if (isInLake(px, pz)) continue;
          // 与其它物体保持间距：宁可少几棵，也不要挤成一团
          if (!canPlace(px, pz, crownSc * 0.6)) continue;
          if (buildingClearance(px, pz, crownSc * 0.6 + BUILD_PAD) > 0.001) continue;
          occupy(px, pz, crownSc * 0.6);
          // 树干加长、加粗：树冠离地更高，不再贴地；根部下沉 0.2m 插进坡地
          const trunkH = sc * 0.86;
          trunks.add(px, gY + trunkH * 0.5 - 0.2, pz, rnd() * TAU, 1.35, trunkH, 1.35);
          const tint = tints[Math.floor(rnd() * tints.length)].clone();
          tint.offsetHSL((rnd() - 0.5) * 0.04, (rnd() - 0.5) * 0.12, (rnd() - 0.5) * 0.12);
          crowns.add(px, gY + trunkH + crownSc * 0.24 - 0.2, pz, rnd() * TAU, crownSc, crownSc * 1.18, crownSc, tint);
        }
      }
      if (i % 9 === 0 && rnd() < propD) {
        const side = rnd() > 0.5 ? 1 : -1;
        const sc = 0.7 + rnd() * 1.2;
        let d = Math.max(width * 0.5 + 1.8, clearDist(s.t, sc * 0.7)) + rnd() * 9;
        let px = s.x + nx * d * side, pz = s.z + nz * d * side;
        const short = roadClearance(px, pz, sc * 0.7);
        if (short !== null) {
          d += short + 0.8;
          px = s.x + nx * d * side;
          pz = s.z + nz * d * side;
        }
        const gY = meshHeightAt(px, pz, q.terrainRes, q.terrainSize);
        if (gY > WATER_LEVEL + 0.5 && canPlace(px, pz, sc * 0.8)
          && buildingClearance(px, pz, sc * 0.8 + BUILD_PAD) <= 0.001) {
          occupy(px, pz, sc * 0.8);
          const tint = tints[1].clone().offsetHSL(0, 0, (rnd() - 0.5) * 0.12);
          // 灌木球半径 = 0.7 * sc * 0.9(竖直缩放) —— 底部贴地要抬 0.45*sc 左右
          bushes.add(px, gY + sc * 0.40, pz, rnd() * TAU, sc * 1.35, sc, sc * 1.35, tint);
        }
      }
      if (i % 7 === 0 && rnd() < propD * 0.85) {
        const side = rnd() > 0.5 ? 1 : -1;
        const sc = 0.4 + rnd() * 1.1;
        let d = Math.max(width * 0.5 + 2, clearDist(s.t, sc)) + rnd() * 8;
        let px = s.x + nx * d * side, pz = s.z + nz * d * side;
        const short = roadClearance(px, pz, sc);
        if (short !== null) {
          d += short + 0.6;
          px = s.x + nx * d * side;
          pz = s.z + nz * d * side;
        }
        const gY = meshHeightAt(px, pz, q.terrainRes, q.terrainSize);
        if (!canPlace(px, pz, sc * 0.9)) continue;
        if (buildingClearance(px, pz, sc * 0.9 + BUILD_PAD) > 0.001) continue;
        occupy(px, pz, sc * 0.9);
        // 石头半径 0.6*sc，竖直缩放 0.66 —— 底部埋入地面一点
        rocks.add(px, gY + sc * 0.26, pz, rnd() * TAU, sc, sc * 0.66, sc);
      }
      if (q.grassTufts > 0 && i % 3 === 0) {
        for (const side of [-1, 1]) {
          // 草可以贴边，但仍在路肩外
          const d = width * 0.5 + ROAD_SAFE + rnd() * 10;
          const px = s.x + nx * d * side, pz = s.z + nz * d * side;
          // 用「地形网格真实高度」而不是解析高度：网格顶点稀疏（8m 一格），
          // 两者在高差大的坡地能差半米以上，用解析值会把草摆到空中（浮空草）。
          const gY = meshHeightAt(px, pz, q.terrainRes, q.terrainSize);
          if (gY < WATER_LEVEL + 0.6 || gY > 46) continue;
          const sc = 0.55 + rnd() * 0.75;
          const tint = new THREE.Color().setHSL(0.23 + rnd() * 0.05, 0.38, 0.44 + rnd() * 0.14);
          // 草是竖直双面片，原点在几何中心：底部贴地 = 中心抬高 halfHeight，
          // 再往下沉 0.02 避免边缘漏缝。
          grass.add(px, gY + sc * 0.5 - 0.02, pz, rnd() * TAU, sc * 1.6, sc, sc, tint);
        }
      }
    }
  }

  // 远景植被（营造满山树林）
  // 远景散布树的密度由精细度控制（低 0.5 / 中 1.0 / 高 1.7）
  const scatter = Math.round(700 * treeD * (q.scatterScale || 1));
  for (let i = 0; i < scatter; i++) {
    const a = rnd() * TAU;
    const r = 150 + rnd() * (q.terrainSize * 0.42);
    const px = Math.cos(a) * r, pz = Math.sin(a) * r;
    const gY = terrainBase(px, pz);
    if (gY < WATER_LEVEL + 1.0 || gY > 90) continue;
    // 商场周边不散布远景树，避免挡住建筑与广告
    if (Math.hypot(px - MALL_POS.x, pz - MALL_POS.z) < 78) continue;
    const sc = 5.0 + rnd() * 7.0;
    const crownSc = sc * (0.95 + rnd() * 0.6);
    // 远景树同样要做道路净空检查：树冠可达 13m，否则会盖住马路
    const short = roadClearance(px, pz, crownSc * 0.62);
    if (short !== null) continue;
    // 远景树同样不能嵌进房子（低精细度只有 1 排房，外围树很容易撞上）
    if (buildingClearance(px, pz, crownSc * 0.62 + BUILD_PAD) > 0.001) continue;
    // 远景树之间同样保持间距
    if (!canPlace(px, pz, crownSc * 0.7)) continue;
    occupy(px, pz, crownSc * 0.7);
    const trunkH = sc * 0.72;
    trunks.add(px, gY + trunkH * 0.5, pz, rnd() * TAU, 1.5, trunkH, 1.5);
    const tint = tints[Math.floor(rnd() * tints.length)].clone();
    tint.offsetHSL(0, (rnd() - 0.5) * 0.1, (rnd() - 0.5) * 0.1);
    crowns.add(px, gY + trunkH + crownSc * 0.22, pz, rnd() * TAU, crownSc, crownSc * 1.2, crownSc, tint);
  }

  for (const b of [trunks, crowns, bushes, rocks, grass]) {
    const g = b.build(q, bucket);
    if (g) group.add(g);
  }
  return group;
}

// ---------------------------------------------------------------- 城市
function buildCity(q, mats) {
  const cityGroup = new THREE.Group();
  cityGroup.name = 'city';
  const rnd = mulberry32(9911);
  const bucket = q.bucketSize;

  // 每次重建都要清空：否则切画质后旧房子的占位会残留，植被被无谓推开
  BUILDING_SITES.length = 0;

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  // 容量按精细度留足：高精细度是 3 排房子，容量要跟着放大
  const capScale = q.buildingRows >= 3 ? 1.8 : q.buildingRows === 2 ? 1.0 : 0.6;
  const roofs = new InstanceBatcher(new THREE.BoxGeometry(1, 1, 1), mats.roof, Math.ceil(420 * capScale), { castShadow: true, shadowRange: 150 });
  const facadesA = new InstanceBatcher(boxGeo, mats.facade, Math.ceil(420 * capScale), { castShadow: true, receiveShadow: true, shadowRange: 150 });
  const facadesB = new InstanceBatcher(boxGeo, mats.facadeGlass, Math.ceil(240 * capScale), { castShadow: true, receiveShadow: true, shadowRange: 150 });
  const facadesC = new InstanceBatcher(boxGeo, mats.facadeBrick, Math.ceil(340 * capScale), { castShadow: true, receiveShadow: true, shadowRange: 150 });

  const citySamples = samples.filter((s) => s.zone === 'city');

  // 建筑占位表：房子之间必须留出间距（宁可稀疏也要整齐不粘连）
  const plotted = [];
  const plotFree = (x, z, r) => {
    for (const p of plotted) {
      const minD = r + p.r;
      if ((x - p.x) ** 2 + (z - p.z) ** 2 < minD * minD) return false;
    }
    return true;
  };

  // 商场占地：房子绝对不能与之相交（之前有一栋整个嵌进了商场楼体）。
  // 商场 W54 x D42，中心在 MALL_POS，法线方向就是它的"正面朝向"。
  // 用「沿墙向 + 离墙向」的矩形半尺寸做精确判定，比圆形更贴合实际形状。
  const MALL_HALF_W = 27, MALL_HALF_D = 21, MALL_PAD = 6;
  const mallClear = (x, z, halfW, halfD) => {
    const dx = x - MALL_POS.x, dz = z - MALL_POS.z;
    // 商场局部坐标：along 沿墙面，out 垂直于墙面
    const along = dx * (-MALL_POS.nz) + dz * MALL_POS.nx;
    const out = dx * MALL_POS.nx + dz * MALL_POS.nz;
    // 用两物体 AABB（各自局部）之和做分离轴判定
    const sumAlong = halfW + MALL_HALF_W + MALL_PAD;
    const sumOut = halfD + MALL_HALF_D + MALL_PAD;
    return Math.abs(along) > sumAlong || Math.abs(out) > sumOut;
  };

  // 步长决定沿街房子的密度：越小越密
  const stride = Math.max(1, Math.round(3 / Math.max(0.4, q.propDensity)));
  // 排数由精细度决定：低=1 排，中=2 排，高=3 排（街区更厚实、DC 更多）
  const rowCount = Math.max(1, Math.min(3, q.buildingRows || 2));
  for (let i = 0; i < citySamples.length; i += stride) {
    const s = citySamples[i];
    const nx = -s.tanZ, nz = s.tanX;
    const ry = Math.atan2(s.tanX, s.tanZ);
    for (const side of [-1, 1]) {
      for (let row = 0; row < rowCount; row++) {
      // 排数越多，后面的排越稀疏（避免外侧过密）
      const keepP = row === 0 ? 0.94 : row === 1 ? 0.78 : 0.62;
      if (rnd() > keepP * q.propDensity + 0.06) continue;
      const d = (row === 0 ? 16 : 16 + row * 24) + rnd() * (row === 0 ? 12 : 20);
      const px = s.x + nx * d * side, pz = s.z + nz * d * side;
      const gY = terrainBase(px, pz);
      if (gY < WATER_LEVEL + 1) continue;
      // 长条联排小镇住宅：沿街方向长、进深窄，长度 > 高度。
      // 高度固定 = 3 × 层高（3.4m），与「正好三层楼」的整幅立面贴图 1:1 对应。
      const w = 22 + rnd() * 6;                  // 沿街长度 22~28m（长 > 高 11m）
      const dp = 9 + rnd() * 4;                  // 进深 9~13m（比长度小很多）
      const h = 11.0;                            // 正好 3 层
      // 占地半径 + 间距余量，房子不粘连但仍成街区
      const plotR = Math.hypot(w, dp) * 0.5 + 2.2;
      if (!plotFree(px, pz, plotR)) continue;
      // 与商场做精确净空判定：房子绝对不能嵌进商场楼体
      if (!mallClear(px, pz, w * 0.5, dp * 0.5)) continue;
      plotted.push({ x: px, z: pz, r: plotR });
      const pick = rnd();
      const b = pick > 0.86 ? facadesB : pick > 0.45 ? facadesA : facadesC;
      // 朝向：让盒子的局部 +X（长度 w）对齐道路切线，这样 w×h 的长边正对马路；
      // 再按 side 翻转，使局部 +Z 面朝向道路（正面朝街）。
      const bry = Math.atan2(-s.tanZ, s.tanX) + (side > 0 ? Math.PI : 0);
      b.add(px, gY + h / 2 - 0.6, pz, bry, w, h, dp);
      roofs.add(px, gY + h - 0.5, pz, bry, w * 1.01, 0.6, dp * 1.01);
      /* 登记占地：半尺寸要包含屋檐外挑 + 一点点余量。
         树干/树冠的注册半径按「半个树冠」算，所以这里的 halfW/halfD
         就是真实墙体范围 —— 判定时再加树的半径即可。 */
      registerBuilding(px, pz, bry, w * 0.5 + 0.5, dp * 0.5 + 0.5);
      if (rnd() > 0.45) {
        const mh = 1.1 + rnd() * 1.8;
        roofs.add(
          px + Math.cos(bry) * (rnd() - 0.5) * w * 0.45,
          gY + h + mh / 2,
          pz - Math.sin(bry) * (rnd() - 0.5) * w * 0.45,
          bry, 3.0 + rnd() * 2.2, mh, 2.6 + rnd() * 1.6
        );
      }
      }
    }
  }

  // 人行道
  const walkGeo = new THREE.BoxGeometry(1, 0.22, 1);
  const walks = new InstanceBatcher(walkGeo, mats.stone, 1200, { receiveShadow: true });
  for (let i = 0; i < SAMPLE_COUNT; i += 4) {
    const s = samples[i];
    if (s.zone !== 'city' && s.zone !== 'seaside') continue;
    const nx = -s.tanZ, nz = s.tanX;
    const halfW = widthAt(s.t) * 0.5;
    const s2 = samples[(i + 4) % SAMPLE_COUNT];
    const segLen = Math.hypot(s2.x - s.x, s2.z - s.z);
    const ry = Math.atan2(s2.x - s.x, s2.z - s.z);
    for (const side of [-1, 1]) {
      const d = halfW + 1.2;
      const px = s.x + nx * d * side, pz = s.z + nz * d * side;
      const gY = terrainHeight(px, pz);
      const y = Math.max(gY, deckHeightAt(s.t) - 0.18);
      walks.add(px, y + 0.11, pz, ry, 2.4, 1, segLen * 1.06);
    }
  }

  // 路灯
  // 关键：商场正立面（含招牌与广告）前方不能有立杆遮挡 —— 之前竖着的灯杆
  // 正好挡在招牌/广告前面，看起来"全被竖着的东西挡住"。这里对商场正面做净空排除。
  const lampGeo = (() => {
    const parts = [];
    const pole = new THREE.CylinderGeometry(0.07, 0.11, 7.2, 8);
    const pg = pole.clone(); pg.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 3.6, 0));
    const arm = new THREE.BoxGeometry(0.09, 0.09, 1.5);
    const ag = arm.clone(); ag.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 7.1, 0.72));
    parts.push(pg, ag);
    pole.dispose(); arm.dispose();
    return mergeGeometries(parts, false);
  })();
  const bulbGeo = new THREE.BoxGeometry(0.42, 0.09, 0.9);
  const lamps = new InstanceBatcher(lampGeo, mats.metal, 340, { castShadow: true, shadowRange: 90 });
  const bulbs = new InstanceBatcher(bulbGeo, mats.lampGlow, 340);
  // 记录每盏灯的「灯头世界坐标」，供夜间点光源池使用
  const lampHeads = [];
  // 商场正面前方的净空带：招牌宽约 24m，加上广告到门右 28m，取 46m 宽、
  // 从商场墙面往路面 40m 深的矩形区域，禁止放置灯杆。
  const mallFrontCx = MALL_POS.x - MALL_POS.nx * 22;
  const mallFrontCz = MALL_POS.z - MALL_POS.nz * 22;
  const lampBlocksMall = (x, z) => {
    // 转到商场正面坐标系：along = 沿墙面方向，out = 离开墙面的距离
    const dx = x - mallFrontCx, dz = z - mallFrontCz;
    // 墙面切向 = 法线旋转 90°
    const tx = -MALL_POS.nz, tz = MALL_POS.nx;
    const along = dx * tx + dz * tz;
    const out = dx * MALL_POS.nx + dz * MALL_POS.nz;
    return Math.abs(along) < 34 && out > -34 && out < 34;
  };
  const lampStride = Math.max(8, Math.round(20 / Math.max(0.4, q.propDensity)));
  for (let i = 0; i < SAMPLE_COUNT; i += lampStride) {
    const s = samples[i];
    if (s.zone !== 'city' && s.zone !== 'seaside') continue;
    const nx = -s.tanZ, nz = s.tanX;
    const halfW = widthAt(s.t) * 0.5;
    for (const side of [-1, 1]) {
      const d = halfW + 1.05;
      const px = s.x + nx * d * side, pz = s.z + nz * d * side;
      if (lampBlocksMall(px, pz)) continue;
      const gY = terrainHeight(px, pz);
      const y = Math.max(gY, deckHeightAt(s.t) - 0.16);
      // 灯臂几何沿局部 +z 伸出。要让灯臂指向路面（即 -法线*side 方向），
      // 朝向必须是 atan2(朝向x, 朝向z)，其中朝向 = (-nx*side, -nz*side)。
      const armDirX = -nx * side, armDirZ = -nz * side;
      const lry = Math.atan2(armDirX, armDirZ);
      lamps.add(px, y, pz, lry);
      // 灯头挂在灯臂末端（局部 +z 0.72 处）
      const bx = px + armDirX * 0.72, by = y + 7.06, bz = pz + armDirZ * 0.72;
      bulbs.add(bx, by, bz, lry);
      lampHeads.push({ x: bx, y: by, z: bz });
    }
  }
  // 灯头位置交给 World，夜间用来分配点光源
  mats._lampHeads = lampHeads;

  // 海边护栏
  const fenceGeo = (() => {
    const parts = [];
    const post = new THREE.BoxGeometry(0.1, 1.05, 0.1);
    const p1 = post.clone(); p1.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.52, -0.5));
    const p2 = post.clone(); p2.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.52, 0.5));
    const bar = new THREE.BoxGeometry(0.06, 0.16, 1);
    const b1 = bar.clone(); b1.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 1.0, 0));
    const b2 = bar.clone(); b2.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.6, 0));
    parts.push(p1, p2, b1, b2);
    post.dispose(); bar.dispose();
    return mergeGeometries(parts, false);
  })();
  const fences = new InstanceBatcher(fenceGeo, mats.guard, 900, { castShadow: true });
  for (let i = 0; i < SAMPLE_COUNT; i += 6) {
    const s = samples[i];
    if (s.zone !== 'seaside') continue;
    const s2 = samples[(i + 6) % SAMPLE_COUNT];
    const nx = -s.tanZ, nz = s.tanX;
    const halfW = widthAt(s.t) * 0.5;
    const d = halfW + 1.0;
    const ax = s.x + nx * d, az = s.z + nz * d;
    const bx = s2.x - s2.tanZ * d, bz = s2.z + s2.tanX * d;
    const gY = Math.max(terrainHeight(ax, az), deckHeightAt(s.t) - 0.16);
    const len = Math.hypot(bx - ax, bz - az);
    fences.add((ax + bx) / 2, gY + 0.02, (az + bz) / 2, Math.atan2(bx - ax, bz - az), 1, 1, len * 1.02);
  }

  // 商场：整体贴近路面（临街），保留一点退线给门前铺装
  const mall = buildMall(q, mats);
  const mallT = MALL_POS.t;
  const mp = routePointAt(mallT, new THREE.Vector3());
  const mnx = MALL_POS.nx, mnz = MALL_POS.nz;
  const sideW = MALL_POS.sideW;
  const mallX = MALL_POS.x;
  const mallZ = MALL_POS.z;
  // 用“门前铺装处”的地形高度做基准，保证广场不高于马路
  const frontX = mp.x + mnx * (sideW + 3.5 + 6);
  const frontZ = mp.z + mnz * (sideW + 3.5 + 6);
  const roadY = deckHeightAt(mallT);
  const mallY = Math.min(terrainBase(mallX, mallZ), terrainHeight(frontX, frontZ), roadY - 0.15);
  mall.position.set(mallX, mallY, mallZ);
  // 正立面朝向道路
  mall.rotation.y = Math.atan2(-mnx, -mnz);
  mall.userData.center = new THREE.Vector3(mallX, mallY, mallZ);
  cityGroup.add(mall);
  cityGroup.userData.mall = mall;

  // 门前铺装：作为独立网格按地形高度摆放（细分成网格，跟随地面起伏，
  // 不会出现“一块平板悬在马路上/插进地里”的问题）
  {
    const pl = mall.userData.plaza;
    // 细分足够密才能贴合地形起伏（否则大三角形会悬空或插进地里）
    const segX = 20, segZ = 10;
    const geo = new THREE.PlaneGeometry(pl.w, pl.d, segX, segZ);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    // 注意：几何中心会被父级的 position 平移，所以这里先把顶点挪到
    // “相对 mall 原点”的局部坐标，再只写相对地形的高度差。
    const cosR = Math.cos(mall.rotation.y), sinR = Math.sin(mall.rotation.y);
    const originY = terrainHeight(mallX, mallZ) + 0.05;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i);
      const lz = pos.getZ(i) + pl.z;
      // 局部 -> 世界
      const wx = mallX + lx * cosR + lz * sinR;
      const wz = mallZ - lx * sinR + lz * cosR;
      const gy = terrainHeight(wx, wz);
      pos.setX(i, lx);
      pos.setZ(i, lz);
      pos.setY(i, gy + 0.05 - mall.position.y);
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
    const plaza = new THREE.Mesh(geo, mats.stone);
    plaza.position.set(mallX, mall.position.y, mallZ);
    plaza.rotation.y = mall.rotation.y;
    plaza.receiveShadow = q.shadow;
    plaza.name = 'mallPlaza';
    cityGroup.add(plaza);
    void originY;
  }

  for (const b of [facadesA, facadesB, facadesC, roofs, walks, lamps, bulbs, fences]) {
    const g = b.build(q, bucket);
    if (g) cityGroup.add(g);
  }
  return cityGroup;
}

function buildMall(q, mats) {
  const g = new THREE.Group();
  g.name = 'mall';
  // 小镇尺度的商场：约 5 层高（19m），相对 2.7m 的鹈鹕约 7 倍
  const W = 54, H = 19, D = 42;

  const body = new THREE.Mesh(new THREE.BoxGeometry(W, H, D), mats.mallBody);
  body.position.y = H / 2;
  body.castShadow = q.shadow;
  body.receiveShadow = q.shadow;
  g.add(body);

  // 竖向幕墙肋：只放在两个侧墙和背墙，正立面绝对不放。
  // 之前 18 根肋均匀排在正立面前方（z = D/2 + 0.4，凸出墙面 0.85m），
  // 正好竖在招牌（z ≈ D/2+0.31）和广告（z ≈ D/2+0.28）前面 ——
  // 这就是"广告和牛奶缤纷城标牌全被竖着的玩意挡住了"。
  // 正立面的竖向线条现在由蓝色玻璃幕墙贴图自带的明框提供。
  const ribGeo = new THREE.BoxGeometry(0.5, H * 0.94, 0.9);
  const sideRibCount = 11;
  const ribs = new THREE.InstancedMesh(ribGeo, mats.metal, sideRibCount * 2);
  let ri = 0;
  for (const sgn of [-1, 1]) {
    for (let i = 0; i < sideRibCount; i++) {
      // 侧墙：肋沿 X 方向凸出（厚度方向换成 X）
      tmpObj.position.set(sgn * (W / 2 + 0.4), H * 0.5, -D / 2 + 1.6 + i * (D - 3.2) / (sideRibCount - 1));
      tmpObj.rotation.set(0, 0, 0);
      tmpObj.scale.set(0.9 / 0.5, 1, 1);
      tmpObj.updateMatrix();
      ribs.setMatrixAt(ri++, tmpObj.matrix);
    }
  }
  ribs.instanceMatrix.needsUpdate = true;
  ribs.castShadow = q.shadow;
  g.add(ribs);

  const cap = new THREE.Mesh(new THREE.BoxGeometry(W + 2.6, 1.8, D + 2.6), mats.metal);
  cap.position.y = H + 0.8;
  cap.castShadow = q.shadow;
  g.add(cap);

  // 入口玻璃幕
  const entryW = 22, entryH = 11;
  const entry = new THREE.Mesh(new THREE.BoxGeometry(entryW, entryH, 0.7), mats.glassDark);
  entry.position.set(0, entryH / 2, D / 2 + 0.2);
  g.add(entry);

  // 门口雨棚（招牌就挂在它上方）
  const canopyY = entryH + 1.4;
  const canopy = new THREE.Mesh(new THREE.BoxGeometry(entryW + 4, 0.8, 4.6), mats.metal);
  canopy.position.set(0, canopyY, D / 2 + 2.2);
  canopy.castShadow = q.shadow;
  g.add(canopy);

  // 招牌：必须“凸出”墙面，不能嵌进楼体。
  // 墙面在 z = D/2，招牌板厚 boardT，中心放 D/2 + boardT/2 + 间隙，
  // 招牌面再往前一点，保证完全在墙外、不被楼体遮挡。
  const signH = 5.0;
  const signY = canopyY + 1.2 + signH / 2;
  const signW = entryW + 2;
  const boardT = 0.5;
  const boardZ = D / 2 + boardT / 2 + 0.06;
  const signBoard = new THREE.Mesh(new THREE.BoxGeometry(signW, signH + 0.6, boardT), mats.metal);
  signBoard.position.set(0, signY, boardZ);
  signBoard.castShadow = q.shadow;
  g.add(signBoard);
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(signW - 0.6, signH), mats.mallSign);
  sign.position.set(0, signY, boardZ + boardT / 2 + 0.03);
  g.add(sign);

  // 广告：贴在正立面、大门右侧的墙面上（与招牌同一朝向，位于墙面外侧）
  if (mats.adBoard) {
    const adW = 14;
    const adH = adW * (360 / 640);
    const ad = new THREE.Mesh(new THREE.PlaneGeometry(adW, adH), mats.adBoard);
    // 门宽 entryW=22，门右边缘在 x = 11；广告中心放在 x = 11 + 1.5 + adW/2
    ad.position.set(entryW / 2 + 1.5 + adW / 2, adH / 2 + 3.2, D / 2 + 0.28);
    g.add(ad);
    // 广告底板（略微凸出墙面，避免贴面 z-fighting）
    const adBack = new THREE.Mesh(new THREE.BoxGeometry(adW + 0.5, adH + 0.5, 0.24), mats.metal);
    adBack.position.set(ad.position.x, ad.position.y, D / 2 + 0.14);
    g.add(adBack);
  }

  // 门前铺装不再作为子节点（否则会跟着楼体沉进地形里），
  // 交给外面的 placePlaza() 按地形高度单独摆放。
  g.userData.plaza = { w: W * 0.62, d: 12, z: D / 2 + 6 };

  g.userData.center = new THREE.Vector3(0, H / 2, 0);
  g.userData.radius = 62;
  return g;
}

// ---------------------------------------------------------------- 公园长椅
function buildPark(q, mats) {
  const g = new THREE.Group();
  g.name = 'park';
  const rnd = mulberry32(3311);
  const bucket = q.bucketSize;

  const seatGeo = (() => {
    const parts = [];
    const seat = new THREE.BoxGeometry(1.8, 0.1, 0.52);
    const s1 = seat.clone(); s1.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.46, 0));
    const back = new THREE.BoxGeometry(1.8, 0.5, 0.08);
    const b1 = back.clone(); b1.applyMatrix4(new THREE.Matrix4().makeTranslation(0, 0.74, -0.22));
    const leg = new THREE.BoxGeometry(0.09, 0.46, 0.5);
    const l1 = leg.clone(); l1.applyMatrix4(new THREE.Matrix4().makeTranslation(-0.76, 0.23, 0));
    const l2 = leg.clone(); l2.applyMatrix4(new THREE.Matrix4().makeTranslation(0.76, 0.23, 0));
    parts.push(s1, b1, l1, l2);
    seat.dispose(); back.dispose(); leg.dispose();
    return mergeGeometries(parts, false);
  })();
  const benches = new InstanceBatcher(seatGeo, mats.bench, 200, { castShadow: true });

  const parkSamples = samples.filter((s) => s.zone === 'park');
  const stride = Math.max(5, Math.round(28 / Math.max(0.4, q.propDensity)));
  for (let i = 0; i < parkSamples.length; i += stride) {
    const s = parkSamples[i];
    const nx = -s.tanZ, nz = s.tanX;
    const halfW = widthAt(s.t) * 0.5;
    const side = rnd() > 0.5 ? 1 : -1;
    const d = halfW + 3.8 + rnd() * 3;
    const px = s.x + nx * d * side, pz = s.z + nz * d * side;
    const gY = terrainHeight(px, pz);
    if (gY < WATER_LEVEL + 0.8) continue;
    benches.add(px, gY, pz, Math.atan2(s.tanX, s.tanZ) + (side > 0 ? Math.PI / 2 : -Math.PI / 2));
  }

  const b = benches.build(q, bucket);
  if (b) g.add(b);
  return g;
}

// ---------------------------------------------------------------- 远景山脉
function buildMountains(q, mats) {
  const group = new THREE.Group();
  group.name = 'mountains';

  const layerDefs = [
    { radius: 980, height: 210, colorA: 0x62786d, colorB: 0x93a89d, seg: 110, seed: 1 },
    { radius: 1620, height: 380, colorA: 0x6f8794, colorB: 0xaec1c7, seg: 96, seed: 7 },
    { radius: 2450, height: 580, colorA: 0x93a9b6, colorB: 0xc9d7db, seg: 80, seed: 13 },
    // 第 4 层：极远雪山（只在「视野=远」时出现），让远景真正拉开层次
    { radius: 3400, height: 820, colorA: 0xa8bccb, colorB: 0xdde8ee, seg: 64, seed: 29 },
  ].slice(0, Math.max(1, q.farLayers || 3));

  for (let li = 0; li < layerDefs.length; li++) {
    const def = layerDefs[li];
    const seg = def.seg;
    const positions = [];
    const colors = [];
    const indices = [];
    const cA = new THREE.Color(def.colorA);
    const cB = new THREE.Color(def.colorB);

    const heights = [];
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * TAU;
      const n1 = fbm2(Math.cos(a) * 2.6 + def.seed * 5, Math.sin(a) * 2.6 + def.seed, 4);
      const n2 = fbm2(Math.cos(a) * 7.5 + def.seed, Math.sin(a) * 7.5, 3);
      heights.push(def.height * (0.26 + n1 * 0.9 + n2 * 0.26));
    }

    for (let i = 0; i <= seg; i++) {
      const idx = i % seg;
      const a = (i / seg) * TAU;
      const h = heights[idx];
      const cx = Math.cos(a), cz = Math.sin(a);
      const rRidge = def.radius * (0.90 + (fbm2(idx * 0.31, def.seed, 2) - 0.5) * 0.30);
      positions.push(cx * rRidge, h, cz * rRidge);
      const t = Math.min(1, h / (def.height * 1.2));
      const cr = cA.clone().lerp(cB, t);
      colors.push(cr.r, cr.g, cr.b);

      const rFoot = def.radius * (1.14 + (fbm2(idx * 0.21, def.seed + 5, 2) - 0.5) * 0.26);
      // 山脚压到 -420（远低于水面 -0.06），彻底杜绝「山体底部与水面之间
      // 露一条天空」的缝隙。颜色同时向雾色靠拢，让它自然消失在远处。
      const fogC = new THREE.Color(q.fogColor);
      const footC = cA.clone().multiplyScalar(0.8).lerp(fogC, 0.55);
      positions.push(cx * rFoot, -420, cz * rFoot);
      colors.push(footC.r, footC.g, footC.b);
    }
    for (let i = 0; i < seg; i++) {
      const a0 = i * 2, b0 = i * 2 + 1, a1 = (i + 1) * 2, b1 = (i + 1) * 2 + 1;
      indices.push(a0, b0, a1, b0, b1, a1);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, mats.mountain);
    mesh.frustumCulled = false;
    mesh.renderOrder = -6 + li;
    group.add(mesh);
  }

  group.userData.follow = (camPos) => {
    group.position.x = camPos.x;
    group.position.z = camPos.z;
  };
  return group;
}

// ---------------------------------------------------------------- 天空
/**
 * 实时天空：着色器按「天顶色 / 地平色 / 太阳方向 / 夜晚权重 / 云量 / 星亮度」
 * 现算出全景天空。
 *
 * 为什么不用 CanvasTexture：换天空状态要重画一张 1024x512 全景（上百毫秒），
 * 只能做成硬切。着色器版本每帧只改几个 uniform —— 时间流逝可以做到逐帧平滑，
 * 而且省掉那张贴图的内存与上传。
 *
 * 输出按「显示空间 sRGB」直接写 gl_FragColor，不做色调映射（与原来
 * toneMapped:false 的观感保持一致）。
 */
function buildSky() {
  const geo = new THREE.SphereGeometry(3400, 48, 24);
  const uniforms = {
    uZenith: { value: new THREE.Vector3(0.18, 0.42, 0.74) },
    uHorizon: { value: new THREE.Vector3(0.81, 0.87, 0.90) },
    uSunTint: { value: new THREE.Vector3(1.0, 0.95, 0.85) },
    uSunDir: { value: new THREE.Vector3(0.46, 0.40, -0.79).normalize() },
    uNight: { value: 0 },
    uCloud: { value: 0.5 },
    uStar: { value: 0 },
    uTime: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    fog: false,
    depthWrite: false,
    toneMapped: false,
    uniforms,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        // 球体在原点、只做平移，所以 position 方向就是视线方向
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      precision highp float;
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uSunTint;
      uniform vec3 uSunDir;
      uniform float uNight;
      uniform float uCloud;
      uniform float uStar;
      uniform float uTime;
      varying vec3 vDir;

      // ---- 便宜的 hash / 噪声（值噪声，够用且比纹理采样省）
      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }
      float fbm(vec2 p) {
        float s = 0.0, a = 0.5;
        for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; }
        return s;
      }

      void main() {
        vec3 d = normalize(vDir);
        float elev = d.y;                       // -1..1

        // ---- 天顶到地平线的渐变（用幂次让地平线附近色带更窄，更像真实天空）
        float t = pow(clamp(elev, 0.0, 1.0), 0.62);
        vec3 col = mix(uHorizon, uZenith, t);

        // 地平线雾带
        float hz = exp(-max(elev, 0.0) * 9.0);
        col += hz * uHorizon * 0.30;

        // ---- 太阳：本体 + 三层光晕
        float cosS = dot(d, uSunDir);
        if (cosS > 0.9994) {
          col = vec3(1.0, 0.98, 0.92);
        } else if (cosS > 0.0) {
          float glow = pow(cosS, 220.0) * 1.5
                     + pow(cosS, 18.0) * 0.30
                     + pow(cosS, 4.0) * 0.10;
          col += glow * uSunTint;
        }

        // ---- 太阳附近的暖色晕染（日出日落时地平线泛红）
        float low = 1.0 - clamp(abs(uSunDir.y) * 3.2, 0.0, 1.0);
        float nearSun = pow(max(cosS, 0.0), 3.0);
        col += uSunTint * nearSun * low * 0.22;

        // ---- 云层：两层不同尺度的 fbm，随时间缓慢漂移
        if (elev > 0.02) {
          vec2 cp = vec2(atan(d.z, d.x) * 2.4, elev * 5.2);
          float drift = uTime * 0.004;
          float n1 = fbm(cp * 1.7 + vec2(drift, 0.0));
          float n2 = fbm(cp * 4.1 + vec2(drift * 1.7, drift * 0.4) + 40.0);
          float cover = (n1 * 0.72 + n2 * 0.28 - 0.50) * 3.4;
          cover *= smoothstep(0.0, 0.16, elev);
          cover *= uCloud * 2.0;             // 云量整体缩放
          if (cover > 0.0) {
            float c2 = clamp(cover, 0.0, 1.0);
            float shade = 0.72 + 0.28 * clamp(cover * 1.6, 0.0, 1.0);
            // 夜晚云整体变暗，避免黑天还挂着白棉花
            shade *= mix(1.0, 0.34, uNight);
            vec3 cloudCol = vec3(1.0, 0.99, 0.97) * shade;
            col = mix(col, cloudCol, c2 * 0.92);
            // 被太阳照亮的云边
            if (cosS > 0.4) {
              float rim = pow(cosS, 8.0) * 0.5 * c2 * (1.0 - uNight);
              col += rim * uSunTint * vec3(1.0, 0.92, 0.75);
            }
          }
        }

        // ---- 星空：夜间才出现，按方向 hash 撒点
        if (uStar > 0.01 && elev > 0.0) {
          vec2 sp = vec2(atan(d.z, d.x), asin(clamp(d.y, -1.0, 1.0))) * 46.0;
          float s = hash21(floor(sp));
          float star = smoothstep(0.9975, 1.0, s);
          // 闪烁
          float tw = 0.7 + 0.3 * sin(uTime * 2.3 + s * 63.0);
          col += vec3(star * tw * uStar * smoothstep(0.0, 0.25, elev)) * 0.9;
        }

        // ---- 地平线以下：压暗成地面色，避免露出纯色
        if (elev < 0.0) {
          float k = clamp(-elev * 6.0, 0.0, 1.0);
          col = mix(col, uHorizon * 0.42, k);
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const sky = new THREE.Mesh(geo, mat);
  sky.name = 'sky';
  sky.frustumCulled = false;
  sky.renderOrder = -30;
  sky.userData.uniforms = uniforms;
  return sky;
}

// ---------------------------------------------------------------- 组装
export class World {
  /**
   * @param {THREE.Scene} scene
   * @param {THREE.WebGLRenderer|null} renderer
   * @param {object} quality composeQuality() 产出的完整画质对象
   * @param {{defer?:boolean}} [opts] defer=true 时不在构造函数里构建，
   *   由调用方稍后调 buildAsync() 分片构建（主线程不阻塞）。
   */
  constructor(scene, renderer, quality, opts = {}) {
    this.scene = scene;
    this.renderer = renderer;
    this.q = quality;
    this.qualityKey = quality.key;
    this.uniforms = { uTime: { value: 0 } };
    // 贴图集合由外部准备好后传入（异步分片生成，见 buildTextureSetAsync）
    this.tex = quality.__tex || getTextureSet(quality);
    this.mats = makeMaterials(this.q, this.tex, this.uniforms);

    this.root = new THREE.Group();
    this.root.name = 'world';
    scene.add(this.root);

    this.roadChunks = [];
    this._cullTimer = 0;
    this.shadowOn = !!quality.shadow;
    if (opts.defer) {
      this._built = false;
    } else {
      this._build();
      this._finish();
      this._built = true;
    }
  }

  /** 分片构建完成后调用（defer 模式） */
  finish() {
    this._finish();
    this._built = true;
  }

  _finish() {
    if (this.q.envMap) this.scene.environment = this.tex.sky;
    else this.scene.environment = null;
    this.scene.fog = new THREE.Fog(this.q.fogColor, this.q.fogNear, this.q.fogFar);
  }

  _build() {
    // 同步构建（供内部/测试使用）。主线程用的是 buildAsync()。
    for (const step of this._buildSteps()) step.fn();
  }

  /**
   * 构建步骤列表。每个 step 是一个独立的、耗时可观的阶段。
   * 拆成步骤的目的：浏览器主线程连续占用 > 0.5s 会被判定「页面无响应」，
   * 而整场景构建在标准配置下要 2s+，必须分片 + 让出。
   */
  _buildSteps() {
    const q = this.q;
    const mats = this.mats;
    const steps = [];
    const add = (label, fn) => steps.push({ label, fn });

    add('sky', () => {
      this.skyObj = buildSky();
      this.sky = this.skyObj;
      this.scene.add(this.skyObj);
      this._lampLights = [];
    });
    add('terrain', () => {
      this.terrain = buildTerrain(q, mats);
      this.root.add(this.terrain);
    });
    add('road', () => {
      this.roadChunks = buildRoadChunks(q, mats);
      for (const r of this.roadChunks) this.root.add(r);
    });
    add('markings', () => {
      this.markings = buildRoadMarkings(q, mats, this.root);
    });
    add('bridge', () => {
      this.bridgeGroup = new THREE.Group();
      this.bridgeGroup.name = 'bridge';
      buildBridge(q, mats, this.bridgeGroup);
      this.root.add(this.bridgeGroup);
    });
    add('water', () => {
      buildWater(q, mats, this.root, this.uniforms);
    });
    add('city', () => {
      this.city = buildCity(q, mats);
      this.root.add(this.city);
    });
    add('park', () => {
      this.park = buildPark(q, mats);
      this.root.add(this.park);
    });
    add('props', () => {
      this.props = buildVegetation(q, mats);
      this.root.add(this.props);
    });
    add('mountains', () => {
      this.mountains = buildMountains(q, mats);
      this.root.add(this.mountains);
    });
    add('finalize', () => {
      this._markStatic();
      this._buildLampLights();
    });
    return steps;
  }

  /**
   * 分片构建：每步之间让出主线程，保证页面不「假死」。
   * @param {(done:number,total:number,label:string)=>void} onProgress
   */
  async buildAsync(onProgress) {
    const steps = this._buildSteps();
    const total = steps.length;
    for (let i = 0; i < total; i++) {
      const s = steps[i];
      s.fn();
      if (onProgress) onProgress(i + 1, total, s.label);
      // 每步之后让出一次：把控制权交回浏览器，处理输入与渲染
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  /** 把本世界所有 BufferGeometry 标记为静态用途 */
  _markStatic() {
    const seen = new Set();
    const mark = (geo) => {
      if (!geo || seen.has(geo)) return;
      seen.add(geo);
      for (const name of Object.keys(geo.attributes)) {
        const attr = geo.attributes[name];
        if (attr && attr.isBufferAttribute) attr.setUsage(THREE.StaticDrawUsage);
      }
      if (geo.index) geo.index.setUsage(THREE.StaticDrawUsage);
    };
    this.root.traverse((o) => {
      if (o.geometry) mark(o.geometry);
      if (o.isInstancedMesh && o.instanceMatrix) o.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    });
    if (this.skyObj) mark(this.skyObj.geometry);
  }

  /**
   * 夜间路灯的点光源池。
   *
   * 为什么数量必须很小：PointLight 的盏数会写进 shader 的 NUM_POINT_LIGHTS，
   * 所有用到光照的材质，每个像素都要跑一遍「盏数」次光照循环。
   * 旧配置「精细度高」挂了 10 盏 —— 夜景满配时等于片元成本 × 10，GPU 直接烧。
   *
   * 现在**硬上限 3 盏**（不论精细度），因为：
   *   - 3 盏已经足以让眼前这段路"一路照亮"的观感成立
   *   - 超过 3 盏后画面提升极小，代价却是线性的
   * 另外这 3 盏只在夜间可见，白天 `visible=false` 时 three 会跳过该光源的
   * uniform 上传，但 shader 循环次数不变 —— 所以真正的节省来自「少建灯」。
   */
  _buildLampLights() {
    const heads = this.mats._lampHeads || [];
    this._lampHeads = heads;
    // 硬上限 3：这是夜景 GPU 成本的第一约束，不随精细度放宽
    const count = Math.min(3, this.q.lampLights ?? 3);
    for (let i = 0; i < count; i++) {
      const light = new THREE.PointLight(0xffcf8a, 0, 46, 1.9);
      light.castShadow = false;   // 点光阴影极贵，全局只用方向光投影
      light.visible = false;
      this.scene.add(light);
      this._lampLights.push(light);
    }
    // 夜间灯头自发光强度上限（精细度轴控制）
    this._lampHeadMaxEmissive = this.q.lampEmissive ?? 2.6;
  }

  /**
   * 按当前时刻 + 相机位置更新路灯点光源。
   * @param {number} night 0~1 夜晚权重
   * @param {THREE.Vector3} camPos 相机位置
   */
  updateLampLights(night, camPos) {
    const heads = this._lampHeads;
    const lights = this._lampLights;
    if (!heads || !heads.length || !lights.length) return;

    // 灯头自发光：白天几乎不亮，夜里点亮
    const em = this._lampHeadMaxEmissive * night;
    const glowMat = this.mats.lampGlow;
    if (glowMat) {
      glowMat.emissiveIntensity = 0.25 + em;
    }

    if (night < 0.05) {
      for (const l of lights) l.visible = false;
      return;
    }

    // 选出离相机最近的 N 个灯头（部分选择排序，N 很小）
    const N = lights.length;
    const bestD = new Array(N).fill(Infinity);
    const bestI = new Array(N).fill(-1);
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i];
      const dx = h.x - camPos.x, dz = h.z - camPos.z;
      const d2 = dx * dx + dz * dz;
      // 比当前最远还远就跳过
      if (d2 >= bestD[N - 1]) continue;
      let j = N - 1;
      while (j > 0 && bestD[j - 1] > d2) {
        bestD[j] = bestD[j - 1];
        bestI[j] = bestI[j - 1];
        j--;
      }
      bestD[j] = d2;
      bestI[j] = i;
    }

    const intensity = 26 * night;
    for (let k = 0; k < N; k++) {
      const light = lights[k];
      const idx = bestI[k];
      if (idx < 0) { light.visible = false; continue; }
      const h = heads[idx];
      light.position.set(h.x, h.y - 0.15, h.z);
      // 距离衰减：太远的灯不必开满，防止远处一组亮斑
      const falloff = 1 - Math.min(1, bestD[k] / (90 * 90));
      light.intensity = intensity * Math.max(0.15, falloff);
      light.visible = true;
    }
  }

  /**
   * 把一帧的天空/光照参数应用到场景。
   * 每帧只改 uniform 与几个颜色对象 —— 没有贴图重生成，开销可忽略。
   * @param {object} p skyParamsAt() 的返回值（复用对象，这里只读）
   */
  applySky(p) {
    const u = this.skyObj ? this.skyObj.userData.uniforms : null;
    if (u) {
      u.uZenith.value.copy(p.zenith);
      u.uHorizon.value.copy(p.horizon);
      u.uSunTint.value.copy(p.sunTint);
      u.uSunDir.value.copy(p.sunDir);
      u.uNight.value = p.night;
      u.uCloud.value = p.cloud;
      u.uStar.value = p.star;
      u.uTime.value = this.uniforms.uTime.value;
    }

    // 雾：颜色跟着天空地平色走，否则黄昏时远处会泛一层白天蓝
    if (this.scene.fog) {
      this.scene.fog.color.copy(p.fogColor);
    }
    if (this.scene.background && this.scene.background.isColor) {
      this.scene.background.copy(p.fogColor);
    }

    /* ---- 夜间环境贴图压暗（「马路白天看着发白光」的元凶之一）----
       环境贴图 tex.sky 是一张固定的**白天**全景图，全天不变。
       白天它提供合理的环境反射；但到了夜里，天空已经全黑，
       这张白天的贴图还在给所有金属度 > 0 的表面提供亮反射 ——
       沥青（metalness 0.02 但仍有 envMap）和路面标线（纯白）
       于是看起来像自己在发光。

       r160 还没有 scene.environmentIntensity，所以逐材质缩放
       envMapIntensity。夜里压到 8% 基本等于关掉，白天保持原值。 */
    const envK = 0.08 + 0.92 * p.dayFactor;
    if (this._envBase === undefined) {
      // 首次调用时记录各材质的基准 envMapIntensity（makeMaterials 里定的值）
      this._envBase = new Map();
      for (const key of Object.keys(this.mats)) {
        const m = this.mats[key];
        if (m && m.isMeshStandardMaterial && m.envMap) {
          this._envBase.set(m, m.envMapIntensity);
        }
      }
    }
    for (const [m, base] of this._envBase) {
      m.envMapIntensity = base * envK;
    }

    // 水面反射强度：夜里压低，避免黑天还在反太阳光
    const refl = 0.18 + 0.82 * p.dayFactor;
    const water = this.mats.water;
    if (water) water.envMapIntensity = 1.4 * refl;

    /* 远山受光：让山体颜色跟着「太阳/天空」走，而不是一块死贴图。
       做法是对山体材质叠一层 emissive —— 白天偏中性（几乎无影响），
       日出日落时染上太阳色，夜里压暗并带一点月光蓝。
       这样「后方静态远山」也会被照射到，与天空/水面同一套色调。 */
    const mtn = this.mats.mountain;
    if (mtn) {
      const tint = p.sunTint;
      // 暖度：日出日落时 sunTint 偏橙红，正午偏白
      mtn.emissive.setRGB(
        tint.x * 0.16 + p.hemiSky.r * 0.10,
        tint.y * 0.14 + p.hemiSky.g * 0.10,
        tint.z * 0.12 + p.hemiSky.b * 0.10
      );
      // 夜间只留很弱的冷色环境光，避免整片山死黑
      mtn.emissiveIntensity = 0.55 + 0.45 * p.dayFactor;
      mtn.envMapIntensity = 0.30 + 0.55 * p.dayFactor;
    }
  }

  update(dt, camera) {
    this.uniforms.uTime.value += dt;
    if (this.sky) this.sky.position.copy(camera.position);
    if (this.mountains) this.mountains.userData.follow(camera.position);

    const t = this.uniforms.uTime.value;
    // 水面法线滚动（湖+海共用一份材质，只有一层法线）
    const wn = this.mats.water.normalMap;
    if (wn) wn.offset.set(t * 0.045, t * 0.028);

    this.noteCameraMotion(camera.position);

    // 剔除节流：相机几乎不动时降低采样频率（0.4s），移动时 0.15s。
    // 这样静止观察时 CPU 几乎不花在剔除上。
    const cullInterval = this._camStill ? 0.4 : 0.15;
    this._cullTimer += dt;
    if (this._cullTimer < cullInterval) return;
    this._cullTimer = 0;

    const camPos = camera.position;
    const farD = this.q.lodFar;
    const chunkCull = this.q.chunkCull;

    for (const chunk of this.roadChunks) {
      const c = chunk.userData.center;
      const dx = c.x - camPos.x, dz = c.z - camPos.z;
      chunk.visible = dx * dx + dz * dz < chunkCull * chunkCull;
    }

    this._cullGroup(this.props, camPos, farD);
    this._cullGroup(this.city, camPos, farD * 1.35);
    this._cullGroup(this.park, camPos, farD * 1.1);
    this._cullGroup(this.bridgeGroup, camPos, farD * 1.2);
  }

  /** 根据相机位移量判断是否「几乎静止」，用于动态剔除间隔 */
  noteCameraMotion(camPos) {
    if (!this._lastCamPos) {
      this._lastCamPos = camPos.clone();
      this._camStill = false;
      return;
    }
    const d = this._lastCamPos.distanceToSquared(camPos);
    this._camStill = d < 0.0001;   // 约 0.01m
    if (!this._camStill) this._lastCamPos.copy(camPos);
  }

  /**
   * 逐实例剔除：实例已按「离原点距离」升序排好，所以从前往后扫，
   * 一旦遇到超出可视距离的实例就可以停止（后面的只会更远）。
   * 设置 mesh.count = 可视数量，GPU 只绘制这么多实例。
   */
  _cullGroup(group, camPos, maxDist) {
    if (!group) return;
    const max2 = maxDist * maxDist;
    for (const child of group.children) {
      const buckets = child.userData && child.userData.buckets;
      if (!buckets) continue;
      for (const b of buckets) {
        const mesh = b.mesh;
        const px = b.px, pz = b.pz, total = b.total;
        if (!px || !total) { mesh.visible = true; continue; }

        // 从近到远扫，找到第一个超出距离的实例
        let visCount = 0;
        for (let i = 0; i < total; i++) {
          const dx = px[i] - camPos.x;
          const dz = pz[i] - camPos.z;
          if (dx * dx + dz * dz > max2) break;   // 后面更远，整体停止
          visCount++;
        }

        // 只有数量变化时才写 count（避免每帧无谓的写操作）
        if (visCount !== b._lastCount) {
          mesh.count = visCount;
          b._lastCount = visCount;
        }
        mesh.visible = visCount > 0;

        // 阴影：只让近处实例投影。shadowRange 内的实例数通常远小于总数，
        // 把投射阴影的实例裁到前 N 个能显著降低 shadow map 的绘制量。
        if (mesh.castShadow && b.shadowRange !== Infinity) {
          const sr2 = b.shadowRange * b.shadowRange;
          let shadowCount = 0;
          for (let i = 0; i < visCount; i++) {
            const dx = px[i] - camPos.x;
            const dz = pz[i] - camPos.z;
            if (dx * dx + dz * dz > sr2) break;
            shadowCount++;
          }
          // InstancedMesh 的 castShadow 是整网格开关，无法只投影前 N 个。
          mesh.castShadow = shadowCount > visCount * 0.2;
        }
      }
    }
  }

  setDecorationScale(scale) {
    if (!this.props) return;
    this.props.traverse((o) => {
      if (!o.isInstancedMesh) return;
      if (o.userData.baseCount === undefined) o.userData.baseCount = o.count;
      o.count = Math.max(1, Math.floor(o.userData.baseCount * scale));
    });
  }

  dispose() {
    this.scene.remove(this.root);
    if (this.sky) {
      this.scene.remove(this.sky);
      this.sky.geometry.dispose();
      this.sky.material.dispose();
    }
    this.scene.environment = null;
    this.scene.fog = null;

    const geos = new Set();
    const mats = new Set();
    this.root.traverse((o) => {
      if (o.geometry) geos.add(o.geometry);
      const m = o.material;
      if (m) (Array.isArray(m) ? m : [m]).forEach((mm) => mats.add(mm));
    });
    for (const g of geos) g.dispose();
    // 材质里引用的贴图是 clone 过的实例，材质销毁时一并释放；
    // 但 tex 本体来自按档位缓存的共享集合，不能在这里 dispose（否则切回该档会拿到已废弃的贴图）。
    for (const m of mats) {
      for (const key of ['map', 'normalMap', 'roughnessMap', 'alphaMap', 'emissiveMap']) {
        const t = m[key];
        if (t && t !== this.tex.sky) t.dispose();
      }
      m.dispose();
    }
    void disposeTextureSet;
  }
}
