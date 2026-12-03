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

    const high = quality.key === 'ultra';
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
    for (const zz of [-0.62, 0.62]) {
      const wheel = new THREE.Group();
      wheel.position.set(0, 0.46, zz);
      const disc = new THREE.Group();
      disc.rotation.y = Math.PI / 2;
      disc.add(new THREE.Mesh(tireGeo, tireMat));
      const rimPieces = [{ geo: rimGeo, material: rimMat }];
      for (const a of spokeAngles) {
        rimPieces.push({ geo: spokeGeo, material: rimMat, matrix: M4(0, 0, 0, 0, 0, a * TAU) });
      }
      rimPieces.push({ geo: valveGeo, material: crankMat, matrix: M4(0, 0.28, 0) });
      rimPieces.push({ geo: reflectorGeo, material: reflectorMat, matrix: M4(0, 0.372, 0) });
      disc.add(mergePieces(rimPieces));
      wheel.add(disc);
      this.group.add(wheel);
      this.wheels.push(wheel);
    }

    // ---------------- 车架
    // 车把高度：原来 y=1.20 太低，鹈鹕得把翅膀往下硬掰才够得着（看起来"手很古怪"）。
    // 把立加长 + 横把抬高到 y=1.36，翅膀从肩部自然斜下搭在把套上。
    this.gripY = 1.36;
    this.gripZ = 0.60;
    this.gripX = 0.31;
    const framePieces = [
      { geo: new THREE.CylinderGeometry(0.05, 0.05, 1.15, seg), material: frameMat, matrix: M4(0, 0.72, 0.06, Math.PI / 2 - 0.16) },
      { geo: new THREE.CylinderGeometry(0.048, 0.048, 0.62, seg), material: frameMat, matrix: M4(0, 0.86, -0.12, -0.22) },
      { geo: new THREE.CylinderGeometry(0.05, 0.05, 0.7, seg), material: frameMat, matrix: M4(0, 0.88, 0.46, 0.3) },
      { geo: new THREE.CylinderGeometry(0.042, 0.042, 0.62, seg), material: frameMat, matrix: M4(0, 1.14, 0.18, Math.PI / 2 - 0.1) },
      { geo: new THREE.CylinderGeometry(0.036, 0.036, 0.78, seg), material: frameMat, matrix: M4(0, 0.62, 0.39, 0.72) },
      { geo: new THREE.CylinderGeometry(0.036, 0.036, 0.78, seg), material: frameMat, matrix: M4(0, 0.62, -0.29, -0.72) },
      // 横把（抬高）
      { geo: new THREE.CylinderGeometry(0.032, 0.032, 0.62, seg), material: rimMat, matrix: M4(0, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      // 加长的把立：从车头管一直伸到横把
      { geo: new THREE.CylinderGeometry(0.030, 0.030, 0.44, seg), material: rimMat, matrix: M4(0, this.gripY - 0.20, this.gripZ - 0.02) },
      { geo: new THREE.CylinderGeometry(0.026, 0.026, 0.24, seg), material: rimMat, matrix: M4(0, 1.12, -0.2) },
      { geo: new THREE.CylinderGeometry(0.018, 0.018, 0.22, seg), material: rimMat, matrix: M4(0, 0.72, -0.5, 0.6) },
      { geo: new THREE.TorusGeometry(0.135, 0.018, 6, high ? 24 : 14), material: crankMat, matrix: M4(0.08, 0.5, 0.06, 0, Math.PI / 2, 0) },
    ];
    this.group.add(mergePieces(framePieces));

    // 车把套 / 车座
    const seatPieces = [
      { geo: new THREE.CylinderGeometry(0.038, 0.038, 0.22, seg), material: seatMat, matrix: M4(-this.gripX, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      { geo: new THREE.CylinderGeometry(0.038, 0.038, 0.22, seg), material: seatMat, matrix: M4(this.gripX, this.gripY, this.gripZ, 0, 0, Math.PI / 2) },
      { geo: new THREE.BoxGeometry(0.17, 0.075, 0.4), material: seatMat, matrix: M4(0, 1.21, -0.24, -0.06) },
    ];
    this.group.add(mergePieces(seatPieces));

    // ---------------- 曲柄 + 踏板（踏板要够大才能看清，且脚会压在它上面）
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

    for (const side of [-1, 1]) {
      const thigh = new THREE.Mesh(boneGeo, legMat);
      const shin = new THREE.Mesh(boneGeo, legMat);
      const foot = new THREE.Mesh(footGeo, footMat);
      this.group.add(thigh, shin, foot);
      this.legs.push({
        thigh, shin, foot, side,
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
    const pouchMat = mat(0xf0be57, { roughness: 0.58 });
    const eyeWhite = mat(0xf7f9fa, { roughness: 0.3 });
    const eyeMat = mat(0x14181c, { roughness: 0.18 });
    const wingMat = mat(0xe7ebee, { roughness: 0.86 });
    const wingTipMat = mat(0x2c3138, { roughness: 0.82 });

    const p = new THREE.Group();
    p.position.set(0, 1.2, 0.02);

    // 身体（放大的椭圆体）
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.44, sphereSeg, Math.round(sphereSeg * 0.75)), bodyMat);
    body.scale.set(0.94, 1.02, 1.34);
    body.position.set(0, 0.35, -0.06);
    p.add(body);

    // 尾羽（扇形）
    const tailPieces = [];
    for (let i = -2; i <= 2; i++) {
      tailPieces.push({
        geo: new THREE.BoxGeometry(0.09, 0.035, 0.36),
        material: wingMat,
        matrix: M4(i * 0.075, 0.42 - Math.abs(i) * 0.012, -0.66 - Math.abs(i) * 0.03,
          -0.28, i * 0.16, 0),
      });
    }
    p.add(mergePieces(tailPieces));

    // 脖子：用一条连续的三段 S 曲线圆柱串起来，每段首尾半径严格相等，
    // 段与段之间再塞一个等半径球做"关节"，接缝处不会出现台阶或断裂。
    const neckNodes = [
      { y: 0.50, z: -0.02, r: 0.215 },   // 起点：埋在身体里
      { y: 0.68, z: 0.10, r: 0.185 },
      { y: 0.85, z: 0.24, r: 0.152 },
      { y: 1.00, z: 0.36, r: 0.135 },   // 终点：进头
    ];
    const neckPieces = [];
    for (let i = 0; i < neckNodes.length - 1; i++) {
      const a = neckNodes[i], b = neckNodes[i + 1];
      const dy = b.y - a.y, dz = b.z - a.z;
      const len = Math.hypot(dy, dz);
      const mid = { y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
      // 圆柱默认沿 +Y；绕 X 轴倾斜到 (dy,dz) 方向
      const tilt = Math.atan2(dz, dy);
      neckPieces.push({
        geo: new THREE.CylinderGeometry(b.r, a.r, len * 1.06, sphereSeg, 1),
        material: bodyMat,
        matrix: M4(0, mid.y, mid.z, tilt),
      });
      // 关节球：半径 = 节点半径 b.r，与上下两段圆柱的端面完全同径，
      // 接缝处不会出现台阶或缝隙（这才是脖子"衔接错了"的根因）。
      neckPieces.push({
        geo: new THREE.SphereGeometry(b.r, sphereSeg, Math.round(sphereSeg * 0.5)),
        material: bodyMat,
        matrix: M4(0, b.y, b.z),
      });
    }
    p.add(mergePieces(neckPieces));

    // 头
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.235, sphereSeg, Math.round(sphereSeg * 0.75)), bodyMat);
    head.scale.set(1, 0.96, 1.06);
    head.position.set(0, 1.16, 0.40);
    p.add(head);

    // 冠羽
    p.add(mergePieces([
      { geo: new THREE.BoxGeometry(0.075, 0.13, 0.06), material: wingMat, matrix: M4(-0.05, 1.34, 0.33, 0.4, 0.2, 0.15) },
      { geo: new THREE.BoxGeometry(0.06, 0.10, 0.05), material: wingMat, matrix: M4(0.05, 1.32, 0.32, 0.45, -0.2, -0.1) },
    ]));

    // 长嘴：上喙 + 下喙（写实的关键）
    const upperBeak = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.86, high ? 10 : 7), beakMat);
    upperBeak.rotation.x = Math.PI / 2 + 0.08;
    upperBeak.scale.set(1, 1, 0.72);
    upperBeak.position.set(0, 1.165, 0.86);
    p.add(upperBeak);

    const lowerBeak = new THREE.Mesh(new THREE.ConeGeometry(0.085, 0.72, high ? 10 : 7), beakMat);
    lowerBeak.rotation.x = Math.PI / 2 + 0.16;
    lowerBeak.scale.set(1, 1, 0.5);
    lowerBeak.position.set(0, 1.10, 0.81);
    p.add(lowerBeak);

    // 喉囊：紧贴下喙的扁平袋状（不能是一个鼓出来的圆球）。
    // 沿喙的方向拉长、上下压扁，并往后收，避免在嘴下方出现独立的圆疙瘩。
    const pouch = new THREE.Mesh(
      new THREE.SphereGeometry(0.155, sphereSeg, Math.round(sphereSeg * 0.6)),
      pouchMat
    );
    pouch.scale.set(0.62, 0.46, 1.62);
    pouch.position.set(0, 1.065, 0.80);
    pouch.rotation.x = 0.10;
    p.add(pouch);

    // 眼睛（巩膜 + 瞳孔 + 高光）
    const eyePieces = [];
    for (const side of [-1, 1]) {
      eyePieces.push({ geo: new THREE.SphereGeometry(0.052, 10, 8), material: eyeWhite, matrix: M4(side * 0.15, 1.21, 0.51) });
      eyePieces.push({ geo: new THREE.SphereGeometry(0.031, 8, 6), material: eyeMat, matrix: M4(side * 0.175, 1.215, 0.535) });
    }
    p.add(mergePieces(eyePieces));

    // ---------------- 翅膀扶把手
    // 用"两点定一根骨头"的方式生成：肩点 -> 车把点，长度/角度完全由几何算出，
    // 不再靠手调 rotation 硬凑（之前那样必然看起来别扭/够不着）。
    // 肩点固定在身体侧面，翼尖固定在车把套上（车把已被抬高到 y=1.36）。
    const shoulder = { x: 0.30, y: 0.78, z: 0.10 };
    // 车把套在整体坐标里的位置 -> 换算到鹈鹕 p 的局部坐标（p 在 y=1.2, z=0.02）
    const gripLocal = { x: this.gripX, y: this.gripY - 1.2, z: this.gripZ - 0.02 };
    for (const side of [-1, 1]) {
      const sx = side * shoulder.x, sy = shoulder.y, sz = shoulder.z;
      const gx = side * gripLocal.x, gy = gripLocal.y, gz = gripLocal.z;

      // 上臂（肩 → 肘）：肘在肩与车把连线的 55% 处，向外下方弯一点
      const ex = sx + (gx - sx) * 0.55 + side * 0.06;
      const ey = sy + (gy - sy) * 0.46;
      const ez = sz + (gz - sz) * 0.50;

      const bone = (from, to, r1, r2, material) => {
        const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
        const len = Math.hypot(dx, dy, dz);
        const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r2, r1, len, high ? 12 : 8), material);
        // 圆柱沿 +Y：旋转到 from->to
        const q = new THREE.Quaternion().setFromUnitVectors(
          new THREE.Vector3(0, 1, 0),
          new THREE.Vector3(dx / len, dy / len, dz / len)
        );
        mesh.quaternion.copy(q);
        mesh.position.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
        return mesh;
      };

      // 肩部球（覆盖身体与上臂的接缝）
      const shoulderBall = new THREE.Mesh(
        new THREE.SphereGeometry(0.135, high ? 14 : 9, 8),
        wingMat
      );
      shoulderBall.scale.set(1.0, 0.82, 1.15);
      shoulderBall.position.set(sx, sy, sz);
      p.add(shoulderBall);

      p.add(bone({ x: sx, y: sy, z: sz }, { x: ex, y: ey, z: ez }, 0.105, 0.085, wingMat));
      const elbow = new THREE.Mesh(new THREE.SphereGeometry(0.085, high ? 12 : 8, 7), wingMat);
      elbow.position.set(ex, ey, ez);
      p.add(elbow);
      p.add(bone({ x: ex, y: ey, z: ez }, { x: gx, y: gy, z: gz }, 0.085, 0.066, wingMat));

      // 翼尖：包住把套（黑色飞羽），中心正好落在车把套上
      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.088, high ? 12 : 9, 8), wingTipMat);
      tip.scale.set(1.0, 0.86, 1.25);
      tip.position.set(gx, gy, gz);
      tip.rotation.z = side * 0.15;
      p.add(tip);

      // 记录肩点用于播放微动（不再用整条 wing 的 rotation 硬掰）
      this.wings.push({ node: tip, side, shoulderBall, baseY: sy });
    }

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

      // 大腿：髋 -> 膝
      this._placeBone(leg.thigh, hip, leg._knee, leg.thighR);
      // 小腿：膝 -> 踏板
      this._placeBone(leg.shin, leg._knee, leg._pedal, leg.shinR);

      // 脚：放在踏板上，保持水平
      leg.foot.position.set(leg._pedal.x, leg._pedal.y + 0.045, leg._pedal.z + 0.02);
      leg.foot.rotation.set(0, 0, 0);
    }

    this.pelican.position.y = 1.2 + Math.sin(a * 2) * 0.012 + Math.sin(a) * 0.006;
    this.pelican.rotation.z = Math.sin(a) * 0.015;
    // 握把是"焊死"在车把上的：翼尖只做极轻微抖动（±0.008 rad），
    // 不能整体旋转，否则会离开把套 → 视觉上就是"手松开了/手很怪"。
    for (const w of this.wings) {
      w.node.rotation.x = Math.sin(a * 0.7) * 0.008;
      w.node.rotation.z = w.side * 0.15 + Math.sin(a + w.side) * 0.006;
    }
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

  setShadowEnabled(on) {
    this.group.traverse((o) => { if (o.isMesh) { o.castShadow = on; o.receiveShadow = on; } });
  }
}
