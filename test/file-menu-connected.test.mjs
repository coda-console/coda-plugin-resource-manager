// 右键给 Coda 的地址和双击交出去的一模一样：真实的 app.mjs、模块和临时目录，只有 coda 是假的。工作目录本身经一个链接给出。
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { fileUrl } from '../view/protocol.mjs';
import { loadApp } from './support/dom.mjs';
import { checkoutOf, deferred, fakeCoda, flush, tempDir, waitFor } from './support/fake.mjs';
import { hitNamed, hitRows, type } from './support/searchhost.mjs';

const SPECIAL = 'a b #?% 中文.txt';
// 看到的路径 → 文件真正在哪。
const FILES = {
  'plain.txt': 'plain.txt', [SPECIAL]: SPECIAL,
  'ln-plain': 'plain.txt', 'ln-ln': 'plain.txt', 'ln-special': SPECIAL,
  'linked/in.txt': 'real/in.txt', 'linked/ln-in': 'real/in.txt',
};

async function setup(t, sort) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = await tempDir(t), root = join(base, 'repo'), workspace = join(base, 'ws');
  await mkdir(join(root, 'real'), { recursive: true });
  await writeFile(join(root, 'plain.txt'), 'plain');
  await writeFile(join(root, SPECIAL), 'special');
  await writeFile(join(root, 'real', 'in.txt'), 'in');
  await symlink('plain.txt', join(root, 'ln-plain'));
  await symlink('ln-plain', join(root, 'ln-ln'));
  await symlink(SPECIAL, join(root, 'ln-special'));
  await symlink('real', join(root, 'linked'));
  await symlink('in.txt', join(root, 'real', 'ln-in'));
  await symlink('repo', workspace);
  const fake = fakeCoda({ A: checkoutOf(workspace) }, { drafts: { A: { text: '' } } });
  activate(fake.coda);
  const view = fake.open('A');
  const loaded = deferred();
  view.listen(message => loaded.promise.then(() => queueMicrotask(() => page.post(message))));
  const asked = [], opened = [];
  const page = await loadApp(t, {
    platform: 'mac', postMessage: message => view.send(message), on: () => {}, copy: () => {}, close: () => {},
    getState: () => ({ v: 1, sort, sessions: {} }), setState: () => {},
    open: url => { opened.push(url); }, menu: async options => { asked.push(options.file); return null; },
  });
  page.tree.clientHeight = 1000;
  loaded.resolve();
  return { root, page, asked, opened, tick: ms => t.mock.timers.tick(ms) };
}
const row = (page, path) => page.tree.find(node => node.classList.contains('row') && node.dataset.path === path)[0];

// 同一行先右键记下地址，再双击等它交出去：两个字符串完全相同。
async function compare({ root, asked, opened }, node, real) {
  node.dispatch('contextmenu', { clientX: 1, clientY: 1 });
  const count = opened.length;
  node.dispatch('dblclick');
  await waitFor(() => opened.length > count, `双击 ${real} 交出去`);
  await flush();
  assert.equal(asked.at(-1), opened.at(-1));
  assert.equal(asked.at(-1), fileUrl(join(root, real)));
}

for (const sort of ['name', 'size']) {
  test(`目录树（${sort}）：普通文件、特殊字符、链接、链接的链接、链接来的文件夹里的，右键和双击给的是同一个地址`, async t => {
    const ctx = await setup(t, sort);
    await waitFor(() => row(ctx.page, 'linked'), '目录树出现');
    row(ctx.page, 'linked').dispatch('dblclick'); // 展开
    await waitFor(() => row(ctx.page, 'linked/in.txt'), '展开链接来的文件夹');
    for (const [path, real] of Object.entries(FILES)) await compare(ctx, row(ctx.page, path), real);
    assert.equal(ctx.asked.length, Object.keys(FILES).length);
  });
}

test('搜索结果里是链接的：右键和双击给的是同一个地址', async t => {
  const ctx = await setup(t, 'name');
  await waitFor(() => row(ctx.page, 'linked'), '目录树出现');
  type(ctx.page, 'ln-');
  ctx.tick(300);
  await waitFor(() => hitRows(ctx.page).length === 4, '搜索结果出现');
  for (const path of ['ln-plain', 'ln-ln', 'ln-special']) await compare(ctx, hitNamed(ctx.page, path), FILES[path]);
  await compare(ctx, hitNamed(ctx.page, 'real/ln-in'), 'real/in.txt');
});
