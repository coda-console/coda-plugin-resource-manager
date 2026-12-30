// 标签里图片放大的算法（设计 docs/design/phase-6.md 第 6 节），不碰 DOM。倍数 1 是实际大小：图的 1 像素画成 1 点。
// box 是窗口 { width, height }，图的四周各留 MARGIN（和样式里的一致）。
export const MARGIN = 12;

// size：图的原始尺寸；vector（SVG）没有实际大小：适应不设上限。
export function zoomLimits(box, size, vector) {
  const across = (box.width - 2 * MARGIN) / size.width, down = (box.height - 2 * MARGIN) / size.height;
  const fit = vector ? Math.min(across, down) : Math.min(1, across, down);
  const fill = Math.max(across, down); // 短边也顶到头
  return { fit, double: vector ? fit * 2 : Math.max(fit * 2, Math.min(fill, 1)), max: Math.max(8, fit * 8) };
}

export const clampScale = (scale, { fit, max }) => Math.min(max, Math.max(fit, scale));

// point（和矩形同一套坐标）下面是图的哪一处，按图的宽高算比例。
export const spotOf = (point, rect) => ({ x: (point.x - rect.left) / rect.width, y: (point.y - rect.top) / rect.height });

// 图换了尺寸以后滚到哪，让图的 spot 那一处落在 point 下面。after 是换了尺寸以后图的矩形，scroll 是这时的滚动位置。
export function anchorScroll({ point, spot, after, scroll, box }) {
  const axis = (at, share, to, size, now, view) => Math.min(Math.max(0, size + 2 * MARGIN - view), Math.max(0, now + to + share * size - at));
  return {
    left: axis(point.x, spot.x, after.left, after.width, scroll.left, box.width),
    top: axis(point.y, spot.y, after.top, after.height, scroll.top, box.height),
  };
}
