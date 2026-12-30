// 标签里图片放大的算法（设计 docs/design/phase-6.md 第 6 节）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorScroll, clampScale, zoomLimits } from '../view/zoom.mjs';

const box = { width: 560, height: 600 }; // 扣掉四周 12 以后是 536 × 576
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-6, `${what ?? ''} ${actual} ≠ ${expected}`);
const fitted = (width, height, vector = false) => {
  const { fit } = zoomLimits(box, { width, height }, vector);
  return [width * fit, height * fit];
};
const same = (actual, expected) => actual.forEach((value, i) => near(value, expected[i]));

test('适应窗口：横图、竖图、长图整张放得下；比窗口小的按原大小；SVG 撑满', () => {
  same(fitted(4000, 3000), [536, 402]);
  same(fitted(3000, 4000), [432, 576]);
  same(fitted(1000, 20000), [28.8, 576]);
  same(fitted(100, 80), [100, 80]);
  same(fitted(24, 24, true), [536, 536]);
  same(fitted(300, 150, true), [536, 268]);
});

test('双击放到适应的两倍，但至少放到铺满（不超过实际大小）；SVG 是适应的两倍', () => {
  const double = (width, height, vector = false) => zoomLimits(box, { width, height }, vector).double;
  near(double(1000, 20000), 0.536, '长图放到正好够宽');
  near(double(4000, 3000), 0.268, '适应的两倍比铺满大');
  near(double(600, 6000), 536 / 600, '铺满');
  near(double(400, 10000), 1, '铺满超过实际大小时停在实际大小');
  near(double(100, 80), 2, '小图');
  near(double(24, 24, true), 2 * 536 / 24);
});

test('倍数的上下限：最小是适应，最大是 8 和适应的 8 倍里大的那个', () => {
  const photo = zoomLimits(box, { width: 4000, height: 3000 }, false);
  assert.equal(clampScale(0, photo), photo.fit);
  assert.equal(clampScale(100, photo), 8);
  assert.equal(clampScale(1, photo), 1);
  const svg = zoomLimits(box, { width: 24, height: 24 }, true);
  near(clampScale(1000, svg), 8 * svg.fit);
  assert.equal(clampScale(1, svg), svg.fit);
});

// 和样式一样摆：图比窗口小时居中，比窗口大时四周留 12。
const size = { width: 1000, height: 800 };
const place = (window, scale, scroll) => {
  const width = size.width * scale, height = size.height * scale;
  return { width, height, left: Math.max(12, (window.width - width) / 2) - scroll.left, top: Math.max(12, (window.height - height) / 2) - scroll.top };
};
const range = (window, scale) => ({ left: Math.max(0, size.width * scale + 24 - window.width), top: Math.max(0, size.height * scale + 24 - window.height) });
function zoom(from, to, point, scroll = { left: 0, top: 0 }, window = box) {
  const before = place(window, from, scroll);
  const max = range(window, to), clipped = { left: Math.min(scroll.left, max.left), top: Math.min(scroll.top, max.top) }; // 图变小时浏览器先夹一次
  const after = place(window, to, clipped);
  const next = anchorScroll({ point, before, after, scroll: clipped, box: window });
  const shown = place(window, to, next);
  return { next, max, was: [(point.x - before.left) / before.width, (point.y - before.top) / before.height], is: [(point.x - shown.left) / shown.width, (point.y - shown.top) / shown.height] };
}

test('放大、缩小前后那一点不动', () => {
  const point = { x: 200, y: 250 };
  for (const [from, to, scroll] of [[0.536, 1, undefined], [1, 3, { left: 100, top: 40 }], [3, 1.5, { left: 900, top: 500 }]]) {
    const { was, is } = zoom(from, to, point, scroll);
    same(is, was);
  }
});

test('靠边夹住：点在图外、缩回适应时，滚动位置不出范围', () => {
  assert.deepEqual(zoom(0.536, 2, { x: 0, y: 0 }).next, { left: 0, top: 0 });
  const far = zoom(0.536, 2, { x: 560, y: 600 });
  assert.deepEqual(far.next, far.max);
  assert.deepEqual(zoom(3, 0.536, { x: 100, y: 100 }, { left: 2000, top: 1500 }).next, { left: 0, top: 0 });
});

test('窗口变大变小：适应的倍数跟着变', () => {
  const at = (width, height) => zoomLimits({ width, height }, size, false).fit;
  near(at(560, 600), 0.536);
  near(at(390, 600), 0.366);
  near(at(1400, 1000), 1);
  near(at(1024, 424), 0.5);
});
