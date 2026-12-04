// 主程序：渲染器 / 场景 / 相机 / 骑行循环 / UI / 检测 / 自适应画质
import * as THREE from 'three';
import {
  DPR_AXIS, VIEW_AXIS, DETAIL_AXIS, LIGHT_AXIS,
  DEFAULT_SETTINGS, composeQuality,
  LADDER, ladderIndex, ladderSettings, adaptiveStep,
  CAMERA, RIDE_SPEED, SUN_DIR, WATER_LEVEL,
} from './config.js';
import { skyParamsAt, formatHour, phaseName, DEFAULT_HOUR, HOURS_PER_SECOND } from './sky.js';
import { World } from './world.js';
import { buildTextureSetAsync } from './textures.js';
import { Rider } from './actor.js';
import { routePointAt, routeTangentAt, deckHeightAt, zoneLabelAt, terrainHeight, ROUTE_LENGTH } from './track.js';
import { estimateRefreshRate, FrameStats, QualityAdapter, benchmark } from './perf.js';
import { capturePhoto, inIframe, isSameOriginIframe } from './photo.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
/** 让出主线程一帧，让浏览器处理输入/绘制，避免长时间占用被判「无响应」 */
const yieldToUI = () => new Promise((r) => setTimeout(r, 0));

class App {
  constructor() {
    // 四轴设置（会话内保存在内存，不落 localStorage）
    this.settings = loadSettings() || { ...DEFAULT_SETTINGS };
    this.quality = composeQuality(this.settings);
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

    // ---- 时间系统
    this.hour = DEFAULT_HOUR;   // 当前时刻（0~24）
    this.timeAuto = false;      // 是否自动流逝
    this._skyApplied = false;   // 是否已经应用过天空（避免首次多余计算）
    this._lastTimeUiHour = -1;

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
    // 主方向光（唯一投影光源）。方向/颜色/强度都由时间系统每帧驱动。
    this.sun = new THREE.DirectionalLight(0xfff0d8, 2.6);
    this.sun.position.copy(sunDir).multiplyScalar(160);
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // 天空补光（无阴影），颜色强度同样由时间系统驱动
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

  // ------------------------------------------------------------ 时间
  /**
   * 按当前 this.hour 应用天空与光照。
   * 每帧调用也极便宜：只写几个颜色/uniform，没有任何贴图重生成。
   */
  _applyTimeOfDay() {
    const p = skyParamsAt(this.hour);

    // 方向光（白天太阳 / 夜里月亮，切换是平滑插值的）
    this.sun.color.copy(p.lightColor);
    this.sun.intensity = p.lightIntensity;
    this._lightDir = this._lightDir || new THREE.Vector3();
    this._lightDir.copy(p.lightDir);

    // 半球光
    this.hemi.color.copy(p.hemiSky);
    this.hemi.groundColor.copy(p.hemiGround);
    this.hemi.intensity = p.hemiIntensity;

    // 曝光（不同时段微调，避免夜里过曝 / 正午发灰）
    this.renderer.toneMappingExposure = p.exposure;

    // 世界侧：天空着色器 uniform、雾色、水面反射强度
    if (this.world) this.world.applySky(p);

    // 记录夜晚权重，供每帧的路灯光源池使用
    this._lastNight = p.night;
    // 时间被手动跳变时立即重算一次路灯（不等每帧节流）
    if (this.world) this.world.updateLampLights(p.night, this.camera.position);
    this._lampLightsOn = p.night >= 0.05;
    this._lampLastPos = this._lampLastPos || new THREE.Vector3();
    this._lampLastPos.copy(this.camera.position);
    this._lampTimer = 0;

    /* 夜间自动关阴影。
       太阳落山后方向光强度只剩 ~0.3，投出来的阴影几乎看不见，
       但 shadow map 仍在每帧渲染整批投影物体 —— 「120Hz + 黑夜 + 满配」
       烧 GPU 的头号元凶就是这个。
       夜晚权重 > 0.7（基本全黑）时关掉阴影，回到白天再自动打开。 */
    const wantShadow = this.quality.shadow && p.night < 0.7;
    if (this.renderer.shadowMap.enabled !== wantShadow) {
      this.renderer.shadowMap.enabled = wantShadow;
      if (this.sun) this.sun.castShadow = wantShadow;
      // 关闭时释放 shadow map 占用的显存
      if (!wantShadow && this.sun && this.sun.shadow.map) {
        this.sun.shadow.map.dispose();
        this.sun.shadow.map = null;
      }
    }

    this._skyApplied = true;
  }

  /** 设置时刻（会立即应用），自动归一到 0~24 */
  setHour(h) {
    this.hour = ((h % 24) + 24) % 24;
    this._applyTimeOfDay();
    this._syncTimeUi();
    this._needsRender = true;
  }

  /** 同步时间滑块/文字/自动按钮的显示 */
  _syncTimeUi() {
    const range = $('time-range');
    const val = $('time-val');
    const btn = $('time-auto-btn');
    if (range) range.value = String(this.hour);
    if (val) val.textContent = formatHour(this.hour);
    if (btn) {
      btn.classList.toggle('on', this.timeAuto);
      btn.textContent = this.timeAuto ? '自动中' : '自动';
      btn.title = this.timeAuto
        ? '时间正在自动流逝，点击暂停'
        : '点击后时间自动流逝';
    }
    const phase = $('time-phase');
    if (phase) phase.textContent = phaseName(this.hour);
    this._lastTimeUiHour = this.hour;
  }

  /**
   * 异步分片构建世界：贴图逐张生成、场景逐块构建，每步之间让出主线程。
   * 这是解决「点开始骑行 / 结束后重开 / 检测性能」时页面假死的关键 ——
   * 原来同步构建标准配置要 2.4s、精致 3.7s，浏览器直接判定无响应。
   * @param {(stage:string, done:number, total:number)=>void} onProgress
   */
  async _buildWorldAsync(onProgress) {
    if (this.world) {
      this.world.dispose();
      this.world = null;
    }
    const q = this.quality;
    const report = onProgress || (() => {});

    // ---- 阶段 1：贴图（约占一半耗时，18 张逐张来）
    // 贴图缓存按「精细度」复用：换视野/光影不必重新生成贴图。
    const texKey = q.texKey || q.key;
    let tex = this._texCache && this._texCache.get(texKey);
    if (!tex) {
      tex = await buildTextureSetAsync(q, (done, total, name) => {
        report(`生成贴图 ${name}`, done, total);
      });
      this._texCache = this._texCache || new Map();
      this._texCache.set(texKey, tex);
    } else {
      report('复用缓存贴图', 1, 1);
      await yieldToUI();
    }

    // ---- 阶段 2：场景（分 11 块）
    q.__tex = tex;
    const world = new World(this.scene, this.renderer, q, { defer: true });
    this.world = world;
    this._worldModeKey = this._qualitySignature();
    this._worldDirty = false;

    if (!this.rider) {
      this.rider = new Rider(this.quality);
      this.scene.add(this.rider.group);
    }
    this.rider.setShadowEnabled(this.quality.riderShadow);
    this._syncHeadlight();

    await world.buildAsync((done, total, label) => {
      report(`构建场景 ${label}`, done, total);
    });
    world.finish();
    delete q.__tex;

    this._placeRider(this.lapT);
    this.adapter.reset(this.refreshHz);
    this._applyTimeOfDay();
  }

  /** 影响「是否需要重建世界」的设置签名（画质/视野/精细度/光影任一变化都要重建） */
  _qualitySignature() {
    const s = this.settings;
    return `${s.dpr}|${s.view}|${s.detail}|${s.light}`;
  }

  /**
   * 车灯的真实光源是否应该存在。完全由「光影」轴决定。
   *
   * SpotLight 一旦加进场景，NUM_SPOT_LIGHTS 就固定下来，所有受光材质
   * 每个像素都要多跑一次聚光灯循环。所以光影=关时必须把它从场景里彻底摘掉，
   * 而不是 visible=false（那样 shader 循环次数不变，等于白付钱）。
   */
  _syncHeadlight() {
    if (!this.rider) return;
    const wantReal = !!this.quality.shadow;
    if (wantReal && !this.rider.headlight) {
      this.rider.attachHeadlight(this.scene);
    } else if (!wantReal && this.rider.headlight) {
      this.rider.detachHeadlight(this.scene);
    }
    this._headlightReal = wantReal;
  }

  /** 把相机瞬移到当前跟随位置 */
  _snapCamera() {
    const p = this._riderPos;
    this.camYaw = this._riderYaw + Math.PI + this.yawOffset;
    const h = Math.cos(this.pitch) * this.camDist;
    const v = Math.sin(this.pitch) * this.camDist;
    const cx = p.x + Math.sin(this.camYaw) * h;
    const cz = p.z + Math.cos(this.camYaw) * h;
    const targetY = p.y + 1.6;
    // 与 _updateCamera 用同一套地板规则，避免瞬移瞬间穿到地下
    let cy = targetY + v + 1.0;
    const groundY = Math.max(
      terrainHeight(cx, cz),
      WATER_LEVEL,
      deckHeightAt(this.lapT) - 0.15
    );
    if (cy < groundY + 0.9) cy = groundY + 0.9;
    this.camera.position.set(cx, cy, cz);
    this.camera.lookAt(p.x, targetY, p.z);
  }

  _initUI() {
    // ---- 四轴设置按钮
    document.querySelectorAll('.set-row').forEach((row) => {
      const axis = row.dataset.axis;
      row.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (this.benchRunning) return;
          this.applySettings({ [axis]: btn.dataset.value });
        });
      });
    });
    this._syncSettingButtons();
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

    // ---- 时间滑块 + 自动流逝开关
    const timeRange = $('time-range');
    const timeAutoBtn = $('time-auto-btn');
    if (timeRange) {
      timeRange.value = String(this.hour);
      timeRange.addEventListener('input', () => {
        const v = Number(timeRange.value);
        // 手动拖动 = 放弃自动流逝，避免刚放下就被冲走
        if (this.timeAuto) {
          this.timeAuto = false;
          this._syncTimeUi();
        }
        this.setHour(v);
      });
    }
    if (timeAutoBtn) {
      timeAutoBtn.addEventListener('click', () => {
        this.timeAuto = !this.timeAuto;
        this._syncTimeUi();
        this._needsRender = true;
      });
    }
    this._syncTimeUi();
    this._applyTimeOfDay();

    // ---- 拍照（拍完只弹提示，不显示全屏预览）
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
      photoBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.takePhoto();
      });
    }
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

      // 拍完不显示全屏预览，只弹一条提示
      if (res.mode === 'opfs') {
        this.notify('已保存到图库');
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
   * 应用四轴设置。
   * 廉价参数（曝光/DPR/阴影开关/雾）立刻生效；需要重建几何的（视野/精细度）
   * 在遮罩期间只标脏，等点「开始骑行」时再异步分片构建。
   */
  applySettings(next, opts = {}) {
    const { silent = false, temporary = false } = opts;
    const prevSig = this._qualitySignature();
    this.settings = { ...this.settings, ...next };
    const q = composeQuality(this.settings);
    this.quality = q;
    const sig = this._qualitySignature();

    // ---- 廉价参数立刻应用
    this.scene.background.set(q.fogColor);
    this.renderer.shadowMap.enabled = q.shadow;
    this.hemi.intensity = q.shadow ? 0.85 : 1.12;
    this.renderer.toneMappingExposure = q.exposure;
    this._applyDpr();
    this._applyShadowSettings();

    if (this.scene.fog) {
      this.scene.fog.near = q.fogNear;
      this.scene.fog.far = q.fogFar;
      this.scene.fog.color.set(q.fogColor);
    }
    // 骑手投影跟随光影轴
    if (this.rider) this.rider.setShadowEnabled(q.riderShadow);
    // 车灯的真实光源同样跟随光影轴（关时彻底移出场景，省掉聚光灯 shader 循环）
    this._syncHeadlight();

    if (sig !== prevSig && !temporary) {
      if (this.running) this._rebuildInRide();
      else this._worldDirty = true;
    }

    this._syncSettingButtons();
    $('hud-mode').textContent = q.label;
    if (!silent) saveSettings(this.settings);
    if (!temporary) this.adapter.reset(this.refreshHz);
  }

  /** 骑行中改设置：异步重建（带提示，不阻塞主线程） */
  async _rebuildInRide() {
    if (this._rebuilding) return;
    this._rebuilding = true;
    this.notify('正在按新画质重建场景…');
    this.running = false;   // 暂停渲染循环，等构建完再恢复
    try {
      await this._buildWorldAsync();
    } finally {
      this.running = true;
      this._rebuilding = false;
      this.notify('画质已更新');
    }
  }

  _syncSettingButtons() {
    document.querySelectorAll('.set-row').forEach((row) => {
      const axis = row.dataset.axis;
      const val = this.settings[axis];
      row.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('selected', btn.dataset.value === val);
      });
    });
    const sum = $('set-summary');
    if (sum) sum.textContent = this.quality.label;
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

    /* 统一用 Pointer Events 处理拖动 + 双指缩放。
       旧版只有 wheel 事件做缩放，移动端没有滚轮 —— 手机上完全没法缩放。
       这里用「活跃指针表」实现：
         - 1 指：拖动旋转视角
         - 2 指：捏合缩放（同时用两指中点位移做轻微平移补偿）
       pointer 事件天然同时覆盖鼠标/触摸/触控笔，一套代码全平台。 */
    const active = new Map();     // pointerId -> {x, y}
    let pinchStartDist = 0;
    let pinchStartCamDist = this.camDist;

    const pinchInfo = () => {
      const pts = [...active.values()];
      if (pts.length < 2) return null;
      const dx = pts[0].x - pts[1].x;
      const dy = pts[0].y - pts[1].y;
      return { d: Math.hypot(dx, dy), mx: (pts[0].x + pts[1].x) / 2, my: (pts[0].y + pts[1].y) / 2 };
    };

    canvas.addEventListener('pointerdown', (e) => {
      active.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      if (active.size === 1) {
        this.dragging = true;
        this.lastPointer = { x: e.clientX, y: e.clientY };
        canvas.classList.add('dragging');
      } else if (active.size === 2) {
        // 进入双指模式：停掉单指拖动，避免捏合时视角乱转
        this.dragging = false;
        this.lastPointer = null;
        const p = pinchInfo();
        if (p) { pinchStartDist = p.d; pinchStartCamDist = this.camDist; }
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!active.has(e.pointerId)) return;
      active.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // ---- 双指捏合缩放
      if (active.size >= 2) {
        const p = pinchInfo();
        if (!p || pinchStartDist < 8) return;
        // 手指张开 = 拉近（camDist 变小），比例做阻尼避免过于灵敏
        const ratio = p.d / pinchStartDist;
        this.camDist = clamp(
          pinchStartCamDist / Math.pow(ratio, 1.15),
          CAMERA.minDistance, CAMERA.maxDistance
        );
        return;
      }

      // ---- 单指/鼠标拖动旋转
      if (!this.dragging || !this.lastPointer) return;
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.yawOffset -= dx * CAMERA.dragSensitivity;
      this.pitch = clamp(this.pitch + dy * CAMERA.dragSensitivity, CAMERA.pitchMin, CAMERA.pitchMax);
    });

    const endDrag = (e) => {
      active.delete(e.pointerId);
      if (active.size === 0) {
        this.dragging = false;
        this.lastPointer = null;
        canvas.classList.remove('dragging');
      } else if (active.size === 1) {
        // 双指松开一指：回到单指拖动，并重设基准点防跳
        const rest = [...active.values()][0];
        this.dragging = true;
        this.lastPointer = { x: rest.x, y: rest.y };
      }
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', (e) => {
      // 鼠标移出画布要结束拖动；触摸在触屏上 pointerleave 只在抬起时触发，
      // 但为了保险也走同一套收尾逻辑（否则可能留下 dragging=true 的僵状态）
      endDrag(e);
    });

    // 桌面滚轮缩放（保留）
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
  /** 点「开始骑行」。世界没建/设置变了就异步分片构建，全程不阻塞主线程。 */
  async startRide() {
    if (this._starting) return;
    const needBuild = this._worldDirty || !this.world
      || this._worldModeKey !== this._qualitySignature();
    if (!needBuild) { this._beginRide(); return; }

    this._starting = true;
    const btn = $('start-btn');
    const sub = $('overlay-sub');
    if (btn) { btn.disabled = true; btn.textContent = '正在生成场景…'; }
    if (sub) sub.textContent = '正在生成场景…';

    try {
      await this._buildWorldAsync((stage, done, total) => {
        if (!sub) return;
        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
        sub.textContent = `${stage}… ${pct}%`;
      });
      this._beginRide();
    } catch (err) {
      console.error('[startRide] build failed', err);
      if (sub) sub.textContent = '场景生成失败，请刷新重试';
    } finally {
      this._starting = false;
      if (btn) { btn.disabled = false; btn.textContent = '开始骑行'; }
    }
  }

  /** 真正的开骑逻辑（世界已就绪） */
  _beginRide() {
    this.lapT = 0;
    this._laps = 0;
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
    // 遮罩不透明且不渲染 3D：这里不再补帧（省掉结束时的 GPU 开销）
    $('overlay').classList.remove('hidden');
    const laps = this._laps || 0;
    $('overlay-sub').textContent = laps > 0
      ? `骑了 ${laps} 圈 · 慢慢骑，处处都是风景`
      : '慢慢骑，处处都是风景';
    this._syncSettingButtons();
    saveSettings(this.settings);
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
        this._updateLampLights(dt);
        this._updateHeadlight();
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
        this._updateLampLights(0.016);
        this._updateHeadlight();
        this._updateSunShadow();
        this.renderer.render(this.scene, this.camera);
      }
      return;
    }

    // 世界不存在（异步构建中）就跳过本帧，等构建完再画
    if (!this.world) return;

    this.stats.push({ dt: dtRaw * 1000, t: now });

    // 暂停：骑行距离不推进，但相机仍可自由旋转观察
    if (this.paused) {
      this._advanceTime(dt);   // 暂停骑行时时间照样流逝
      this._updateCamera(dt);
      this.world.update(dt, this.camera);
      this._updateLampLights(dt);
      this._updateHeadlight();
      this._updateSunShadow();
      this.renderer.render(this.scene, this.camera);
      this.hudTimer += dt;
      if (this.hudTimer >= 0.5) { this.hudTimer = 0; this._updateHud(); }
      return;
    }

    this.lapT += (this.speed * dt) / ROUTE_LENGTH;
    /* 环线骑行：跑完整圈不结束、不停下来，直接绕回起点继续骑。
       只有「结束」按钮和 ESC 才会结束骑行 —— 骑车过程不该被打断。 */
    if (this.lapT >= 1) {
      this.lapT -= 1;
      this._laps = (this._laps || 0) + 1;
      this._updateHud();      // 圈数变了，立刻刷新进度显示
    }
    this._placeRider(this.lapT);
    this.rider.update(dt, this.speed);
    this._advanceTime(dt);   // 时间自动流逝（逐帧平滑推进）

    this._updateCamera(dt);
    this.world.update(dt, this.camera);
    this._updateLampLights(dt);
    this._updateHeadlight();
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
    // 用时间系统算出的光源方向（白天太阳 / 夜里月亮），不再是固定常量
    const sunDir = this._lightDir || new THREE.Vector3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z).normalize();
    this.sun.position.set(rp.x + sunDir.x * 150, rp.y + sunDir.y * 150, rp.z + sunDir.z * 150);
    this.sun.target.position.set(rp.x, rp.y, rp.z);
    this.sun.target.updateMatrixWorld();
  }

  /** 推进时间流逝（只在自动模式且骑行中调用） */
  _advanceTime(dt) {
    if (!this.timeAuto) return;
    this.hour = (this.hour + dt * HOURS_PER_SECOND) % 24;
    this._applyTimeOfDay();
    // UI 只在“分钟”变化时更新，避免每帧写 DOM
    if (Math.abs(this.hour - this._lastTimeUiHour) > 0.016 || this.hour < this._lastTimeUiHour) {
      this._syncTimeUi();
    }
  }

  /**
   * 夜间路灯的点光源池要跟着相机走（骑到哪照亮哪）。
   * 每帧调用的代价是「扫一遍灯头找最近的 N 盏」，灯头只有几十个，可忽略；
   * 但仍做一点节流：相机几乎没动就不重新分配。
   */
  _updateLampLights(dt) {
    if (!this.world || !this.world.updateLampLights) return;
    const night = this._lastNight || 0;
    if (night < 0.05) {
      // 白天彻底关掉，省掉每帧计算
      if (this._lampLightsOn !== false) {
        this.world.updateLampLights(0, this.camera.position);
        this._lampLightsOn = false;
      }
      return;
    }
    this._lampLightsOn = true;
    this._lampTimer = (this._lampTimer || 0) + dt;
    const moved = this._lampLastPos
      ? this._lampLastPos.distanceToSquared(this.camera.position) > 25   // 移动 >5m 才重算
      : true;
    if (!moved && this._lampTimer < 0.5) return;
    this._lampTimer = 0;
    this._lampLastPos = this._lampLastPos || new THREE.Vector3();
    this._lampLastPos.copy(this.camera.position);
    this.world.updateLampLights(night, this.camera.position);
  }

  /**
   * 每帧更新车灯（灯面发光 / 光锥 / 真实聚光灯）。
   * 骑行、暂停、检测三种状态下都要调用 —— 否则灯会在暂停时"灭掉"。
   */
  _updateHeadlight() {
    if (!this.rider || !this.rider.setHeadlight) return;
    this.rider.setHeadlight(
      this._lastNight || 0,
      !!this._headlightReal,
      this._riderPos,
      this._riderYaw
    );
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

    /* ---- 绝不钻到地面以下 ----
       用「地形 / 水面 / 当前所在路面」三者的最高值当硬地板：
         - terrainHeight：普通地形
         - WATER_LEVEL  ：湖与海的水面（桥段地形被刻意压到水下，
                          只看地形会让相机掉进桥底往上仰）
         - deckHeightAt ：所在路面的标高（桥面比下方地形高好几米）
       再加 0.9m 让镜头离地而不是贴地。
       必须在算 lookAt 之前钳制 —— 下面要用最终相机高度反算抬头角。 */
    const groundY = Math.max(
      terrainHeight(cam.position.x, cam.position.z),
      WATER_LEVEL,
      deckHeightAt(this.lapT) - 0.15
    );
    const floor = groundY + 0.9;
    if (cam.position.y < floor) cam.position.y = floor;

    /* ---- 抬头看天空（带硬性角度上限）----
       pitch 为负 = 用户把相机往下拉。相机被地板顶住后不能再降，
       于是把这段行程转成「视线扬起」：往下拖 = 抬头看天。

       上限必须用**最终相机高度**反算，不能用理想高度 ——
       相机被地板抬高后，同样的 lift 对应的仰角会更大，
       之前就是这里没算准，最低角能抬到 38°、画面只剩天空。
       现在严格限制在 32°：能看到云、日落和远山，骑手也仍在画面里。 */
    const MAX_LOOK_UP = 0.56;   // 约 32°
    const horiz = Math.max(2.0, Math.hypot(cam.position.x - rp.x, cam.position.z - rp.z));
    const liftWant = Math.max(0, -this.pitch) * this.camDist * 1.15;
    const lookYCeil = cam.position.y + horiz * Math.tan(MAX_LOOK_UP);
    const lookY = Math.min(targetY + liftWant, Math.max(targetY, lookYCeil));
    cam.lookAt(rp.x, lookY, rp.z);
  }

  _updateHud() {
    $('hud-fps').textContent = String(Math.round(this.stats.avgFps));
    /* 进度：现在骑行不再在一圈后结束，所以「本圈百分比」会反复归零、
       看不出骑了多远。改成显示「第 N 圈 · 本圈百分比」更直观。 */
    const laps = this._laps || 0;
    const pct = Math.round(Math.min(1, this.lapT) * 100);
    $('hud-progress').textContent = laps > 0 ? `${laps}圈+${pct}%` : `${pct}%`;
    const info = this.renderer.info.render;
    $('hud-stats').textContent = `${info.calls} / ${(info.triangles / 1000).toFixed(0)}k`;
    $('hud-zone').textContent = zoneLabelAt(this.lapT) || '-';
    // HUD 只显示紧凑摘要，完整四轴组合在主页与 title 里
    $('hud-mode').textContent = `${this.quality.label.split(' · ').pop()} ${this._currentDpr.toFixed(2)}x`;
    const hudTime = $('hud-time');
    if (hudTime) hudTime.textContent = `${formatHour(this.hour)} ${phaseName(this.hour)}`;
  }

  // ------------------------------------------------------------ 性能检测
  /**
   * 检测性能并自动调到合适档位。
   *
   * 完全不切「固定基准」——直接在你当前画质下实测帧率，
   * 再按结果在档位阶梯上逐步试探：
   *   没跑满刷新率 -> 降一档，继续测
   *   跑满了       -> 试着升一档；若升完掉帧就退回原档并停止
   * 最多 4 步，避免无限重建。
   */
  async runBenchmark() {
    if (this.benchRunning) return;
    this.benchRunning = true;
    const btn = $('bench-btn');
    const out = $('bench-result');
    btn.disabled = true;
    btn.textContent = '检测中…';
    const userSettings = { ...this.settings };

    try {
      if (!this.refreshHz) this.refreshHz = await estimateRefreshRate(36);

      // 起点：用户当前设置吸附到阶梯上最近的档位
      let idx = ladderIndex(this.settings);
      this.settings = ladderSettings(idx);
      this.quality = composeQuality(this.settings);

      const rebuild = async (label) => {
        out.textContent = label;
        await this._buildWorldAsync((stage, done, total) => {
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
          out.textContent = `${stage}… ${pct}%`;
        });
      };

      if (!this.world || this._worldModeKey !== this._qualitySignature()) {
        await rebuild('正在生成场景…');
      }

      /* 探测策略：**从最高档往下二分**，找「够用」的最高档。
      
         60Hz 上垂直同步把帧率锁在 60，"60FPS" 既可能刚好撑住、也可能轻松跑 200，
         所以必须逐档实测，不能靠推算。用标准二分快速收敛：
           good = 已确认够用的最高档（初始 -1）
           hi   = 已确认不够用的最低档（初始 maxI+1）
           每一步试 [good+1, hi-1] 的中点；够用就抬 good，不够就压 hi，
           直到 good+1 >= hi 收敛。最多 ceil(log2(8)) = 3~4 次采样。 */
      const maxI = LADDER.length - 1;
      const maxSteps = 5;
      let lastRes = null;
      let note = '';
      let good = -1;             // 已确认够用的最高档（-1 = 还没找到）
      let bad = maxI + 1;        // 已确认不够用的最低档（maxI+1 = 还没遇到不够用）
      let bestRes = null;
      // 用于检测「降档无收益」：记录上一次失败档位与其帧率
      let lastFailIdx = -1;
      let lastFailFps = 0;

      const applyIdx = async (i, label) => {
        idx = i;
        this.settings = ladderSettings(i);
        this.quality = composeQuality(this.settings);
        await rebuild(label);
      };

      // 第一轮：直接试最高档
      let trial = maxI;
      await applyIdx(trial, '正在试最高画质…');

      for (let step = 0; step < maxSteps; step++) {
        out.textContent = `采样第 ${step + 1} 次（约 2 秒）…`;
        const res = await benchmark(this, this.refreshHz);
        lastRes = res;

        const adv = adaptiveStep({
          fps: res.avgFps, refreshHz: this.refreshHz, index: trial,
          triedUp: false, stable: res.stable,
        });
        note = adv.note;
        // 够用 = 不是 down
        const okHere = adv.action !== 'down';

        if (okHere) {
          if (trial > good) { good = trial; bestRes = res; }
        } else {
          /* 降档收益检查：如果这次失败档位的帧率，和上一次失败档位几乎一样
             （提升 < 8%），说明瓶颈不在画质设置 —— 再往下调也只是白降画质。
             典型场景：120Hz 屏幕但 GPU/CPU 上限只有 60，所有档位都是 60FPS。
             此时应该停在「已经测过的最高档」，而不是一路降到最低。 */
          if (lastFailIdx >= 0 && lastFailFps > 0) {
            const gain = (res.avgFps - lastFailFps) / lastFailFps;
            if (gain < 0.08) {
              good = lastFailIdx;      // 退回上一次的档位（画质更高，帧率一样）
              bestRes = lastRes;
              note = `实测约 ${Math.round(res.avgFps)} FPS。降低画质无法提升帧率，`
                + '说明瓶颈不在画质设置，已保留更高画质';
              break;
            }
          }
          lastFailIdx = trial;
          lastFailFps = res.avgFps;
          if (trial < bad) bad = trial;
        }

        // 收敛判定：good 与 bad 相邻，或已覆盖全区间
        if (good + 1 >= bad) break;

        // 下一次试中点
        const next = Math.floor((good + bad) / 2);
        if (next === trial || next <= good || next >= bad) break;
        trial = next;
        await applyIdx(trial, `正在试第 ${trial} 档…`);
      }

      // 收尾：最终档位 = 已知可行档；一个都没有就退到最低
      const finalIdx = good >= 0 ? good : 0;
      if (finalIdx !== idx) {
        await applyIdx(finalIdx, '正在回到最佳档位…');
        const res2 = await benchmark(this, this.refreshHz);
        lastRes = res2;
        bestRes = res2;
        note = `实测约 ${Math.round(res2.avgFps)} FPS，已定格在最佳档位`;
      }
      void bestRes;

      // 落定最终设置并回填结果
      this._syncSettingButtons();
      $('hud-mode').textContent = this.quality.label;
      this.benchResult = lastRes;
      saveBench(lastRes || {});
      saveSettings(this.settings);
      this._renderBenchResult(lastRes, note, false);
    } catch (err) {
      console.warn('benchmark failed', err);
      this.settings = userSettings;
      this.quality = composeQuality(userSettings);
      this._syncSettingButtons();
      out.textContent = '检测失败，已保持当前设置（可手动调整）';
    } finally {
      this.benchRunning = false;
      btn.disabled = false;
      btn.textContent = '重新检测性能';
    }
  }

  _renderBenchResult(res, note, cached) {
    const out = $('bench-result');
    const fps = res && Number.isFinite(res.avgFps) ? Math.round(res.avgFps) : null;
    const cacheNote = cached ? '（本次会话缓存，可再次点击重新检测）' : '';
    out.innerHTML =
      (fps !== null ? `实测 <b>${fps} FPS</b>（${res.refreshHz || this.refreshHz}Hz 屏幕）。` : '') +
      `当前配置：<b>${this.quality.label}</b>` +
      (note ? `<br>${note}` : '') +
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
const mem = { settings: null, bench: null };

function saveSettings(s) { mem.settings = { ...s }; }
function loadSettings() { return mem.settings; }
function saveBench(res) {
  mem.bench = {
    avgFps: res.avgFps, p95Ms: res.p95Ms, ratio: res.ratio,
    refreshHz: res.refreshHz, note: res.note,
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
