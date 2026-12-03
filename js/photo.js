// 拍照：写入 OPFS 的 files/Pictures/；不支持或跨源时退回浏览器下载。
//
// 两个关键点：
// 1) 写入位置是 files/Pictures（文件管理器的根目录是 files，不是 OPFS 根）。
// 2) 在 iframe 里要写到「iframe 外同源页面」的 OPFS —— OPFS 按源隔离，
//    但 sandbox 过的 iframe 可能是 opaque origin，写进去的目录外面根本看不到。
//    所以同源 iframe 时优先拿 window.top.navigator.storage 来写。
//
// 另：renderer 的 preserveDrawingBuffer 为 false，绘制缓冲在合成后会被清空，
// 必须在同一个同步任务里先 render() 再 toDataURL()。

const FS_ROOT = 'files';
const PICTURES_DIR = 'Pictures';

/** 是否处于 iframe 中（跨源访问 top 会抛异常，也按 iframe 处理） */
export function inIframe() {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/** 是否同源 iframe：只有同源才能安全访问 top 的 document */
export function isSameOriginIframe() {
  if (!inIframe()) return false;
  try {
    const d = window.top.document;
    return !!(d && d.documentElement);
  } catch {
    return false;
  }
}

/** 是否支持 OPFS（Origin Private File System） */
export function supportsOPFS() {
  return !!(navigator.storage && typeof navigator.storage.getDirectory === 'function');
}

/**
 * 取「应该往哪写」的 storage 对象。
 * 同源 iframe 时用外层页面的 storage —— 这样照片才会出现在外层页面的
 * OPFS files/Pictures 里（也就是文件管理器能看到的那个）。
 * 拿不到就退回自己的。
 */
function storageForWrite() {
  try {
    if (inIframe() && window.top && window.top !== window) {
      const st = window.top.navigator && window.top.navigator.storage;
      if (st && typeof st.getDirectory === 'function') return st;
    }
  } catch {
    // 跨源 access 会抛，忽略，退回自己的
  }
  return navigator.storage;
}

/** 该 storage 的 OPFS 是否可用 */
function opfsAvailable(storage) {
  return !!(storage && typeof storage.getDirectory === 'function');
}

/** 文件名时间戳（带毫秒，避免同一秒内连拍重名）：pelican-20261203-144152-731 */
function timestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
  );
}

/** dataURL -> Blob（纯解码，不依赖 fetch） */
export function dataURLToBlob(dataURL) {
  const comma = dataURL.indexOf(',');
  const head = dataURL.slice(0, comma);
  const b64 = dataURL.slice(comma + 1);
  const m = /:(.*?);/.exec(head);
  const mime = m ? m[1] : 'image/png';
  const bin = atob(b64);
  const len = bin.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: mime });
}

/** 逐级取得 files/Pictures 目录句柄（全部 create，目录不存在自动建） */
async function getPicturesDir(storage) {
  const root = await storage.getDirectory();
  const filesDir = await root.getDirectoryHandle(FS_ROOT, { create: true });
  return filesDir.getDirectoryHandle(PICTURES_DIR, { create: true });
}

/** 若同名已存在，追加 -1 / -2 … 保证一次拍照只产生一个新文件 */
async function uniqueName(dir, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const exists = async (n) => {
    try { await dir.getFileHandle(n); return true; } catch { return false; }
  };
  if (!(await exists(name))) return name;
  for (let i = 1; i < 200; i++) {
    const cand = `${base}-${i}${ext}`;
    if (!(await exists(cand))) return cand;
  }
  return `${base}-${Date.now()}${ext}`;
}

/** 删除 files/Pictures 下的某个文件（写入失败时清理残留，保证一次拍照只留一个产物） */
export async function removeOPFSPhoto(name) {
  if (!name) return false;
  try {
    const storage = storageForWrite();
    if (!opfsAvailable(storage)) return false;
    const root = await storage.getDirectory();
    const filesDir = await root.getDirectoryHandle(FS_ROOT, { create: false });
    const dir = await filesDir.getDirectoryHandle(PICTURES_DIR, { create: false });
    await dir.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * 写入 OPFS 的 files/Pictures/，返回实际落盘信息。
 * 失败时会把已创建的残留文件删掉，避免「图库一张 + 下载一张」变成拍两张。
 */
export async function saveToOPFS(blob, filename) {
  const storage = storageForWrite();
  if (!opfsAvailable(storage)) throw new Error('OPFS 不可用');
  const dir = await getPicturesDir(storage);
  const name = await uniqueName(dir, filename);
  let fileHandle = null;
  try {
    fileHandle = await dir.getFileHandle(name, { create: true });
    if (typeof fileHandle.createWritable !== 'function') {
      throw new Error('当前浏览器不支持 OPFS 写入');
    }
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(blob);
      await writable.close();
    } catch (e) {
      try { await writable.abort(); } catch { /* ignore */ }
      throw e;
    }
    // 回读校验：确认不是空文件
    const file = await fileHandle.getFile();
    if (!file.size) throw new Error('写入的文件为空');
    return { dir: `${FS_ROOT}/${PICTURES_DIR}`, name, size: file.size };
  } catch (err) {
    // 清理残留，保证这次拍照不会在图库里留下半成品
    await removeOPFSPhoto(name);
    throw err;
  }
}

/** 列出 files/Pictures 里的图片名（用于提示图库当前张数） */
export async function listOPFSPhotos() {
  try {
    const storage = storageForWrite();
    if (!opfsAvailable(storage)) return [];
    const root = await storage.getDirectory();
    const filesDir = await root.getDirectoryHandle(FS_ROOT, { create: false });
    const dir = await filesDir.getDirectoryHandle(PICTURES_DIR, { create: false });
    const names = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file' && /\.(png|jpe?g|webp)$/i.test(name)) names.push(name);
    }
    names.sort();
    return names;
  } catch {
    return [];
  }
}

/** 触发浏览器下载 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1500);
}

/**
 * 拍照主流程：一次调用 = 一次截图 = 一个产物（存图库 或 下载，二选一）。
 * @param {Function} renderOnce 渲染一帧（必须同步完成）
 * @param {HTMLCanvasElement} canvas WebGL 的 canvas
 * @returns {Promise<{ok:boolean, mode:'opfs'|'download', filename:string, dir?:string, size?:number, fallback?:string, dataURL:string}>}
 */
export async function capturePhoto(renderOnce, canvas) {
  // 1) 同步渲染 + 同步快照（顺序不能反，toDataURL 必须紧邻 render）
  renderOnce();
  const dataURL = canvas.toDataURL('image/png');
  const comma = dataURL ? dataURL.indexOf(',') : -1;
  const payload = comma >= 0 ? dataURL.slice(comma + 1) : '';
  if (!payload || payload.length < 24) {
    throw new Error('截图为空（绘制缓冲可能已被清空）');
  }
  const blob = dataURLToBlob(dataURL);
  if (!blob.size) throw new Error('截图数据为空');
  const filename = `pelican-${timestamp()}.png`;

  // 2) 同源 iframe 且 OPFS 可用 -> 存进外层页面的 files/Pictures
  if (isSameOriginIframe()) {
    try {
      const info = await saveToOPFS(blob, filename);
      return { ok: true, mode: 'opfs', ...info, dataURL };
    } catch (err) {
      // 存图库失败（配额/权限/隐私模式）退化为下载，但绝不两者都做
      downloadBlob(blob, filename);
      return {
        ok: true, mode: 'download', filename, size: blob.size, dataURL,
        fallback: (err && err.message) || String(err),
      };
    }
  }

  // 3) 不在 iframe（或跨源）-> 直接下载
  downloadBlob(blob, filename);
  return { ok: true, mode: 'download', filename, size: blob.size, dataURL };
}
