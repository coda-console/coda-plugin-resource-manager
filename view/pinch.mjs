// 捏合缩放：触控板和 iPhone 的两指都给 gesture* 事件。iPhone 上系统同时还拿两指去滚动，拦掉；单指滚动不碰。
export function bindPinch(el, { scale, zoom }) {
  let from = 1; // 捏合开始时的倍数
  el.addEventListener('gesturestart', event => { event.preventDefault(); from = scale(); });
  el.addEventListener('gesturechange', event => { event.preventDefault(); zoom(from * event.scale, { x: event.clientX, y: event.clientY }); });
  el.addEventListener('gestureend', event => event.preventDefault());
  el.addEventListener('touchmove', event => { if (event.touches.length > 1) event.preventDefault(); }, { passive: false });
}
