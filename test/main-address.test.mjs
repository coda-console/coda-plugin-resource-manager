// 从 activate(coda) 入口走 address 请求：点的那一刻核对是工作目录里的普通文件，回解析过链接的绝对路径。真实临时目录。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { activate } from '../main.mjs';
import { createListing } from '../lib/tree.mjs';
import { countingFs } from './support/countfs.mjs';
import { checkoutOf, deferred, fakeCoda, tempDir, waitFor } from './support/fake.mjs';

// base/repo 是工作目录，base/secret.txt 在它外面。tempDir 已经取过 realpath，期望的路径直接拼。
async function repo(t) {
  const base = await tempDir(t), root = join(base, 'repo');
  await mkdir(join(root, 'dir'), { recursive: true });
  await writeFile(join(root, 'a.txt'), 'a');
  await writeFile(join(root, 'dir', '中文 名.pdf'), '%PDF');
  await writeFile(join(base, 'secret.txt'), 'SECRET');
  return { base, root };
}

async function started(fake, options) {
  activate(fake.coda, options);
  const view = fake.open('S');
  view.send({ type: 'hello' });
  await waitFor(() => view.of('root').length > 0, 'root');
  return view;
}

let seq = 0;
async function address(view, path) {
  const requestId = `a${++seq}`;
  view.send({ type: 'address', generation: 1, requestId, path });
  return view.answer(requestId);
}

test('普通文件、中文名、指到工作目录里面的链接（回目标的真实路径）', async t => {
  const { root } = await repo(t);
  await symlink('a.txt', join(root, 'inner.txt'));
  await symlink(join(root, 'dir'), join(root, 'linked'));
  const view = await started(fakeCoda({ S: checkoutOf(root) }));
  const plain = await address(view, 'a.txt');
  assert.deepEqual([plain.type, plain.path], ['addressed', join(root, 'a.txt')]);
  assert.equal((await address(view, 'dir/中文 名.pdf')).path, join(root, 'dir', '中文 名.pdf'));
  assert.equal((await address(view, 'inner.txt')).path, join(root, 'a.txt'));
  assert.equal((await address(view, 'linked/中文 名.pdf')).path, join(root, 'dir', '中文 名.pdf'));
});

test('不给地址：指到外面的链接、文件夹、命名管道、不存在、绝对路径、..', async t => {
  const { base, root } = await repo(t);
  await symlink(join(base, 'secret.txt'), join(root, 'out.txt'));
  await promisify(execFile)('mkfifo', [join(root, 'pipe')]);
  const view = await started(fakeCoda({ S: checkoutOf(root) }));
  for (const [path, code] of [
    ['out.txt', 'outside_root'], ['dir', 'not_file'], ['', 'not_file'], ['pipe', 'not_file'], ['nope.txt', 'not_found'],
    [join(root, 'a.txt'), 'invalid_path'], ['../secret.txt', 'invalid_path'], ['dir/../../secret.txt', 'invalid_path'],
  ]) {
    const reply = await address(view, path);
    assert.deepEqual([reply.type, reply.error?.code, reply.path], ['addressed', code, undefined], path);
  }
});

test('列出之后才被换成外链的普通文件：拒绝', async t => {
  const { base, root } = await repo(t);
  const view = await started(fakeCoda({ S: checkoutOf(root) }));
  view.send({ type: 'list', generation: 1, requestId: 'l', path: '' });
  assert.equal((await view.answer('l')).entries.find(entry => entry.name === 'a.txt').kind, 'file');
  await unlink(join(root, 'a.txt'));
  await symlink(join(base, 'secret.txt'), join(root, 'a.txt'));
  const reply = await address(view, 'a.txt');
  assert.deepEqual([reply.error?.code, reply.path], ['outside_root', undefined]);
});

test('核对途中工作目录换了：回 no_root，不带旧目录的路径', async t => {
  const { root } = await repo(t), other = (await repo(t)).root;
  const fake = fakeCoda({ S: checkoutOf(root) });
  const gate = deferred(), entered = deferred();
  const spy = countingFs({ hooks: { lstat: async (path, original) => {
    if (path === join(root, 'a.txt')) { entered.resolve(); await gate.promise; }
    return original(path);
  } } });
  const view = await started(fake, { makeListing: () => createListing({ fs: spy.fs }) });
  view.send({ type: 'address', generation: 1, requestId: 'slow', path: 'a.txt' });
  await entered.promise;
  fake.threads.S = checkoutOf(other);
  fake.emit('S', 'turn-1');
  fake.emit('S', null);
  await waitFor(() => view.lastRoot().path === other, '根目录换了');
  gate.resolve();
  const reply = await view.answer('slow');
  assert.deepEqual([reply.error?.code, reply.path], ['no_root', undefined]);
  assert.equal((await address(view, 'a.txt')).path, join(other, 'a.txt'), '之后按新的工作目录回');
});

test('回大小：普通文件是它自己的字节数，指到里面的链接回目标的', async t => {
  const { root } = await repo(t);
  await writeFile(join(root, 'data.bin'), 'x'.repeat(1234));
  await symlink('data.bin', join(root, 'short'));
  const view = await started(fakeCoda({ S: checkoutOf(root) }));
  assert.equal((await address(view, 'data.bin')).size, 1234);
  assert.equal((await address(view, 'short')).size, 1234);
});
