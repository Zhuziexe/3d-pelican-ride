// 拍照：同源 iframe 内写入 OPFS 的 Pictures/ 目录；否则走浏览器下载。
//
// 关键点：renderer 的 preserveDrawingBuffer 为 false，
// 绘制缓冲在合成后会被清空。所以必须在「同一个同步任务」里
// 先 render() 再 toDataURL()，否则抓到的是空白画布。
// toDataURL 是同步的，能保证快照的就是刚渲染出来的那一帧。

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

/** 文件名时间戳：pelican-20251203-144152 */
function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** dataURL -> Blob（不依赖 fetch，纯解码，任何环境都能用） */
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

/** 写入 OPFS 的 Pictures/ 目录，返回实际落盘信息 */
export async function saveToOPFS(blob, filename) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(PICTURES_DIR, { create: true });
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  // 回读校验：确认真的写进去了（而不是空文件）
  const file = await fileHandle.getFile();
  if (!file.size) throw new Error('写入的文件为空');
  return { dir: PICTURES_DIR, name: filename, size: file.size };
}

/** 列出 OPFS Pictures/ 里的图片名（用于提示图库当前张数） */
export async function listOPFSPhotos() {
  if (!supportsOPFS()) return [];
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(PICTURES_DIR, { create: false });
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
 * 拍照主流程。
 * @param {Function} renderOnce 渲染一帧（必须同步完成）
 * @param {HTMLCanvasElement} canvas WebGL 的 canvas
 * @returns {Promise<{ok:boolean, mode:'opfs'|'download', filename:string, dir?:string, size?:number, fallback?:string, dataURL:string}>}
 */
export async function capturePhoto(renderOnce, canvas) {
  // 1) 同步渲染 + 同步快照（顺序不能反，且 toDataURL 必须紧邻 render）
  renderOnce();
  const dataURL = canvas.toDataURL('image/png');
  // 只校验「有没有实际像素数据」：空 base64、或长度过短（只够 PNG 头）都算失败。
  // 注意不能用一个很大的绝对阈值 —— 极小分辨率下正常截图也可能只有几 KB。
  const comma = dataURL ? dataURL.indexOf(',') : -1;
  const payload = comma >= 0 ? dataURL.slice(comma + 1) : '';
  if (!payload || payload.length < 24) {
    throw new Error('截图为空（绘制缓冲可能已被清空）');
  }
  const blob = dataURLToBlob(dataURL);
  if (!blob.size) throw new Error('截图数据为空');
  const filename = `pelican-${timestamp()}.png`;

  // 2) 同源 iframe 且 OPFS 可用 -> 存进图库
  if (isSameOriginIframe() && supportsOPFS()) {
    try {
      const info = await saveToOPFS(blob, filename);
      return { ok: true, mode: 'opfs', ...info, dataURL };
    } catch (err) {
      // 存图库失败（配额/权限/隐私模式）就退化成下载，不能让用户空手而归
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
