// 透明图垫不垫底的判断（设计 docs/design/phase-6.md 第 6 节）：深色外观给偏暗的垫浅灰、浅色外观给偏亮的垫深灰，颜色在样式里。
import assert from 'node:assert/strict';
import test from 'node:test';
import { inkOf } from '../view/ink.mjs';

const BLACK = [0, 0, 0, 255], WHITE = [255, 255, 255, 255], GRAY = [128, 128, 128, 255], CLEAR = [0, 0, 0, 0];
const pixels = (...runs) => new Uint8ClampedArray(runs.flatMap(([count, color]) => Array.from({ length: count }, () => color).flat()));

test('透明底上的黑图标是偏暗的、白图标是偏亮的', () => {
  assert.equal(inkOf(pixels([70, CLEAR], [30, BLACK])), 'dark');
  assert.equal(inkOf(pixels([70, CLEAR], [30, WHITE])), 'light');
});

test('两种都有：一样多不垫，多的那种说了算；中间色多、某一种不到一成也不垫', () => {
  assert.equal(inkOf(pixels([50, CLEAR], [25, BLACK], [25, WHITE])), null);
  assert.equal(inkOf(pixels([50, CLEAR], [30, BLACK], [20, WHITE])), 'dark');
  assert.equal(inkOf(pixels([50, CLEAR], [20, BLACK], [30, WHITE])), 'light');
  assert.equal(inkOf(pixels([50, CLEAR], [50, GRAY])), null);
  assert.equal(inkOf(pixels([50, CLEAR], [46, GRAY], [4, BLACK])), null);
});

test('不透明的图不垫：透明度不到一半的像素不到 1% 不算透明图', () => {
  assert.equal(inkOf(pixels([100, BLACK])), null);
  assert.equal(inkOf(pixels([999, BLACK], [5, CLEAR])), null);
  assert.equal(inkOf(pixels([99, BLACK], [1, CLEAR])), 'dark');
  assert.equal(inkOf(pixels([100, [0, 0, 0, 200]])), null);
});

test('按不透明度加权', () => {
  assert.equal(inkOf(pixels([10, CLEAR], [30, [0, 0, 0, 130]], [20, WHITE])), 'light');
});

test('几乎全透明：只看剩下那一点；一个够不透明的像素都没有就不垫', () => {
  assert.equal(inkOf(pixels([199, CLEAR], [1, BLACK])), 'dark');
  assert.equal(inkOf(pixels([100, [0, 0, 0, 20]])), null);
  assert.equal(inkOf(pixels([100, CLEAR])), null);
});
