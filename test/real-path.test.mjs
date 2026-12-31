// 列目录和搜索的回答给文件带的 real（它真正在哪，相对根目录）：经过链接的才带。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createSearcher } from '../lib/search.mjs';
import { createListing, listDirectory } from '../lib/tree.mjs';
import { tempDir } from './support/fake.mjs';

async function fixture(t) {
  const root = await tempDir(t);
  await mkdir(join(root, 'real', 'sub'), { recursive: true });
  await writeFile(join(root, 'real', 'in.txt'), 'x');
  await writeFile(join(root, 'plain.txt'), 'xx');
  await symlink('plain.txt', join(root, 'ln.txt'));
  await symlink('ln.txt', join(root, 'ln2.txt'));
  await symlink('real', join(root, 'linked'));
  await symlink('nowhere', join(root, 'dead'));
  return root;
}
const reals = page => Object.fromEntries(page.entries.filter(entry => 'real' in entry).map(entry => [entry.name, entry.real]));

for (const sort of ['name', 'size']) {
  test(`列目录（${sort}）：链接和链接来的文件夹里的文件带 real，和看到的一样的、文件夹、失效的链接都不带`, async t => {
    const root = await fixture(t);
    assert.deepEqual(reals(await listDirectory(root, '', null, { sort })), { 'ln.txt': 'plain.txt', 'ln2.txt': 'plain.txt' });
    assert.deepEqual(reals(await listDirectory(root, 'linked', null, { sort })), { 'in.txt': 'real/in.txt' });
    assert.deepEqual(reals(await listDirectory(root, 'real', null, { sort })), {});
  });

  test(`列目录（${sort}）分页：real 算在字节里，每页不超上限，每一页都带`, async t => {
    const root = await tempDir(t), deep = 'd'.repeat(200);
    await mkdir(join(root, deep));
    for (let i = 0; i < 60; i++) await writeFile(join(root, deep, `f${String(i).padStart(2, '0')}`), '');
    await symlink(deep, join(root, 'l'));
    const listing = createListing(), limit = 4096 + 2000;
    let cursor = null, pages = 0, count = 0;
    do {
      const page = await listDirectory(root, 'l', cursor, { listing, sort, pageBytes: limit });
      const bytes = Buffer.byteLength(JSON.stringify({ type: 'listed', generation: 12345, requestId: 'r'.repeat(64), ...page }));
      assert.ok(bytes <= limit, `一页 ${bytes} 字节`);
      assert.ok(page.entries.every(entry => entry.real === `${deep}/${entry.name}`));
      count += page.entries.length;
      pages++;
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(pages > 1);
    assert.equal(count, 60);
  });
}

test('列目录：条目太多退回按名称排时也带 real', async t => {
  const root = await fixture(t);
  const page = await listDirectory(root, 'linked', null, { sort: 'size', statLimit: 1 });
  assert.equal(page.sortFallback, true);
  assert.deepEqual(reals(page), { 'in.txt': 'real/in.txt' });
});

test('搜索：自己是链接的文件带 real，普通文件和链接来的文件夹不带', async t => {
  const root = await fixture(t);
  const ask = query => createSearcher(createListing()).search({ query, hidden: false }, { root, valid: () => true, generation: 1, requestId: 'r' });
  const { results } = await ask('l');
  assert.deepEqual(Object.fromEntries(results.map(item => [item.path, item.real ?? null])), { 'ln.txt': 'plain.txt', 'ln2.txt': 'plain.txt', 'plain.txt': null, linked: null, real: null });
});
