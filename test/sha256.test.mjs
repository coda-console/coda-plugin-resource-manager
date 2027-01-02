import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSha256 } from '../view/sha256.mjs';
import { bytes } from './support/importing.mjs';

const expected = data => createHash('sha256').update(data).digest('hex');
async function digest(data, sizes) {
  const hash = createSha256();
  for (let at = 0, i = 0; at < data.length; i++) {
    const size = sizes[i % sizes.length];
    await hash.update(new Uint8Array(data.subarray(at, at + size)));
    at += size;
  }
  return hash.hex();
}

test('和 Node 的结果一样：空的、跨补位边界的长度、跨一次上限的长度', async () => {
  const KiB = 1024;
  for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 256 * KiB - 1, 256 * KiB, 256 * KiB + 1, 1024 * KiB + 7]) {
    const data = bytes(length, 5);
    assert.equal(await digest(data, [Math.max(length, 1)]), expected(data), `长度 ${length}`);
  }
});

test('各种切法', async () => {
  const data = bytes(5000, 9);
  for (const sizes of [[1], [63], [64], [65], [7, 120, 1, 64, 300], [4999, 1]]) assert.equal(await digest(data, sizes), expected(data), `切法 ${sizes}`);
});

test('取结果不改状态：取完能接着喂，重复取一样', async () => {
  const hash = createSha256(), data = bytes(200);
  await hash.update(new Uint8Array(data.subarray(0, 70)));
  assert.equal(hash.hex(), expected(data.subarray(0, 70)));
  assert.equal(hash.hex(), expected(data.subarray(0, 70)));
  await hash.update(new Uint8Array(data.subarray(70)));
  assert.equal(hash.hex(), expected(data));
});

test('一次最多算 256 KiB，中间让出去', async () => {
  let pauses = 0;
  const data = bytes(1024 * 1024), hash = createSha256({ pause: async () => { pauses++; } });
  await hash.update(new Uint8Array(data));
  assert.equal(pauses, 3);
  assert.equal(hash.hex(), expected(data));
});
