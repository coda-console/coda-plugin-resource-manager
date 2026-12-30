// 捏合缩放：触控板和 iPhone 的两指都给 gesture* 事件。iPhone 上系统同时还拿两指去滚动，拦掉；单指滚动不碰。
export function bindPinch(el, { scale, spotAt, zoom }) {
  // 开始时的倍数和手指中间是图的哪一处。每步都从读回来的滚动位置重算那一处的话，取整的零头会越积越偏。
  let from = 1, spot = null;
  const middle = event => ({ x: event.clientX, y: event.clientY });
  el.addEventListener('gesturestart', event => { event.preventDefault(); from = scale(); spot = spotAt(middle(event)); });
  el.addEventListener('gesturechange', event => { event.preventDefault(); zoom(from * event.scale, middle(event), spot); });
  el.addEventListener('gestureend', event => event.preventDefault());
  el.addEventListener('touchmove', event => { if (event.touches.length > 1) event.preventDefault(); }, { passive: false });
}
