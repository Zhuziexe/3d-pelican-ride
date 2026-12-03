// 写实风景场景：地形 / 柏油路面 / 连续木桥 / 真实水面 / 城市建筑 / 公园 / 海边 / 远景山脉 / 天空
// 重复物体一律 InstancedMesh；按空间分桶做距离剔除；所有预算来自 config。
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { QUALITY, WATER_LEVEL, ZONE_WIDTH, SUN_DIR } from './config.js';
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
    // 标线：偏暖白，且略微自发光，避免在阴影/逆光下糊进沥青里看不见
    // 白色标线：纯白 + 轻微自发光，深色沥青上对比强烈
    line: new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.55,
      metalness: 0.0,
      emissive: 0xffffff,
      emissiveIntensity: 0.18,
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
    mountain: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, vertexColors: true, fog: false }),
    water: new THREE.MeshStandardMaterial({
      color: 0x16323d,
      roughness: 0.045,
      metalness: 0.9,
      normalMap: tex.waterN,
      normalScale: new THREE.Vector2(0.55, 0.55),
      envMap: tex.sky,
      envMapIntensity: 1.35,
    }),
    sea: new THREE.MeshStandardMaterial({
      color: 0x123039,
      roughness: 0.03,
      metalness: 0.95,
      normalMap: tex.waterN2,
      normalScale: new THREE.Vector2(0.65, 0.65),
      envMap: tex.sky,
      envMapIntensity: 1.5,
    }),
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
        void main() {
          float w1 = sin(vWorld.x * 1.7 + vWorld.z * 1.1 + uTime * 1.5);
          float w2 = sin(vWorld.x * -2.6 + vWorld.z * 2.1 + uTime * 2.2);
          float w3 = sin(vWorld.x * 5.1 + vWorld.z * -4.2 + uTime * 3.1);
          float wave = w1 * 0.45 + w2 * 0.32 + w3 * 0.23;
          vec3 n = normalize(vNormal + vec3(w2 * 0.08, 0.0, w1 * 0.08));
          vec3 viewDir = normalize(cameraPosition - vWorld);
          float fres = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 3.0);
          vec3 col = mix(uDeep, uShallow, clamp(wave * 0.5 + 0.5, 0.0, 1.0));
          col = mix(col, uFoam * 0.9, smoothstep(0.70, 0.98, wave) * 0.5);
          vec3 h = normalize(uSunDir + viewDir);
          float spec = pow(max(dot(n, h), 0.0), 200.0) * 3.0;
          col += vec3(1.0, 0.95, 0.85) * spec;
          col = mix(col, vec3(0.60, 0.72, 0.83), fres * 0.5);
          gl_FragColor = vec4(col, 0.90);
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

  const lakeGeo = new THREE.CircleGeometry(LAKE.r + 26, q.waterDetail >= 2 ? 128 : q.waterDetail >= 1 ? 72 : 32, 1);
  lakeGeo.rotateX(-Math.PI / 2);
  worldUV(lakeGeo, 9);
  const lake = new THREE.Mesh(lakeGeo, mats.water);
  lake.position.set(LAKE.cx, WATER_LEVEL, LAKE.cz);
  lake.name = 'lake';
  group.add(lake);

  const shoreGeo = new THREE.RingGeometry(LAKE.r + 24, LAKE.r + 48, q.waterDetail >= 2 ? 80 : 40, 1);
  shoreGeo.rotateX(-Math.PI / 2);
  const shore = new THREE.Mesh(shoreGeo, mats.sand);
  shore.position.set(LAKE.cx, WATER_LEVEL + 0.03, LAKE.cz);
  group.add(shore);

  // 海面：平面 + 世界尺度 UV 平铺（法线贴图滚动即可，不做顶点动画）
  const seaGeo = new THREE.PlaneGeometry(5200, 2600, 1, 1);
  seaGeo.rotateX(-Math.PI / 2);
  worldUV(seaGeo, 12);
  const sea = new THREE.Mesh(seaGeo, mats.sea);
  sea.position.set(0, WATER_LEVEL - 0.06, 1060);
  sea.name = 'sea';
  sea.frustumCulled = false;
  group.add(sea);

  if (q.waterDetail >= 1) {
    const waveGeo = new THREE.PlaneGeometry(1600, 320, 120, 28);
    waveGeo.rotateX(-Math.PI / 2);
    worldUV(waveGeo, 7);
    const wave = new THREE.Mesh(waveGeo, mats.wave);
    wave.position.set(0, WATER_LEVEL + 0.14, 360);
    wave.frustumCulled = false;
    wave.renderOrder = 2;
    group.add(wave);
  }
  void uniforms;
}

// ---------------------------------------------------------------- 实例分批器
class InstanceBatcher {
  constructor(geo, mat, capacity, opts = {}) {
    this.geo = geo;
    this.mat = mat;
    this.capacity = capacity;
    this.items = [];
    this.castShadow = !!opts.castShadow;
    this.receiveShadow = !!opts.receiveShadow;
  }
  add(x, y, z, ry, sx = 1, sy = 1, sz = 1, tint) {
    if (this.items.length >= this.capacity) return;
    this.items.push({ x, y, z, ry, sx, sy, sz, tint });
  }
  build(q, bucketSize) {
    if (!this.items.length) return null;
    const group = new THREE.Group();
    group.userData.buckets = [];
    const buckets = new Map();
    if (!bucketSize || bucketSize <= 0) buckets.set('all', this.items);
    else {
      for (const it of this.items) {
        const key = Math.floor(it.x / bucketSize) + ',' + Math.floor(it.z / bucketSize);
        let arr = buckets.get(key);
        if (!arr) { arr = []; buckets.set(key, arr); }
        arr.push(it);
      }
    }
    for (const list of buckets.values()) {
      const mesh = new THREE.InstancedMesh(this.geo, this.mat, list.length);
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        tmpObj.position.set(it.x, it.y, it.z);
        tmpObj.rotation.set(0, it.ry, 0);
        tmpObj.scale.set(it.sx, it.sy, it.sz);
        tmpObj.updateMatrix();
        mesh.setMatrixAt(i, tmpObj.matrix);
        if (it.tint) mesh.setColorAt(i, it.tint);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = this.castShadow && q.shadow;
      mesh.receiveShadow = this.receiveShadow && q.shadow;
      mesh.computeBoundingSphere();
      const bs = mesh.boundingSphere;
      group.add(mesh);
      group.userData.buckets.push({
        mesh,
        center: bs ? bs.center.clone() : new THREE.Vector3(),
        radius: bs ? bs.radius : 10,
      });
    }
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

  const trunkGeo = new THREE.CylinderGeometry(0.13, 0.24, 1, 8, 1);
  // 树冠：实心低模球簇（不是纸片），3 层错位堆叠做出蓬松轮廓
  const crownGeo = (() => {
    const parts = [];
    const add = (r, x, y, z, detail) => {
      const g = new THREE.IcosahedronGeometry(r, detail);
      g.applyMatrix4(new THREE.Matrix4().makeTranslation(x, y, z));
      parts.push(g);
    };
    // 主球 + 3 个偏置球，detail=1 约 80 面/球，总约 320 面，视觉上是实心团块
    add(0.52, 0, 0.02, 0, 1);
    add(0.38, 0.30, 0.20, 0.10, 1);
    add(0.35, -0.26, 0.16, -0.16, 1);
    add(0.30, 0.04, 0.40, 0.24, 1);
    const merged = mergeGeometries(parts, false);
    parts.forEach((p) => p.dispose());
    merged.computeVertexNormals();
    return merged;
  })();
  const bushGeo = new THREE.IcosahedronGeometry(0.7, 1);
  const rockGeo = new THREE.DodecahedronGeometry(0.6, 0);
  const grassGeo = new THREE.PlaneGeometry(1, 1);

  const trunks = new InstanceBatcher(trunkGeo, mats.trunk, 2600, { castShadow: true });
  const crowns = new InstanceBatcher(crownGeo, mats.foliage, 5200, { castShadow: true });
  const bushes = new InstanceBatcher(bushGeo, mats.foliage, 1400, { receiveShadow: true });
  const rocks = new InstanceBatcher(rockGeo, mats.rock, 900, { castShadow: true });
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
        if (gY > WATER_LEVEL + 0.5 && canPlace(px, pz, sc * 0.8)) {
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
  const scatter = Math.round(700 * treeD);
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

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const roofs = new InstanceBatcher(new THREE.BoxGeometry(1, 1, 1), mats.roof, 420, { castShadow: true });
  const facadesA = new InstanceBatcher(boxGeo, mats.facade, 420, { castShadow: true, receiveShadow: true });
  const facadesB = new InstanceBatcher(boxGeo, mats.facadeGlass, 240, { castShadow: true, receiveShadow: true });
  const facadesC = new InstanceBatcher(boxGeo, mats.facadeBrick, 340, { castShadow: true, receiveShadow: true });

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
  for (let i = 0; i < citySamples.length; i += stride) {
    const s = citySamples[i];
    const nx = -s.tanZ, nz = s.tanX;
    const ry = Math.atan2(s.tanX, s.tanZ);
    for (const side of [-1, 1]) {
      // 每条采样点、每侧放 2 排（沿街 + 第二排），房子更密更像小镇街区
      for (let row = 0; row < 2; row++) {
      if (rnd() > (row === 0 ? 0.94 : 0.78) * q.propDensity + 0.06) continue;
      const d = (row === 0 ? 16 : 40) + rnd() * (row === 0 ? 12 : 20);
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
  const lamps = new InstanceBatcher(lampGeo, mats.metal, 340, { castShadow: true });
  const bulbs = new InstanceBatcher(bulbGeo, mats.lampGlow, 340);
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
      bulbs.add(px + armDirX * 0.72, y + 7.06, pz + armDirZ * 0.72, lry);
    }
  }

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
  ].slice(0, q.farLayers);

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
      positions.push(cx * rFoot, -180, cz * rFoot);
      colors.push(cA.r * 0.8, cA.g * 0.8, cA.b * 0.82);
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
function buildSky(tex) {
  const geo = new THREE.SphereGeometry(3400, 56, 28);
  const mat = new THREE.MeshBasicMaterial({
    map: tex.sky, side: THREE.BackSide, fog: false, depthWrite: false, toneMapped: false,
  });
  const sky = new THREE.Mesh(geo, mat);
  sky.name = 'sky';
  sky.frustumCulled = false;
  sky.renderOrder = -30;
  return sky;
}

// ---------------------------------------------------------------- 组装
export class World {
  constructor(scene, renderer, qualityKey) {
    this.scene = scene;
    this.renderer = renderer;
    this.qualityKey = qualityKey;
    this.q = { ...QUALITY[qualityKey] };
    this.uniforms = { uTime: { value: 0 } };
    this.tex = getTextureSet(this.q);
    this.mats = makeMaterials(this.q, this.tex, this.uniforms);

    this.root = new THREE.Group();
    this.root.name = 'world';
    scene.add(this.root);

    this.roadChunks = [];
    this._cullTimer = 0;
    this._build();

    if (this.q.envMap) scene.environment = this.tex.sky;
    scene.fog = new THREE.Fog(this.q.fogColor, this.q.fogNear, this.q.fogFar);
  }

  _build() {
    const q = this.q;
    const mats = this.mats;

    this.sky = buildSky(this.tex);
    this.scene.add(this.sky);

    this.terrain = buildTerrain(q, mats);
    this.root.add(this.terrain);

    this.roadChunks = buildRoadChunks(q, mats);
    for (const r of this.roadChunks) this.root.add(r);

    this.markings = buildRoadMarkings(q, mats, this.root);

    this.bridgeGroup = new THREE.Group();
    this.bridgeGroup.name = 'bridge';
    buildBridge(q, mats, this.bridgeGroup);
    this.root.add(this.bridgeGroup);

    buildWater(q, mats, this.root, this.uniforms);

    this.city = buildCity(q, mats);
    this.root.add(this.city);

    this.park = buildPark(q, mats);
    this.root.add(this.park);

    this.props = buildVegetation(q, mats);
    this.root.add(this.props);

    this.mountains = buildMountains(q, mats);
    this.root.add(this.mountains);
  }

  update(dt, camera) {
    this.uniforms.uTime.value += dt;
    if (this.sky) this.sky.position.copy(camera.position);
    if (this.mountains) this.mountains.userData.follow(camera.position);

    const t = this.uniforms.uTime.value;
    // 两层法线以不同方向/速度滚动 —— 交叉流动让水面看起来在“流”，
    // 而不是像贴图在平移。速度按平铺周期调过，肉眼可见但不夸张。
    const wn = this.mats.water.normalMap;
    if (wn) wn.offset.set(t * 0.045, t * 0.028);
    const wn2 = this.mats.sea.normalMap;
    if (wn2) wn2.offset.set(-t * 0.055, t * 0.036);

    this._cullTimer += dt;
    if (this._cullTimer < 0.15) return;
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

  _cullGroup(group, camPos, maxDist) {
    if (!group) return;
    for (const child of group.children) {
      const buckets = child.userData && child.userData.buckets;
      if (buckets) {
        for (const b of buckets) {
          const dx = b.center.x - camPos.x, dz = b.center.z - camPos.z;
          const rr = maxDist + b.radius;
          b.mesh.visible = dx * dx + dz * dz < rr * rr;
        }
        continue;
      }
      if (child.isInstancedMesh) {
        if (!child.boundingSphere) child.computeBoundingSphere();
        const bs = child.boundingSphere;
        if (!bs) continue;
        const dx = bs.center.x - camPos.x, dz = bs.center.z - camPos.z;
        const rr = maxDist + bs.radius;
        child.visible = dx * dx + dz * dz < rr * rr;
        continue;
      }
      if (child.isMesh) {
        if (!child.userData._cullCenter) {
          if (!child.geometry.boundingSphere) child.geometry.computeBoundingSphere();
          const bs = child.geometry.boundingSphere;
          if (!bs) continue;
          child.userData._cullCenter = bs.center.clone().applyMatrix4(child.matrixWorld);
          child.userData._cullRadius = bs.radius;
        }
        const c = child.userData._cullCenter;
        const dx = c.x - camPos.x, dz = c.z - camPos.z;
        const rr = maxDist + child.userData._cullRadius;
        child.visible = dx * dx + dz * dz < rr * rr;
        continue;
      }
      if (child.children && child.children.length) {
        if (!child.userData.center) {
          child.userData.center = child.getWorldPosition(new THREE.Vector3());
          child.userData.radius = child.userData.radius || 40;
        }
        const dx = child.userData.center.x - camPos.x;
        const dz = child.userData.center.z - camPos.z;
        const rr = maxDist + child.userData.radius;
        child.visible = dx * dx + dz * dz < rr * rr;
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
