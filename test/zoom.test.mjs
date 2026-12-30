// 标签里图片放大的算法（设计 docs/design/phase-6.md 第 6 节）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorScroll, clampScale, spotOf, zoomLimits } from '../view/zoom.mjs';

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
const place = (window, scale, scroll, of = size) => {
  const width = of.width * scale, height = of.height * scale;
  return { width, height, left: Math.max(12, (window.width - width) / 2) - scroll.left, top: Math.max(12, (window.height - height) / 2) - scroll.top };
};
const range = (window, scale, of = size) => ({ left: Math.max(0, of.width * scale + 24 - window.width), top: Math.max(0, of.height * scale + 24 - window.height) });
function zoom(from, to, point, scroll = { left: 0, top: 0 }, window = box) {
  const spot = spotOf(point, place(window, from, scroll));
  const max = range(window, to), clipped = { left: Math.min(scroll.left, max.left), top: Math.min(scroll.top, max.top) }; // 图变小时浏览器先夹一次
  const after = place(window, to, clipped);
  const next = anchorScroll({ point, spot, after, scroll: clipped, box: window });
  return { next, max, was: Object.values(spot), is: Object.values(spotOf(point, place(window, to, next))) };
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

// 一次捏合：开始时记下手指中间是图的哪一处，之后每一步把那一处放到手指当前的位置。滚动位置和 WebKit 一样只存整数。
// 返回的函数走到 next 倍，给出那一处离手指多远。
const photo = { width: 2400, height: 1600 };
function pinch(from, start, scroll) {
  const spot = spotOf(start, place(box, from, scroll, photo));
  return (next, point = start) => {
    const max = range(box, next, photo), clipped = { left: Math.trunc(Math.min(scroll.left, max.left)), top: Math.trunc(Math.min(scroll.top, max.top)) };
    const to = anchorScroll({ point, spot, after: place(box, next, clipped, photo), scroll: clipped, box });
    scroll = { left: Math.trunc(to.left), top: Math.trunc(to.top) };
    const shown = place(box, next, scroll, photo);
    return Math.max(Math.abs(shown.left + spot.x * shown.width - point.x), Math.abs(shown.top + spot.y * shown.height - point.y));
  };
}
const steps = (from, to) => Array.from({ length: 200 }, (_, i) => from + (to - from) * (i + 1) / 200);
const within = (off, what) => assert.ok(off <= 1, `${what}：偏了 ${off}`);

test('捏合分很多步：滚动位置只存整数也不越捏越偏', () => {
  const step = pinch(0.447, { x: 200, y: 250 }, { left: 100, top: 40 });
  for (const scale of [...steps(0.447, 3.2), ...steps(3.2, 0.447)]) within(step(scale), `${scale} 倍`);
});

test('边捏边移：图上那一处跟着手指', () => {
  const step = pinch(0.447, { x: 200, y: 250 }, { left: 100, top: 40 });
  steps(0.447, 1).forEach((scale, i) => within(step(scale, { x: 200 + i / 4, y: 250 - i / 4 }), `第 ${i + 1} 步`));
});

test('同一次捏合里缩到适应再放大：回到原来那一处', () => {
  const step = pinch(0.447, { x: 200, y: 250 }, { left: 100, top: 40 });
  step(zoomLimits(box, photo, false).fit);
  within(step(0.447), '放回原来的倍数');
});

test('窗口变大变小：适应的倍数跟着变', () => {
  const at = (width, height) => zoomLimits({ width, height }, size, false).fit;
  near(at(560, 600), 0.536);
  near(at(390, 600), 0.366);
  near(at(1400, 1000), 1);
  near(at(1024, 424), 0.5);
});
