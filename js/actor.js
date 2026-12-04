// 写实风格鹈鹕 + 自行车（程序化几何体，平滑着色 + 按材质合并）
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TAU, clamp } from './util.js';

const matCache = new Map();
function mat(color, opts = {}) {
  const key = color + '|' + JSON.stringify(opts);
  if (!matCache.has(key)) {
    matCache.set(key, new THREE.MeshStandardMaterial({ color, roughness: 0.72, metalness: 0.05, ...opts }));
  }
  return matCache.get(key);
}

/** 把 [geo,matrix] 列表按材质合并成少量 Mesh */
function mergePieces(pieces) {
  const byMat = new Map();
  for (const p of pieces) {
    const g = p.geo.clone();
    if (p.matrix) g.applyMatrix4(p.matrix);
    if (!byMat.has(p.material)) byMat.set(p.material, []);
    byMat.get(p.material).push(g);
  }
  const group = new THREE.Group();
  for (const [material, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (!merged) continue;
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, material);
    group.add(mesh);
    if (geos.length > 1) geos.forEach((g) => g.dispose());
  }
  return group;
}

/**
 * 把「一整组静态件」跨材质合并：每种材质只产出一个 Mesh。
 * 用于把骑手上所有不动的部件（车架/把套/车座/鹈鹕身体/头/喙…）
 * 收成每材质 1 个 Mesh —— 这是降低骑手 DC 的主要手段。
 */
function mergeStaticPieces(pieces) {
  const byMat = new Map();
  for (const p of pieces) {
    const g = p.geo.clone();
    if (p.matrix) g.applyMatrix4(p.matrix);
    if (!byMat.has(p.material)) byMat.set(p.material, []);
    byMat.get(p.material).push(g);
  }
  const group = new THREE.Group();
  for (const [material, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (!merged) { geos.forEach((g) => g.dispose()); continue; }
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, material);
    mesh.frustumCulled = true;
    group.add(mesh);
    geos.forEach((g) => { if (g !== merged) g.dispose(); });
  }
  return group;
}

const M4 = (x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => {
  const m = new THREE.Matrix4();
  m.compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(sx, sy, sz)
  );
  return m;
};

export class Rider {
  constructor(quality = {}) {
    this.group = new THREE.Group();
    this.group.name = 'rider';
    this.wheels = [];
    this.pedals = [];
    this.legs = [];
    this.wings = [];
    this._phase = 0;
    this.quality = quality;

    // 模型精细度跟随「精细度」轴（key 现在是 low / mid / high）。
    // 高精细度用更多分段，让鹈鹕与车轮的轮廓更圆润。
    const high = quality.key === 'high';
    const seg = high ? 20 : 12;      // 圆柱/球体分段
    const sphereSeg = high ? 24 : 14;

    const frameMat = mat(0x1f6fb2, { roughness: 0.32, metalness: 0.62 });
    const tireMat = mat(0x1b1d20, { roughness: 0.92, metalness: 0.0 });
    const rimMat = mat(0xb9c4cf, { roughness: 0.28, metalness: 0.82 });
    const seatMat = mat(0x2b2521, { roughness: 0.78 });
    const crankMat = mat(0x8f9aa5, { roughness: 0.3, metalness: 0.78 });

    // ---------------- 车轮（轮胎 + 轮辋 + 辐条 + 气嘴 + 反光片）
    const tireGeo = new THREE.TorusGeometry(0.46, 0.058, high ? 12 : 8, high ? 32 : 20);
    const rimGeo = new THREE.TorusGeometry(0.335, 0.024, 6, high ? 28 : 18);
    const spokeGeo = new THREE.BoxGeometry(0.66, 0.014, 0.014);
    // 气嘴（贴轮辋内圈）与反光片（橙色，贴轮辋外圈）：两个“不对称标记”。
    // 没有它们，辐条是旋转对称的，高速下会产生频闪逆向错觉（看起来倒转）。
    const valveGeo = new THREE.BoxGeometry(0.030, 0.09, 0.030);
    const reflectorGeo = new THREE.BoxGeometry(0.05, 0.10, 0.022);
    const reflectorMat = mat(0xff8a2b, { roughness: 0.35, metalness: 0.1 });
    // 辐条角度故意做成“非等分”：每根角度都不同，彻底消除旋转对称频闪，
    // 车轮转起来方向一眼可辨（等分辐条在 60fps 下必然被判成反向）。
    const spokeAngles = high
      ? [0.00, 0.17, 0.41, 0.62, 0.85]
      : [0.00, 0.39, 0.67];
    // 轮子的静止子件（轮辋/辐条/气嘴/反光片）相对轮心不动，合并成一个
    // 按材质分组的 Group，整个 Group 跟着轮子转。轮胎单独（材质不同）。
    const wheelSpinGroup = (() => {
      const rimPieces = [{ geo: rimGeo, material: rimMat }];
      for (const a of spokeAngles) {
        rimPieces.push({ geo: spokeGeo, material: rimMat, matrix: M4(0, 0, 0, 0, 0, a * TAU) });
      }
      rimPieces.push({ geo: valveGeo, material: crankMat, matrix: M4(0, 0.28, 0) });
      rimPieces.push({ geo: reflectorGeo, material: reflectorMat, matrix: M4(0, 0.372, 0) });
      return mergeStaticPieces(rimPieces);
    })();
    for (const zz of [-0.62, 0.62]) {
      const wheel = new THREE.Group();
      wheel.position.set(0, 0.46, zz);
      const disc = new THREE.Group();
      disc.rotation.y = Math.PI / 2;
      disc.add(new THREE.Mesh(tireGeo, tireMat));
      // clone() 复用同一份几何与材质（不新建 GPU 资源）
      disc.add(wheelSpinGroup.clone());
      wheel.add(disc);
      this.group.add(wheel);
      this.wheels.push(wheel);
    }

    // ---------------- 车架 + 车把套 + 车座（全部静态，按材质合并成一批）
    // 车把高度：原来 y=1.20 太低，鹈鹕得把翅膀往下硬掰才够得着（"手很古怪"）。
    // 把立加长 + 横把抬高到 y=1.36，翅膀从肩部自然斜下搭在把套上。
    this.gripY = 1.36;
    this.gripZ = 0.60;
    this.gripX = 0.31;
    // 之前车架 3 个 mesh + 车座 1 个 = 4 DC；合并后每种材质 1 个。
    const bikeStaticPieces = [
      { geo: new THREE.CylinderGeometry(0.05, 0.05, 1.15, seg), material: frameMat, matrix: M4(0, 0.72, 0.06, Math.PI / 2 - 0.16) },
      { geo: new THREE.CylinderGeometry(0.048, 0.048, 0.62, seg), material: frameMat, matrix: M4(0, 0.86, -0.12, -0.22) },
      { geo: new THREE.CylinderGeometry(0.05, 0.05, 0.7, seg), material: frameMat, matrix: M4(0, 0.88, 0.46, 0.3) },
      { geo: new THREE.CylinderGeometry(0.042, 0.042, 0.62, seg), material: frameMat, matrix: M4(0, 1.14, 0.18, Math.PI / 2 - 0.1) },
      { geo: new THREE.CylinderGeometry(0.036, 0.036, 0.78, seg), material: frameMat, matrix: M4(0, 0.62, 0.39, 0.72) },
      { geo: new THREE.CylinderGeometry(0.036, 0.036, 0.78, seg), material: frameMat, matrix: M4(0, 0.62, -0.29, -0.72) },
      // 横把（抬高）+ 加长把立
      { geo: new THREE.CylinderGeometry(0.032, 0.032, 0.62, seg), material: rimMat, matrix: M4(0, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      { geo: new THREE.CylinderGeometry(0.030, 0.030, 0.44, seg), material: rimMat, matrix: M4(0, this.gripY - 0.20, this.gripZ - 0.02) },
      { geo: new THREE.CylinderGeometry(0.026, 0.026, 0.24, seg), material: rimMat, matrix: M4(0, 1.12, -0.2) },
      { geo: new THREE.CylinderGeometry(0.018, 0.018, 0.22, seg), material: rimMat, matrix: M4(0, 0.72, -0.5, 0.6) },
      { geo: new THREE.TorusGeometry(0.135, 0.018, 6, high ? 24 : 14), material: crankMat, matrix: M4(0.08, 0.5, 0.06, 0, Math.PI / 2, 0) },
      // 把套 + 车座
      { geo: new THREE.CylinderGeometry(0.038, 0.038, 0.22, seg), material: seatMat, matrix: M4(-this.gripX, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      { geo: new THREE.CylinderGeometry(0.038, 0.038, 0.22, seg), material: seatMat, matrix: M4(this.gripX, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      { geo: new THREE.BoxGeometry(0.17, 0.075, 0.4), material: seatMat, matrix: M4(0, 1.21, -0.24, -0.06) },
    ];
    const bikeStatic = mergeStaticPieces(bikeStaticPieces);
    bikeStatic.name = 'bike-static';
    this.group.add(bikeStatic);

    // ---------------- 车灯（车头，装在把立前方）
    /* 车灯分两部分：
       1) 灯体外壳 + 灯面（几何，始终可见）
       2) 真实 SpotLight 照亮前方路面（只在「光影」开时加入场景）

       这里**不再有锥形光柱模型**。
       之前用 ConeGeometry + AdditiveBlending 模拟"空气中的光雾"，
       结果是一块边界清晰、边缘笔直的硬三角 —— 真实车灯在空气里
       根本看不见这种几何锥，能看见的只有地面上的光斑。
       体积光要用 raymarch 或后处理才自然，不值得为它加一整个 pass，
       所以直接去掉，让 SpotLight 的光斑自己说话。 */

    const lampBodyMat = mat(0x2b3037, { roughness: 0.42, metalness: 0.7 });
    const lampPieces = [
      { geo: new THREE.CylinderGeometry(0.075, 0.092, 0.17, high ? 14 : 9), material: lampBodyMat,
        matrix: M4(0, 1.10, 0.70, Math.PI / 2, 0, 0) },
      // 灯座法兰（贴在把立上的小圆盘）
      { geo: new THREE.CylinderGeometry(0.10, 0.10, 0.035, high ? 16 : 10), material: lampBodyMat,
        matrix: M4(0, 1.10, 0.612, Math.PI / 2, 0, 0) },
    ];
    const lampGroup = mergeStaticPieces(lampPieces);
    lampGroup.name = 'headlamp-body';
    lampGroup.userData.noShadow = true;
    this.group.add(lampGroup);

    /* 灯面：MeshBasicMaterial 不吃光照（不会多跑光照循环），
       亮度由 setHeadlight() 按夜晚权重直接写颜色。
       放在灯体前端 z=0.795，朝 +Z（车头方向）。 */
    this.lampLensMat = new THREE.MeshBasicMaterial({
      color: 0xcfc8b4,
      toneMapped: false,
    });
    const lens = new THREE.Mesh(new THREE.CircleGeometry(0.088, high ? 18 : 12), this.lampLensMat);
    lens.position.set(0, 1.10, 0.795);
    lens.userData.noShadow = true;
    this.group.add(lens);
    this.lampLens = lens;

    // ---------------- 曲柄 + 踏板（踏板要够大才能看清，且脚会压在它上面）
    // 曲柄臂 + 2 个踏板本体合并成 1 个 Mesh（共用 pedalMat 的只有踏板，
    // 曲柄臂是 crankMat，所以这里分 2 个 Mesh），再加 2 个金属边 = 4。
    // 这些都要随曲柄/踏板独立旋转，不能进一步合并。
    this.crank = new THREE.Group();
    this.crank.position.set(0, 0.5, 0.06);
    this.crank.add(mergePieces([
      { geo: new THREE.BoxGeometry(0.05, 0.62, 0.045), material: crankMat },
    ]));
    const pedalMat = mat(0x2b2f34, { roughness: 0.75, metalness: 0.25 });
    const pedalEdgeMat = mat(0x8a939c, { roughness: 0.35, metalness: 0.6 });
    for (const side of [-1, 1]) {
      // 踏板本体 + 一圈金属边，尺寸放大到肉眼可辨（0.30 x 0.06 x 0.20）
      const pedal = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.055, 0.20), pedalMat);
      pedal.position.set(0, side * 0.31, 0);
      const edge = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.022, 0.22), pedalEdgeMat);
      edge.position.set(0, side * 0.31 - 0.028, 0);
      this.crank.add(pedal, edge);
      this.pedals.push({ mesh: pedal, edge, side });
    }
    this.group.add(this.crank);

    // ---------------- 腿：2 段骨骼 IK，脚始终踩在踏板上
    // 髋关节点（鹈鹕身体下方），单位：局部坐标
    // 关键约束：hip→踏板 的距离必须落在 [|l1-l2|+0.02, (l1+l2)*0.99] 内，
    // 否则两段 IK 会退化（膝盖反向翻转/腿被拉直穿地）。
    this.hipY = 1.00;
    this.hipZ = -0.06;
    this.thighLen = 0.50;
    this.shinLen = 0.48;
    this.crankCenter = new THREE.Vector3(0, 0.5, 0.10);
    this.crankRadius = 0.30;

    const legMat = mat(0xd98f2f, { roughness: 0.66 });
    const footMat = mat(0xe8a63c, { roughness: 0.6 });
    // 单位圆柱（半径 1、长度 1）：用 scale 同时控制半径与长度
    const boneGeo = new THREE.CylinderGeometry(1, 1, 1, high ? 10 : 6);
    const footGeo = new THREE.BoxGeometry(0.15, 0.045, 0.28);

    /* 腿用 InstancedMesh：大腿 1 个（2 实例）+ 小腿 1 个（2 实例）+ 脚 1 个（2 实例）。
       原来每条腿 3 个独立 Mesh = 6 DC，现在 3 DC，且仍能逐实例驱动 IK。 */
    const thighInst = new THREE.InstancedMesh(boneGeo, legMat, 2);
    const shinInst = new THREE.InstancedMesh(boneGeo, legMat, 2);
    const footInst = new THREE.InstancedMesh(footGeo, footMat, 2);
    this._thighInst = thighInst;
    this._shinInst = shinInst;
    this._footInst = footInst;
    for (const m of [thighInst, shinInst, footInst]) {
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);   // 每帧更新
      m.castShadow = false;
      m.receiveShadow = false;
      m.frustumCulled = false;   // 骑手始终在视野中心附近，不剔除
      this.group.add(m);
    }

    for (const side of [-1, 1]) {
      this.legs.push({
        side,
        thighR: 0.052,
        shinR: 0.038,
        hip: new THREE.Vector3(side * 0.135, this.hipY, this.hipZ),
        _knee: new THREE.Vector3(),
        _pedal: new THREE.Vector3(),
      });
    }

    this._buildPelican(sphereSeg, high);
    this.group.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

    // 接地偏移 = 轮心高度 - 轮胎外缘半径。
    // 注意：不能用 Box3.setFromObject 动态测量——轮胎是 Torus，绕 X 轴滚动时
    // 其 AABB 每帧都会变化（会误判成“下沉 0.27m”）。轮子是唯一触地部件，
    // 用固定几何常量最稳：轮心 y=0.46，轮胎外径 0.46 + 胎厚 0.058。
    this.wheelCenterY = 0.46;
    this.tireOuterR = 0.46 + 0.058;
    this.groundOffset = this.tireOuterR - this.wheelCenterY; // = 0.058
  }

  _buildPelican(sphereSeg, high) {
    const bodyMat = mat(0xf4f6f7, { roughness: 0.82 });
    const beakMat = mat(0xe8a52e, { roughness: 0.5 });
    const eyeWhite = mat(0xf7f9fa, { roughness: 0.3 });
    const eyeMat = mat(0x14181c, { roughness: 0.18 });
    const wingMat = mat(0xe7ebee, { roughness: 0.86 });
    const wingTipMat = mat(0x2c3138, { roughness: 0.82 });

    const p = new THREE.Group();
    p.position.set(0, 1.2, 0.02);

    /* 所有「不动的」鹈鹕部件都塞进这一个数组，最后按材质一次性合并。
       原先身体/尾羽/脖子/头/冠羽/上下喙/喉囊/眼睛/肩球/翅膀骨/翼尖
       各自是独立 Mesh，共 20 个 —— 单这一项就吃掉 20 个 DC。
       合并后每材质 1 个 Mesh（bodyMat/beakMat/eyeWhite/eyeMat/
       wingMat/wingTipMat ≈ 7 个），DC 直接降到 1/3。 */
    const pieces = [];
    const push = (geo, material, matrix) => pieces.push({ geo, material, matrix });

    // 身体（放大的椭圆体）——用矩阵表达 scale/position，方便合并
    push(new THREE.SphereGeometry(0.44, sphereSeg, Math.round(sphereSeg * 0.75)), bodyMat,
      M4(0, 0.35, -0.06, 0, 0, 0, 0.94, 1.02, 1.34));

    // 尾羽（扇形）
    for (let i = -2; i <= 2; i++) {
      push(new THREE.BoxGeometry(0.09, 0.035, 0.36), wingMat,
        M4(i * 0.075, 0.42 - Math.abs(i) * 0.012, -0.66 - Math.abs(i) * 0.03,
          -0.28, i * 0.16, 0));
    }

    // 脖子：连续三段 S 曲线圆柱 + 等半径关节球（接缝无缝）
    const neckNodes = [
      { y: 0.50, z: -0.02, r: 0.215 },
      { y: 0.68, z: 0.10, r: 0.185 },
      { y: 0.85, z: 0.24, r: 0.152 },
      { y: 1.00, z: 0.36, r: 0.135 },
    ];
    for (let i = 0; i < neckNodes.length - 1; i++) {
      const a = neckNodes[i], b = neckNodes[i + 1];
      const dy = b.y - a.y, dz = b.z - a.z;
      const len = Math.hypot(dy, dz);
      const mid = { y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
      const tilt = Math.atan2(dz, dy);
      push(new THREE.CylinderGeometry(b.r, a.r, len * 1.06, sphereSeg, 1), bodyMat,
        M4(0, mid.y, mid.z, tilt));
      push(new THREE.SphereGeometry(b.r, sphereSeg, Math.round(sphereSeg * 0.5)), bodyMat,
        M4(0, b.y, b.z));
    }

    // 头
    push(new THREE.SphereGeometry(0.235, sphereSeg, Math.round(sphereSeg * 0.75)), bodyMat,
      M4(0, 1.16, 0.40, 0, 0, 0, 1, 0.96, 1.06));

    // 冠羽
    push(new THREE.BoxGeometry(0.075, 0.13, 0.06), wingMat, M4(-0.05, 1.34, 0.33, 0.4, 0.2, 0.15));
    push(new THREE.BoxGeometry(0.06, 0.10, 0.05), wingMat, M4(0.05, 1.32, 0.32, 0.45, -0.2, -0.1));

    // 长嘴：上喙 + 下喙
    const upperBeakGeo = new THREE.ConeGeometry(0.11, 0.86, high ? 10 : 7);
    push(upperBeakGeo, beakMat, M4(0, 1.165, 0.86, Math.PI / 2 + 0.08, 0, 0, 1, 1, 0.72));
    const lowerBeakGeo = new THREE.ConeGeometry(0.085, 0.72, high ? 10 : 7);
    push(lowerBeakGeo, beakMat, M4(0, 1.10, 0.81, Math.PI / 2 + 0.16, 0, 0, 1, 1, 0.5));

    /* 喉囊（下喙下方那个扁椭圆）已删除。
       它原本是鹈鹕的标志性特征，但在这个模型比例下，那颗被压扁的球
       会从下喙底下露出一大块，在侧视角看像"嘴巴下面挂了个鸡蛋"，
       反而比没有更怪。去掉后下喙线条干净，轮廓更像一只正常的鸟。 */

    // 眼睛（巩膜 + 瞳孔）
    for (const side of [-1, 1]) {
      push(new THREE.SphereGeometry(0.052, 10, 8), eyeWhite, M4(side * 0.15, 1.21, 0.51));
      push(new THREE.SphereGeometry(0.031, 8, 6), eyeMat, M4(side * 0.175, 1.215, 0.535));
    }

    // ---------------- 翅膀扶把手（全部静态：翼尖只有几度抖动）
    const shoulder = { x: 0.30, y: 0.78, z: 0.10 };
    const gripLocal = { x: this.gripX, y: this.gripY - 1.2, z: this.gripZ - 0.02 };
    for (const side of [-1, 1]) {
      const sx = side * shoulder.x, sy = shoulder.y, sz = shoulder.z;
      const gx = side * gripLocal.x, gy = gripLocal.y, gz = gripLocal.z;
      const ex = sx + (gx - sx) * 0.55 + side * 0.06;
      const ey = sy + (gy - sy) * 0.46;
      const ez = sz + (gz - sz) * 0.50;

      // 骨头：用一个「单位圆柱 + 矩阵」直接算，不需要运行时摆位
      const boneMatrix = (from, to, r1, r2) => {
        const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
        const len = Math.hypot(dx, dy, dz);
        const q = new THREE.Quaternion().setFromUnitVectors(
          new THREE.Vector3(0, 1, 0),
          new THREE.Vector3(dx / len, dy / len, dz / len)
        );
        const m = new THREE.Matrix4().compose(
          new THREE.Vector3((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2),
          q,
          new THREE.Vector3(1, 1, 1)
        );
        return { m, r1, r2, len };
      };

      // 肩球
      push(new THREE.SphereGeometry(0.135, high ? 14 : 9, 8), wingMat,
        M4(sx, sy, sz, 0, 0, 0, 1.0, 0.82, 1.15));

      // 上臂 + 肘球 + 前臂
      const up = boneMatrix({ x: sx, y: sy, z: sz }, { x: ex, y: ey, z: ez }, 0.105, 0.085);
      push(new THREE.CylinderGeometry(up.r2, up.r1, up.len, high ? 12 : 8), wingMat, up.m);
      push(new THREE.SphereGeometry(0.085, high ? 12 : 8, 7), wingMat, M4(ex, ey, ez));
      const fore = boneMatrix({ x: ex, y: ey, z: ez }, { x: gx, y: gy, z: gz }, 0.085, 0.066);
      push(new THREE.CylinderGeometry(fore.r2, fore.r1, fore.len, high ? 12 : 8), wingMat, fore.m);

      // 翼尖：包住把套
      push(new THREE.SphereGeometry(0.088, high ? 12 : 9, 8), wingTipMat,
        M4(gx, gy, gz, 0, 0, side * 0.15, 1.0, 0.86, 1.25));
    }

    // 一次性按材质合并 → 每材质 1 个 Mesh
    const staticGroup = mergeStaticPieces(pieces);
    staticGroup.name = 'pelican-static';
    p.add(staticGroup);

    this.pelican = p;
    this.group.add(p);
  }

  update(dt, speed) {
    // 滚动半径必须用「轮胎外缘半径」(0.518)，不能用轮辋半径 (0.46)。
    // 用 0.46 会让轮子多转 12.6%，看上去"转速和车速对不上"。
    const spin = (speed / this.tireOuterR) * dt;
    for (const w of this.wheels) w.rotation.x += spin;

    this._phase += dt * Math.max(1.6, speed * 0.55);
    const a = this._phase;
    this.crank.rotation.x = a;
    for (const { mesh, edge } of this.pedals) {
      mesh.rotation.x = -a;
      if (edge) edge.rotation.x = -a;
    }

    // ---- 腿部 IK：踏板位置由曲柄相位决定，脚严格贴合踏板
    for (const leg of this.legs) {
      // 踏板世界（局部）位置：曲柄中心 + 半径 × (cos, sin)，side 决定对脚
      const ph = a + (leg.side > 0 ? 0 : Math.PI);
      const px = leg.hip.x;
      const py = this.crankCenter.y + Math.cos(ph) * this.crankRadius;
      const pz = this.crankCenter.z + Math.sin(ph) * this.crankRadius;
      leg._pedal.set(px, py, pz);

      // 两段 IK：髋 -> 踏板
      const hip = leg.hip;
      const dx = leg._pedal.x - hip.x;
      const dy = leg._pedal.y - hip.y;
      const dz = leg._pedal.z - hip.z;
      let dist = Math.hypot(dx, dy, dz);
      const maxLen = (this.thighLen + this.shinLen) * 0.995;
      const minLen = Math.abs(this.thighLen - this.shinLen) + 0.02;
      dist = Math.min(maxLen, Math.max(minLen, dist));

      const l1 = this.thighLen, l2 = this.shinLen;
      // 余弦定理求膝盖夹角
      const cosK = clamp((l1 * l1 + l2 * l2 - dist * dist) / (2 * l1 * l2), -1, 1);
      const kneeAngle = Math.acos(cosK);
      const cosH = clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
      const hipAngle = Math.acos(cosH);

      // 单位方向：髋 -> 踏板
      const ux = dx / (dist || 1), uy = dy / (dist || 1), uz = dz / (dist || 1);
      // 弯曲平面法线：默认膝盖朝 +z（前）偏外
      const bendDir = new THREE.Vector3(0, 0, 1).addScaledVector(
        new THREE.Vector3(ux, uy, uz), -uz
      ).normalize();
      if (!isFinite(bendDir.x) || bendDir.lengthSq() < 1e-6) bendDir.set(0, 0, 1);

      // 膝盖位置
      const kx = hip.x + (ux * Math.cos(hipAngle) + bendDir.x * Math.sin(hipAngle)) * l1;
      const ky = hip.y + (uy * Math.cos(hipAngle) + bendDir.y * Math.sin(hipAngle)) * l1;
      const kz = hip.z + (uz * Math.cos(hipAngle) + bendDir.z * Math.sin(hipAngle)) * l1;
      leg._knee.set(kx, ky, kz);

      // 大腿：髋 -> 膝（写实例矩阵）
      const li = leg.side > 0 ? 1 : 0;
      this._placeBoneInst(this._thighInst, li, hip, leg._knee, leg.thighR);
      // 小腿：膝 -> 踏板
      this._placeBoneInst(this._shinInst, li, leg._knee, leg._pedal, leg.shinR);

      // 脚：放在踏板上，保持水平
      this._fq = this._fq || new THREE.Quaternion();
      this._fm = this._fm || new THREE.Matrix4();
      this._fv = this._fv || new THREE.Vector3();
      this._fs = this._fs || new THREE.Vector3(1, 1, 1);
      this._fq.identity();
      this._fm.compose(
        this._fv.set(leg._pedal.x, leg._pedal.y + 0.045, leg._pedal.z + 0.02),
        this._fq,
        this._fs
      );
      this._footInst.setMatrixAt(li, this._fm);
    }
    this._thighInst.instanceMatrix.needsUpdate = true;
    this._shinInst.instanceMatrix.needsUpdate = true;
    this._footInst.instanceMatrix.needsUpdate = true;

    this.pelican.position.y = 1.2 + Math.sin(a * 2) * 0.012 + Math.sin(a) * 0.006;
    this.pelican.rotation.z = Math.sin(a) * 0.015;
    // 翅膀现在是静态合并件（焊死在车把上），不再逐帧旋转翼尖。
    // 整体随 pelican 的上下微动一起动，观感上就是"扶着车把随车身起伏"。
  }

  /** 把单位圆柱 bone 摆到 from->to 之间（半径按 radius 缩放） */
  _placeBone(bone, from, to, radius) {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz) || 1e-4;
    bone.position.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
    const q = new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(dx / len, dy / len, dz / len)
    );
    bone.quaternion.copy(q);
    bone.scale.set(radius, len, radius);
  }

  /** 同上，但写进 InstancedMesh 的第 idx 个实例 */
  _placeBoneInst(inst, idx, from, to, radius) {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz) || 1e-4;
    this._q = this._q || new THREE.Quaternion();
    this._m = this._m || new THREE.Matrix4();
    this._v = this._v || new THREE.Vector3();
    this._s = this._s || new THREE.Vector3();
    this._q.setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      this._v.set(dx / len, dy / len, dz / len)
    );
    this._m.compose(
      this._v.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2),
      this._q,
      this._s.set(radius, len, radius)
    );
    inst.setMatrixAt(idx, this._m);
  }

  /**
   * 阴影开关。
   * 骑手会投影（castShadow），这是它站在地面上的必要视觉依据 ——
   * 之前为了省 DC 砍掉了，但骑手看起来像「浮在地上」，所以恢复。
   *
   * 为了控制代价，只让「大件」投阴影：轮胎、车架组、鹈鹕静态组。
   * 腿骨（InstancedMesh，每帧更新）和踏板不投 —— 它们又小又在动，
   * 投影里几乎看不出来，却要吃阴影 pass 的 DC。
   *
   * @param {boolean} on 是否参与阴影（castShadow + receiveShadow）
   */
  setShadowEnabled(on) {
    this.group.traverse((o) => {
      if (!o.isMesh) return;
      // 灯光相关件（灯面/光柱）既不吃光也不投影：
      // 光柱是 Additive 半透明体，投影会在它自己身上叠出一块黑；
      // 灯面是 Basic 材质，投影没有任何意义。
      if (o.userData && o.userData.noShadow) {
        o.castShadow = false;
        o.receiveShadow = false;
        return;
      }
      o.receiveShadow = on;
      // InstancedMesh 的腿/脚不投影（动态且很小）
      if (o.isInstancedMesh) {
        o.castShadow = false;
        return;
      }
      o.castShadow = on;
    });
    // 曲柄上的踏板也不投影
    if (this.crank) {
      this.crank.traverse((o) => {
        if (o.isMesh) o.castShadow = false;
      });
    }
  }

  /**
   * 装上一盏照射型车灯（只在「光影」开时调用）。
   *
   * SpotLight 的盏数会写进 shader 的 NUM_SPOT_LIGHTS —— 只要场景里有这盏灯，
   * 所有受光材质每个像素就都要多跑一次聚光灯计算。
   * 因此它**不能常驻**：光影=关时不调用本方法，场景里根本不存在这盏灯。
   *
   * @param {THREE.Scene} scene 灯挂在 scene 下（不放 group 里，
   *   否则骑手的上下微动会让光斑抖动）
   * @returns {THREE.SpotLight}
   */
  attachHeadlight(scene) {
    if (this.headlight) return this.headlight;
    /* 车灯光锥参数：
       - angle 0.30（≈17°）：比之前 24° 更收拢，光斑更集中、边界更自然，
         也让同样的强度在路面上更亮（能量集中在更小的锥里）。
       - penumbra 0.55：边缘柔和过渡，避免"一个圆盘拍在地上"的假感。
       - decay 1.15：比物理值 2 温和很多，否则 5m 外就没光了；
         1.15 能让近处不过曝、远处仍有余量。
       - distance 40：超出这个距离彻底归零，省掉远处无意义的计算。 */
    const light = new THREE.SpotLight(0xffe6b8, 0, 40, 0.30, 0.55, 1.15);
    light.castShadow = true;
    light.shadow.mapSize.set(512, 512);
    light.shadow.camera.near = 1.5;
    light.shadow.camera.far = 45;
    light.shadow.bias = -0.0012;
    light.shadow.normalBias = 0.04;
    light.visible = false;
    scene.add(light);
    scene.add(light.target);
    this.headlight = light;
    return light;
  }

  /** 移除车灯并释放阴影贴图（切换光影档时用） */
  detachHeadlight(scene) {
    const l = this.headlight;
    if (!l) return;
    scene.remove(l);
    scene.remove(l.target);
    if (l.shadow && l.shadow.map) { l.shadow.map.dispose(); l.shadow.map = null; }
    l.dispose();
    this.headlight = null;
  }

  /**
   * 每帧更新车灯状态。
   *
   * @param {number} night      夜晚权重 0~1（0=白天，1=全黑）
   * @param {boolean} realLight 是否用真实光源（= 光影轴开）。false 时只有发光，不照射
   * @param {THREE.Vector3} pos 骑手世界坐标
   * @param {number} yaw        骑手朝向（绕 Y）
   */
  setHeadlight(night, realLight, pos, yaw) {
    const on = night > 0.05;

    /* ---- 灯面亮度。
       MeshBasicMaterial 没有 emissiveIntensity，直接写 color：
       白天是一块偏灰的玻璃（几乎不显眼），夜里逐渐变成暖白色发光镜片。
       用 night 而不是开关量，所以黄昏时是慢慢亮起来的。 */
    if (this.lampLensMat) {
      const k = on ? night : 0;
      // 白天基色 (0.42, 0.40, 0.35) -> 夜里 (1.0, 0.93, 0.72)
      this.lampLensMat.color.setRGB(
        0.42 + 0.58 * k,
        0.40 + 0.53 * k,
        0.35 + 0.37 * k
      );
    }

    // ---- 真实光源
    const light = this.headlight;
    if (!light) return;

    if (!realLight || !on) {
      light.visible = false;
      light.intensity = 0;
      return;
    }

    light.visible = true;
    /* 强度按 night 渐变。cone 收窄到 17° 后能量更集中，
       38 配上 decay 1.15 能让 3~12m 的路面明显被照亮，近处又不过曝。
       three r160 用物理光照单位（candela），所以数值比旧版大是正常的。 */
    light.intensity = 38 * night;

    /* 灯位：骑手局部坐标 (0, 1.10, 0.80) 按 yaw 旋转到世界。
       骑手局部 +Z = 世界 (sin yaw, cos yaw)，局部 +X = 世界 (cos yaw, -sin yaw)。 */
    const lx = 0, lz = 0.80;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const wx = pos.x + lx * cy + lz * sy;
    const wz = pos.z - lx * sy + lz * cy;
    light.position.set(wx, pos.y + 1.10, wz);

    /* 目标点：前方 9m 的路面。
       y 取 pos.y - 0.75（比灯低 1.85m、水平 9m），中心线向下约 12°，
       光斑正好落在车前 4~12m 这一段路面上 —— 骑车时能看清的地方。
       之前 tz=11 且只压 0.6m，光线太平，光斑跑到很远、近处反而黑。 */
    const tz = 9;
    light.target.position.set(
      pos.x + tz * sy,
      pos.y - 0.75,
      pos.z + tz * cy
    );
    light.target.updateMatrixWorld();
  }
}
