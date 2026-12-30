// 标签里的图片（设计 docs/design/phase-6.md 第 6 节）：整份读进内存、解好了才换上；适应窗口、放大、垫底。
// 用不用这一套由页面决定（view/tab-app.mjs 里那一处）。放大靠改图的尺寸，滚动归预览的正文。
import { h } from './dom.mjs';
import { inkOf } from './ink.mjs';
import { bindPinch } from './pinch.mjs';
import { mediaOf } from './protocol.mjs';
import { BUFFER_LIMIT } from './tab-media.mjs';
import { anchorScroll, clampScale, zoomLimits } from './zoom.mjs';

const SAMPLE = 128; // 取样的最长边
const TAP_MS = 350, TAP_REACH = 30; // 两次点按隔多久、差多远以内算双击

// body：预览的正文（滚动的那一层）；head：头部放按钮的位置。
export function mountImage({ body, head, path }) {
  const { type } = mediaOf(path), vector = type === 'image/svg+xml';
  const opaque = type === 'image/jpeg' || type === 'image/bmp'; // 没有透明，不用看
  let reading = null, pending = null, url = null; // 在途的读取、它的 blob:、显示着的 blob:
  let img = null, size = null, limits = null, scale = 1, fitted = true, tap = null;

  // 窗口：正文扣掉底部安全区的留白。
  const view = () => ({ width: body.clientWidth, height: body.clientHeight - parseFloat(getComputedStyle(body).paddingBottom) });
  const middle = () => {
    const at = body.getBoundingClientRect(), { width, height } = view();
    return { x: at.left + width / 2, y: at.top + height / 2 };
  };
  const button = h('button', { class: 'link', onclick: () => zoom(fitted ? 1 : limits.fit, middle()) });
  const paint = () => {
    const on = !fitted || (!vector && limits.fit < 1);
    button.textContent = fitted ? '实际大小' : '适应窗口';
    head.replaceChildren(...(on ? [button] : []));
    head.hidden = !on;
  };
  const draw = () => {
    img.style.width = `${size.width * scale}px`;
    img.style.height = `${size.height * scale}px`;
    paint();
  };
  const measure = () => { limits = zoomLimits(view(), size, vector); };
  function zoom(next, point) {
    const before = img.getBoundingClientRect();
    scale = clampScale(next, limits);
    fitted = scale === limits.fit;
    draw();
    const after = img.getBoundingClientRect();
    const to = anchorScroll({ point, before, after, box: view(), scroll: { left: body.scrollLeft, top: body.scrollTop } });
    body.scrollLeft = to.left;
    body.scrollTop = to.top;
  }

  const stage = h('div', { class: 'zoom' });
  // 双击不靠 dblclick（iPhone 上不一定来）。
  stage.addEventListener('click', event => {
    const again = tap !== null && event.timeStamp - tap.time < TAP_MS && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) < TAP_REACH;
    tap = again ? null : { time: event.timeStamp, x: event.clientX, y: event.clientY };
    if (again) zoom(fitted ? limits.double : limits.fit, { x: event.clientX, y: event.clientY });
  });
  bindPinch(stage, { scale: () => scale, zoom });

  // 窗口大小变了：适应着的重新适应，放大着的不动。
  const watcher = new ResizeObserver(() => {
    if (!img) return;
    measure();
    if (fitted) scale = limits.fit;
    draw();
  });
  watcher.observe(body);

  function inkClass(image) {
    const ratio = SAMPLE / Math.max(size.width, size.height), by = vector ? ratio : Math.min(1, ratio);
    const width = Math.max(1, Math.round(size.width * by)), height = Math.max(1, Math.round(size.height * by));
    try {
      const context = h('canvas', { width, height }).getContext('2d');
      context.drawImage(image, 0, 0, width, height);
      const ink = inkOf(context.getImageData(0, 0, width, height).data);
      return ink && `ink-${ink}`;
    } catch { return null; } // 读不到颜色（带 foreignObject 的 SVG）：不垫
  }

  // 停掉在途的读取。
  function cancel() {
    reading?.abort();
    if (pending) URL.revokeObjectURL(pending);
    pending = null;
  }

  return {
    // 读一次、换上。address：文件地址；bytes：大小；read(signal) → Promise<Blob>。超过上限的不读进内存，直接用地址。
    // 返回 { width, height, vector }；显示不出来、或者这次已经作废返回 null（旧图原样留着）。读不到时抛错。
    async load({ address, bytes, read }) {
      cancel();
      const mine = reading = new AbortController();
      const blob = bytes <= BUFFER_LIMIT ? await read(mine.signal) : null;
      if (mine.signal.aborted) return null;
      pending = blob && URL.createObjectURL(blob.slice(0, blob.size, type)); // 类型按后缀给：SVG 只认 image/svg+xml
      const next = h('img', { alt: path, draggable: 'false' });
      const loaded = await new Promise(resolve => {
        next.addEventListener('load', () => resolve(true));
        next.addEventListener('error', () => resolve(false));
        next.src = pending ?? address;
      });
      if (loaded) await next.decode().catch(() => {}); // 只为换上时不闪
      if (mine.signal.aborted || !loaded) return null;
      // 没写尺寸的 SVG 有的浏览器报 0：按替换元素的默认大小。
      size = { width: next.naturalWidth || 300, height: next.naturalHeight || 150 };
      const ink = blob && !opaque ? inkClass(next) : null;
      if (ink) next.className = ink;
      const at = { left: body.scrollLeft, top: body.scrollTop };
      const first = img === null;
      img = next;
      // 先量窗口、定好尺寸再摆上：按原始尺寸摆进去会撑出滚动条，量到的窗口就小了。
      measure();
      scale = fitted ? limits.fit : clampScale(scale, limits);
      fitted = scale === limits.fit;
      draw();
      stage.replaceChildren(img);
      if (first) body.replaceChildren(stage);
      if (!first) { body.scrollLeft = at.left; body.scrollTop = at.top; }
      if (url) URL.revokeObjectURL(url);
      url = pending;
      pending = null;
      return { ...size, vector };
    },
    cancel,
    dispose() {
      cancel();
      watcher.disconnect();
      if (url) URL.revokeObjectURL(url);
      url = null;
    },
  };
}
