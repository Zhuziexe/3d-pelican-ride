// 主程序：渲染器 / 场景 / 相机 / 骑行循环 / UI / 检测 / 自适应画质
import * as THREE from 'three';
import { QUALITY, DEFAULT_MODE, CAMERA, RIDE_SPEED, LAP_LENGTH_TOLERANCE, BENCH_PROFILE, SUN_DIR } from './config.js';
import { World } from './world.js';
import { Rider } from './actor.js';
import { routePointAt, routeTangentAt, deckHeightAt, zoneLabelAt, terrainHeight, ROUTE_LENGTH } from './track.js';
import { estimateRefreshRate, FrameStats, QualityAdapter, benchmark, modeLabel } from './perf.js';
import { capturePhoto, inIframe, isSameOriginIframe, listOPFSPhotos } from './photo.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

class App {
  constructor() {
    this.modeKey = loadMode() || DEFAULT_MODE;
    this.quality = QUALITY[this.modeKey];
    this.running = false;
    this.overlayOpen = true;
    this.lapT = 0;
    this.speed = RIDE_SPEED;
    this.hudTimer = 0;
    this.noticeTimer = 0;
    this.benchRunning = false;

    this.yawOffset = 0;
    this.camYaw = 0;
    this.pitch = CAMERA.defaultPitch;
    this.camDist = CAMERA.distance;
    this.dragging = false;
    this.lastPointer = null;

    this.refreshHz = 60;
    this.hardware = detectHardware();
    this.benchResult = loadBench();

    this.stats = new FrameStats(900);
    this.adapter = new QualityAdapter(this);
    this._lastTime = performance.now();
    this._tmpV = new THREE.Vector3();
    this._tmpV2 = new THREE.Vector3();
    this._tmpV3 = new THREE.Vector3();
    this._riderYaw = 0;
    this._riderPos = { x: 0, y: 0, z: 0 };
    this._currentDpr = 1;
    this._needsRender = false;  // 遮罩不透明，无需渲染背景；开始骑行时才首帧
    this._idleSpinTimer = 0;

    this._initRenderer();
    this._initScene();
    // 世界延迟到点「开始骑行」时构建：遮罩不透明、不需要 3D，
    // 这样首屏（选画质 + 检测性能）几乎瞬开，切模式也不会卡。
    this.world = null;
    this._worldDirty = true;
    this._snapCamera();
    this._initUI();
    this._bindInput();
    this._initBenchStatus();

    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);

    estimateRefreshRate(36).then((hz) => {
      this.refreshHz = hz;
      this.adapter.reset(hz);
    }).catch(() => { this.refreshHz = 60; });
  }

  // ------------------------------------------------------------ 初始化
  _initRenderer() {
    const canvas = $('scene');
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.quality.antialias,
      powerPreference: 'high-performance',
      stencil: false,
      alpha: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // 写实关键：ACES 电影级色调映射
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this._applyDpr();
    this.renderer.shadowMap.enabled = this.quality.shadow;

    const gl = this.renderer.getContext();
    this.glInfo = {
      maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      webgl2: this.renderer.capabilities.isWebGL2,
      renderer: (() => {
        try {
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
        } catch { return ''; }
      })(),
    };
    const r = String(this.glInfo.renderer || '').toLowerCase();
    this.hardware.glRenderer = this.glInfo.renderer;
    this.hardware.discreteGpu = /(nvidia|geforce|rtx|gtx|radeon rx|rx [0-9]{3,4}|arc a[0-9])/.test(r);
    this.hardware.integrated = /(intel|uhd|iris|radeon\(tm\)|vega| 780m| 680m| 660m|apple m[123])/.test(r);

    window.addEventListener('resize', () => this._onResize());
  }

  _applyDpr() {
    const q = this.quality;
    const dpr = clamp(Math.min(window.devicePixelRatio || 1, q.dprCap), q.dprFloor, 4);
    this.setPixelRatio(dpr);
  }

  setPixelRatio(v) {
    const dpr = Math.min(window.devicePixelRatio || 1, Math.max(0.5, v));
    this._currentDpr = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.quality.fogColor);
    this.camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.3, CAMERA.far);
    this.camera.position.set(12, 12, 20);

    const sunDir = new THREE.Vector3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z).normalize();
    // 主方向光（唯一投影光源）
    this.sun = new THREE.DirectionalLight(0xfff0d8, 2.6);
    this.sun.position.copy(sunDir).multiplyScalar(160);
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // 天空补光（无阴影）
    this.hemi = new THREE.HemisphereLight(0xbfd9f2, 0x6b7050, 0.85);
    this.scene.add(this.hemi);

    this._applyShadowSettings();
  }

  _applyShadowSettings() {
    const q = this.quality;
    const s = this.sun;
    this.renderer.shadowMap.enabled = q.shadow;
    s.castShadow = q.shadow;
    if (!q.shadow) {
      if (s.shadow.map) { s.shadow.map.dispose(); s.shadow.map = null; }
      return;
    }
    s.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
    const d = q.shadowRadius;
    const cam = s.shadow.camera;
    cam.left = -d; cam.right = d; cam.top = d; cam.bottom = -d;
    cam.near = 1; cam.far = 460;
    cam.updateProjectionMatrix();
    s.shadow.bias = -0.0009;
    s.shadow.normalBias = 0.055;
    if (s.shadow.map) { s.shadow.map.dispose(); s.shadow.map = null; }
  }

  _initWorld() {
    if (this.world) {
      this.world.dispose();
      this.world = null;
    }
    this.world = new World(this.scene, this.renderer, this.modeKey);
    this._worldModeKey = this.modeKey;
    this._worldDirty = false;
    if (!this.rider) {
      this.rider = new Rider(this.quality);
      this.scene.add(this.rider.group);
    }
    this.rider.setShadowEnabled(this.quality.shadow);
    this._placeRider(this.lapT);
    this.adapter.reset(this.refreshHz);
  }

  /** 把相机瞬移到当前跟随位置 */
  _snapCamera() {
    const p = this._riderPos;
    this.camYaw = this._riderYaw + Math.PI + this.yawOffset;
    const h = Math.cos(this.pitch) * this.camDist;
    const v = Math.sin(this.pitch) * this.camDist;
    this.camera.position.set(
      p.x + Math.sin(this.camYaw) * h,
      p.y + 1.6 + v + 1.0,
      p.z + Math.cos(this.camYaw) * h
    );
    this.camera.lookAt(p.x, p.y + 1.6, p.z);
  }

  _initUI() {
    document.querySelectorAll('.mode').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.benchRunning) return;
        this.applyQuality(btn.dataset.mode, {});
      });
    });
    this._syncModeButtons();
    $('start-btn').addEventListener('click', () => this.startRide());
    $('bench-btn').addEventListener('click', () => this.runBenchmark());
    $('hud-mode').textContent = this.quality.label;

    // ---- 骑行浮层：速度滑块 + 暂停/继续 + 结束
    this.baseSpeed = RIDE_SPEED;
    this.paused = false;
    const range = $('speed-range');
    const val = $('speed-val');
    range.value = String(RIDE_SPEED);
    val.textContent = String(RIDE_SPEED);
    this.speed = RIDE_SPEED;
    range.addEventListener('input', () => {
      const v = Number(range.value);
      this.speed = v;
      val.textContent = String(v);
      // 拖到 0 视为停止前进（不算暂停，恢复时按新速度走）
      if (v === 0) this.paused = true;
      else if (this.paused && this._pausedBySlider) this.paused = false;
      this._pausedBySlider = v === 0;
      this._syncPauseBtn();
    });
    $('pause-btn').addEventListener('click', () => {
      if (this.speed <= 0 && !this.paused) return;
      this.paused = !this.paused;
      this._pausedBySlider = false;
      this._syncPauseBtn();
    });
    $('stop-btn').addEventListener('click', () => {
      if (!this.overlayOpen) this.finishLap();
    });

    // ---- 拍照
    this._photoBusy = false;
    this._photoLastAt = 0;
    const photoBtn = $('photo-btn');
    if (photoBtn) {
      // 提前告知照片去向，避免用户不知道存哪了
      if (isSameOriginIframe()) {
        photoBtn.title = '拍照并保存到图库文件管理器 OPFS/files/Pictures/';
      } else if (inIframe()) {
        photoBtn.title = '拍照并下载（跨源 iframe，无法写入图库）';
      } else {
        photoBtn.title = '拍照并下载到本地';
      }
      // 用 pointerup 而不是 click：click 在移动端可能因 300ms 延迟/触摸合成而
      // 重复触发一次，直接导致"点一下拍两张"。
      photoBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.takePhoto();
      });
    }
    const preview = $('shot-preview');
    preview.addEventListener('click', () => preview.classList.add('hidden'));
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !preview.classList.contains('hidden')) {
        preview.classList.add('hidden');
      }
    });
  }

  // ------------------------------------------------------------ 拍照
  /** 渲染一帧（同步完成，供截图用） */
  _renderSync() {
    if (!this.world) return;
    this._updateCamera(0.016);
    this.world.update(0.016, this.camera);
    this._updateSunShadow();
    this.renderer.render(this.scene, this.camera);
  }

  async takePhoto() {
    const btn = $('photo-btn');
    // 双重防抖：
    // 1) _photoBusy —— 同一时刻只允许一次
    // 2) 冷却时间 —— 双击 / 移动端 touch 合成的重复 click 会隔 ~200ms 再来一次，
    //    那时上一次的 await 已经结束、_photoBusy 已释放，就会连拍出两张。
    //    写 OPFS 往往只要几十毫秒，所以必须再加一道时间闸。
    const now = performance.now();
    if (this._photoBusy || now - (this._photoLastAt || 0) < 900) return;
    this._photoBusy = true;
    this._photoLastAt = now;
    btn.disabled = true;
    btn.textContent = '拍照中…';
    try {
      const canvas = this.renderer.domElement;
      const res = await capturePhoto(() => this._renderSync(), canvas);

      // 缩略图预览：用 capturePhoto 内部刚抓到的 dataURL（不能事后再 toDataURL，
      // 那时绘制缓冲已被合成清空，会得到空白图）
      $('shot-img').src = res.dataURL;
      $('shot-preview').classList.remove('hidden');

      if (res.mode === 'opfs') {
        const n = await listOPFSPhotos();
        this.notify(`已保存到图库 · ${res.dir}/${res.name}（共 ${n.length} 张）`);
      } else if (res.fallback) {
        this.notify(`图库不可用（${res.fallback}），已改为下载 ${res.filename}`);
      } else {
        this.notify(`已下载 ${res.filename}`);
      }
    } catch (err) {
      console.warn('photo failed', err);
      this.notify(`拍照失败：${(err && err.message) || err}`);
    } finally {
      this._photoBusy = false;
      btn.disabled = false;
      btn.textContent = '拍照';
    }
  }

  _syncPauseBtn() {
    const btn = $('pause-btn');
    if (!btn) return;
    btn.textContent = this.paused ? '继续' : '暂停';
  }

  _initBenchStatus() {
    if (this.benchResult) {
      this._renderBenchResult(this.benchResult, true);
      $('bench-btn').textContent = '重新检测性能';
    }
  }

  // ------------------------------------------------------------ 画质切换
  /**
   * 切画质。关键：遮罩期间「绝不重建世界」。
   * 重建世界 = 重新生成程序化贴图 + 重建全部几何 + 上传 GPU，耗时 0.5~1.5s，
   * 这就是"切换模式会卡一下"的唯一原因（遮罩本来就不渲染，不是渲染慢）。
   * 做法：遮罩期间只记下目标档位并标脏，等到点「开始骑行」时再一次性构建。
   */
  applyQuality(modeKey, opts = {}) {
    const { silent = false, temporary = false } = opts;
    const q = QUALITY[modeKey];
    if (!q) return;
    const sameMode = this.modeKey === modeKey && !!this.world;
    this.modeKey = modeKey;
    this.quality = q;

    // ---- 这些是"改个数值就生效"的廉价参数，立刻应用（不卡）
    this.scene.background.set(q.fogColor);
    this.renderer.shadowMap.enabled = q.shadow;
    this.hemi.intensity = q.shadow ? 0.85 : 1.1;
    this.renderer.toneMappingExposure = q.key === 'ultra' ? 1.08 : q.key === 'standard' ? 1.05 : 1.10;
    this._applyDpr();
    this._applyShadowSettings();

    if (this.scene.fog) {
      this.scene.fog.near = q.fogNear;
      this.scene.fog.far = q.fogFar;
      this.scene.fog.color.set(q.fogColor);
    }

    if (!sameMode && !temporary) {
      // 性能检测（temporary）只改运行时参数，不重建几何；
      // 骑行中切换必须立刻重建；遮罩期间则延后到点「开始骑行」。
      if (this.running) this._initWorld();
      else this._worldDirty = true;
    }

    this._syncModeButtons();
    $('hud-mode').textContent = q.label;
    if (!silent) {
      saveMode(modeKey);
      this.notify(`已切换到${q.label} · ${q.sub}`);
    }
    if (!temporary) this.adapter.reset(this.refreshHz);
  }

  _syncModeButtons() {
    document.querySelectorAll('.mode').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.mode === this.modeKey);
    });
  }

  notify(text) {
    const el = $('notice');
    el.textContent = text;
    el.classList.remove('hidden');
    this.noticeTimer = 3.2;
  }

  // ------------------------------------------------------------ 输入
  _bindInput() {
    const canvas = $('scene');
    canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      canvas.classList.add('dragging');
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging || !this.lastPointer) return;
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.yawOffset -= dx * CAMERA.dragSensitivity;
      this.pitch = clamp(this.pitch + dy * CAMERA.dragSensitivity, CAMERA.pitchMin, CAMERA.pitchMax);
    });
    const endDrag = () => {
      this.dragging = false;
      this.lastPointer = null;
      canvas.classList.remove('dragging');
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', endDrag);

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.camDist = clamp(this.camDist + e.deltaY * 0.012, CAMERA.minDistance, CAMERA.maxDistance);
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.overlayOpen) this.finishLap();
    });
  }

  _onResize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this._needsRender = true;
  }

  // ------------------------------------------------------------ 骑行
  startRide() {
    const needBuild = this._worldDirty || !this.world;
    if (needBuild) {
      // 构建世界要 0.5~1.5s。先把遮罩切成"正在生成场景"，让这一帧先画出来，
      // 再在下一帧做重活 —— 否则玩家点下去是"瞬间黑一下然后才动"。
      $('overlay-sub').textContent = '正在生成场景…';
      this._worldDirty = false;
      const build = () => {
        this._initWorld();
        this._beginRide();
      };
      if (this.world) build();               // 已有世界（只是档位变了）：直接重建
      else requestAnimationFrame(() => requestAnimationFrame(build));
      return;
    }
    this._beginRide();
  }

  /** 真正的开骑逻辑（世界已就绪） */
  _beginRide() {
    this.lapT = 0;
    this.running = true;
    this.overlayOpen = false;
    this._placeRider(0);
    this.yawOffset = 0;
    this.pitch = CAMERA.defaultPitch;
    this.camDist = CAMERA.distance;
    this._snapCamera();
    $('overlay').classList.add('hidden');
    $('overlay-sub').textContent = '选择画质模式，开始一段环线骑行';
    // 重置速度与暂停状态，显示骑行浮层
    this.paused = false;
    this._pausedBySlider = false;
    if (this.speed <= 0) {
      this.speed = RIDE_SPEED;
      $('speed-range').value = String(RIDE_SPEED);
      $('speed-val').textContent = String(RIDE_SPEED);
    }
    this._syncPauseBtn();
    $('ride-panel').classList.remove('hidden');
    this.adapter.reset(this.refreshHz);
    this.stats.reset();
  }

  finishLap() {
    this.running = false;
    this.overlayOpen = true;
    this.paused = false;
    $('ride-panel').classList.add('hidden');
    // 遮罩不透明且不渲染 3D：这里不再补帧（省掉一圈结束时的 GPU 开销）
    $('overlay').classList.remove('hidden');
    $('overlay-sub').textContent = '一圈骑完啦 · 慢慢骑，处处都是风景';
    this._syncModeButtons();
    saveMode(this.modeKey);
  }

  _placeRider(t) {
    const p = routePointAt(t, this._tmpV);
    const tan = routeTangentAt(t, this._tmpV2);
    const deck = deckHeightAt(t);
    // 路面网格顶面 ≈ deck + 0.10（buildRoadChunks 里 yTop 至少抬 0.10），
    // 再加模型最低点偏移，让轮胎正好压地：不悬空、不穿地
    const surfaceY = deck + 0.10;
    const y = surfaceY + (this.rider ? this.rider.groundOffset : 0.058);

    const ahead = routePointAt(t + 0.0035, this._tmpV3);
    const aheadY = deckHeightAt(t + 0.0035);
    const horiz = Math.hypot(ahead.x - p.x, ahead.z - p.z) || 1;
    const slope = Math.atan2(aheadY - deck, horiz);
    const yaw = Math.atan2(tan.x, tan.z);

    this.rider.group.position.set(p.x, y, p.z);
    this.rider.group.rotation.order = 'YXZ';
    this.rider.group.rotation.set(-slope * 0.8, yaw, 0);
    this._riderYaw = yaw;
    this._riderPos = { x: p.x, y, z: p.z };
    void ahead;
  }

  // ------------------------------------------------------------ 主循环
  _loop(now) {
    requestAnimationFrame(this._loop);
    const dtRaw = (now - this._lastTime) / 1000;
    this._lastTime = now;
    const dt = Math.min(0.05, Math.max(0.0001, dtRaw));

    if (this.noticeTimer > 0) {
      this.noticeTimer -= dt;
      if (this.noticeTimer <= 0) $('notice').classList.add('hidden');
    }

    // ---- 遮罩期间不渲染 3D（不让 GPU 空转，切模式也不卡）
    if (!this.running) {
      // 性能检测例外：必须在遮罩期间真实出帧，否则测到的是"空转 60fps"，
      // 检测结果会虚高。
      if (this.benchRunning && this.world) {
        this.stats.push({ dt: dtRaw * 1000, t: now });
        this._updateCamera(dt);
        this.world.update(dt, this.camera);
        this._updateSunShadow();
        this.renderer.render(this.scene, this.camera);
        return;
      }
      // 遮罩期间：完全不渲染 3D，GPU 占用为 0。
      // 世界尚未构建时什么都不做 —— 不构建、不渲染。
      if (this._needsRender && this.world) {
        this._needsRender = false;
        this._updateCamera(1.0);
        this.world.update(0.016, this.camera);
        this._updateSunShadow();
        this.renderer.render(this.scene, this.camera);
      }
      return;
    }

    // 骑行已开始但世界还没构建 / 档位对不上（点开始时已构建，这里兜底）
    if (!this.world || this._worldModeKey !== this.modeKey) {
      this._initWorld();
    }

    this.stats.push({ dt: dtRaw * 1000, t: now });

    // 暂停：骑行距离不推进，但相机仍可自由旋转观察
    if (this.paused) {
      this._updateCamera(dt);
      this.world.update(dt, this.camera);
      this._updateSunShadow();
      this.renderer.render(this.scene, this.camera);
      this.hudTimer += dt;
      if (this.hudTimer >= 0.5) { this.hudTimer = 0; this._updateHud(); }
      return;
    }

    this.lapT += (this.speed * dt) / ROUTE_LENGTH;
    if (this.lapT >= LAP_LENGTH_TOLERANCE) {
      this.lapT = 0;
      this._placeRider(0);
      this._updateCamera(1.0);
      this._updateSunShadow();
      this.renderer.render(this.scene, this.camera);
      this.finishLap();
      return;
    } else {
      this._placeRider(this.lapT);
      this.rider.update(dt, this.speed);
    }

    this._updateCamera(dt);
    this.world.update(dt, this.camera);
    this._updateSunShadow();

    this.renderer.render(this.scene, this.camera);

    this.adapter.update(this.stats.avgFps, dt);

    this.hudTimer += dt;
    if (this.hudTimer >= 0.5) {
      this.hudTimer = 0;
      this._updateHud();
    }
  }

  /** 阴影相机跟着骑手走，保证阴影贴图分辨率全用在近处 */
  _updateSunShadow() {
    if (!this.quality.shadow) return;
    const rp = this._riderPos;
    const sunDir = this._shadowSunDir ||
      (this._shadowSunDir = new THREE.Vector3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z).normalize());
    this.sun.position.set(rp.x + sunDir.x * 150, rp.y + sunDir.y * 150, rp.z + sunDir.z * 150);
    this.sun.target.position.set(rp.x, rp.y, rp.z);
    this.sun.target.updateMatrixWorld();
  }

  _updateCamera(dt) {
    const rp = this._riderPos;

    if (this.dragging) {
      this._idleSince = 0;
    } else {
      this._idleSince = (this._idleSince || 0) + dt;
      if (this.running && this._idleSince > 3.0) {
        this.yawOffset += (0 - this.yawOffset) * Math.min(1, dt * 0.9);
      }
    }

    const targetYaw = this._riderYaw + Math.PI + this.yawOffset;
    if (!this.overlayOpen) {
      const diff = ((targetYaw - this.camYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      this.camYaw += diff * Math.min(1, dt * 4.0);
    }

    const h = Math.cos(this.pitch) * this.camDist;
    const v = Math.sin(this.pitch) * this.camDist;
    const cx = rp.x + Math.sin(this.camYaw) * h;
    const cz = rp.z + Math.cos(this.camYaw) * h;
    const targetY = rp.y + 1.6;

    const cam = this.camera;
    const k = 1 - Math.pow(0.0015, dt);
    cam.position.x += (cx - cam.position.x) * k;
    cam.position.y += (targetY + v + 1.0 - cam.position.y) * k;
    cam.position.z += (cz - cam.position.z) * k;
    cam.lookAt(rp.x, targetY, rp.z);

    const gy = terrainHeight(cam.position.x, cam.position.z) + 1.0;
    if (cam.position.y < gy) cam.position.y = gy;
  }

  _updateHud() {
    $('hud-fps').textContent = String(Math.round(this.stats.avgFps));
    $('hud-progress').textContent = Math.round(Math.min(1, this.lapT) * 100) + '%';
    const info = this.renderer.info.render;
    $('hud-stats').textContent = `${info.calls} / ${(info.triangles / 1000).toFixed(0)}k`;
    $('hud-zone').textContent = zoneLabelAt(this.lapT) || '-';
    $('hud-mode').textContent = `${this.quality.label} ${this._currentDpr.toFixed(2)}x`;
  }

  // ------------------------------------------------------------ 性能检测
  enterBenchProfile() {
    this._benchSavedMode = this.modeKey;
    this.applyQuality(BENCH_PROFILE, { silent: true, temporary: true });
  }

  exitBenchProfile() {
    const m = this._benchSavedMode || DEFAULT_MODE;
    this._benchSavedMode = null;
    this.applyQuality(m, { silent: true, temporary: true });
    this.adapter.reset(this.refreshHz);
  }

  async runBenchmark() {
    if (this.benchRunning) return;
    this.benchRunning = true;
    const btn = $('bench-btn');
    const out = $('bench-result');
    btn.disabled = true;
    btn.textContent = '检测中…';
    out.textContent = '正在采样真实渲染帧率（约 2 秒）…';

    try {
      if (!this.refreshHz) this.refreshHz = await estimateRefreshRate(36);
      // 检测要真实渲染：遮罩期间也必须先把世界建起来（只建这一次）
      if (!this.world) this._initWorld();
      const res = await benchmark(this, this.refreshHz);
      res.hardware = this.hardware;
      res.glRenderer = this.glInfo.renderer;
      this.benchResult = res;
      saveBench(res);
      this.applyQuality(res.recommend, { silent: true });
      this._renderBenchResult(res, false);
      saveMode(res.recommend);
    } catch (err) {
      console.warn('benchmark failed', err);
      out.textContent = '检测失败，已保持当前模式（可手动选择）';
    } finally {
      this.benchRunning = false;
      btn.disabled = false;
      btn.textContent = '重新检测性能';
    }
  }

  _renderBenchResult(res, cached) {
    const out = $('bench-result');
    const fps = Math.round(res.avgFps);
    const pct = Math.round(res.ratio * 100);
    const label = modeLabel(res.recommend);
    const sub = QUALITY[res.recommend]?.sub || '';
    const cacheNote = cached ? '（本次会话缓存，可再次点击重新检测）' : '';
    out.innerHTML =
      `检测结果：${res.refreshHz}Hz 屏幕下约 <b>${fps} FPS</b>，达成率 <b>${pct}%</b>，已为你选择 <b>${label}</b>（${sub}）` +
      (res.note ? `<br>${res.note}` : '') +
      (cacheNote ? `<br>${cacheNote}` : '');
  }
}

// ---------------------------------------------------------------- 辅助
function detectHardware() {
  const ua = navigator.userAgent || '';
  const mobile = /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua) ||
    (navigator.maxTouchPoints > 1 && window.innerWidth < 1100);
  return {
    cores: navigator.hardwareConcurrency || undefined,
    memory: navigator.deviceMemory || undefined,
    mobile,
    touch: navigator.maxTouchPoints > 0,
    discreteGpu: false,
    integrated: false,
    glRenderer: '',
  };
}

// ---------------- 会话状态：只存在内存里，不写 localStorage / sessionStorage
const mem = { mode: null, bench: null };

function saveMode(key) { mem.mode = key; }
function loadMode() { return mem.mode; }
function saveBench(res) {
  mem.bench = {
    avgFps: res.avgFps, p95Ms: res.p95Ms, ratio: res.ratio,
    refreshHz: res.refreshHz, recommend: res.recommend, note: res.note,
  };
}
function loadBench() {
  const d = mem.bench;
  return d && typeof d.avgFps === 'number' ? d : null;
}

// ---------------------------------------------------------------- 启动
const app = new App();
window.__app = app;
setTimeout(() => {
  const el = $('loading');
  if (el) { el.classList.add('hidden'); setTimeout(() => el.remove(), 400); }
}, 120);
