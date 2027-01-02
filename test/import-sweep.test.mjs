// 导入的清理（docs/design/phase-9.md 第 6 节）：超过 1 小时的删掉；目标文件夹里的临时文件证明是自己建的才删。
import assert from 'node:assert/strict';
import { mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { IMPORT_CHUNK } from '../view/protocol.mjs';
import { deferred } from './support/fake.mjs';
import { bytes, failWith, importing, isTemp, listed, onHandle } from './support/importing.mjs';

const HOUR = 60 * 60 * 1000;
const fromState = path => path.includes('/state/import/');
const DATA = bytes(100);

// 造一份没删掉的临时文件：跨盘，落位时磁盘满，删临时文件时没有权限。
async function leftover(t, dir = 'dir') {
  const clock = { ahead: 0 }, broken = { unlink: true };
  const h = await importing(t, { now: () => Date.now() + clock.ahead, hooks: {
    link: (link, from, to) => { throw failWith(fromState(from) ? 'EXDEV' : 'ENOSPC'); },
    unlink: (unlink, path) => { if (broken.unlink && isTemp(path)) throw failWith('EACCES'); return unlink(path); },
  } });
  await mkdir(join(h.root, dir), { recursive: true });
  const token = await h.grant('a.bin', DATA, dir);
  assert.equal((await h.upload(token, DATA)).code, 'no_space');
  const [name] = await listed(join(h.root, dir));
  broken.unlink = false;
  return { ...h, clock, token, name, kinds: async () => (await h.left()).map(entry => entry.split('.')[1]).sort() };
}

const age = path => utimes(path, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));

test('当场删不掉的记录留着；1 小时内的不动，超过的连同临时文件和半截删掉，停住的上传作废', async t => {
  const h = await leftover(t);
  assert.deepEqual(await h.kinds(), ['json', 'part']);
  h.clock.ahead = HOUR - 60_000;
  await h.imports.sweep();
  assert.deepEqual([await h.kinds(), await listed(h.dir)], [['json', 'part'], [h.name]]);
  h.clock.ahead = HOUR + 60_000;
  await h.imports.sweep();
  assert.deepEqual([await h.left(), await listed(h.dir)], [[], []]);
  assert.equal((await h.done(h.token, DATA)).code, 'gone', '之后重试就从头传');
});

test('旧的删、新的留，不认识的名字不碰', async t => {
  const h = await importing(t);
  const state = join(h.state, 'import');
  await mkdir(state, { recursive: true });
  const old = 'a'.repeat(32), fresh = 'b'.repeat(32);
  const others = ['notes.txt', `${old}.tmp`, 'abc.part', `${old}.part.bak`, `x${old}.json`];
  for (const name of [`${old}.part`, `${old}.json`, `${fresh}.part`, `${fresh}.json`, ...others]) await writeFile(join(state, name), '{');
  for (const name of [`${old}.part`, `${old}.json`, ...others]) await age(join(state, name));
  await h.imports.sweep();
  assert.deepEqual(await h.left(), [`${fresh}.json`, `${fresh}.part`, ...others].sort(), '写到一半的旧记录也删');
});

test('记录旧了但临时文件还在写：不删', async t => {
  const h = await leftover(t);
  for (const name of await h.left()) if (name.endsWith('.json')) await age(join(h.state, 'import', name));
  await h.imports.sweep();
  assert.deepEqual([await h.kinds(), await listed(h.dir)], [['json', 'part'], [h.name]]);
});

test('还没导入过：清理什么都不建', async t => {
  const h = await importing(t);
  await h.imports.sweep();
  assert.deepEqual(await listed(h.state), []);
});

test('正在做事的上传不当作停住', async t => {
  const gate = deferred(), entered = deferred();
  const clock = { ahead: 0 };
  const hooks = { link: async (link, from, to) => { entered.resolve(); await gate.promise; return link(from, to); } };
  const h = await importing(t, { hooks, now: () => Date.now() + clock.ahead });
  const token = await h.grant('a.bin', DATA);
  await h.chunk(token, 0, DATA);
  const finishing = h.done(token, DATA);
  await entered.promise;
  clock.ahead = 2 * HOUR;
  await h.imports.sweep();
  gate.resolve();
  assert.equal((await finishing).body.name, 'a.bin');
  assert.deepEqual([await listed(h.dir), await h.left()], [['a.bin'], []]);
});

// 目标文件夹里的东西变了样：有一样对不上就不碰，只删记录。每种返回「应当还在的文件」。
const CHANGES = {
  目录换成了另一个: async h => {
    // 原来的临时文件挪进新目录：名字和文件都对得上，只有目录不是记录的那个。
    const name = await tempIn(h.dir);
    await rename(h.dir, join(h.root, 'old'));
    await mkdir(h.dir);
    await rename(join(h.root, 'old', name), join(h.dir, name));
    return join(h.dir, name);
  },
  目录移到根外原处换成链接: async h => {
    const name = await tempIn(h.dir);
    await rename(h.dir, join(h.outside, 'moved'));
    await symlink(join(h.outside, 'moved'), h.dir);
    return join(h.outside, 'moved', name);
  },
  根目录换成链接: async h => {
    const name = await tempIn(h.dir);
    await rename(h.root, join(h.outside, 'root'));
    await symlink(join(h.outside, 'root'), h.root);
    return join(h.outside, 'root', 'dir', name);
  },
  同名文件换成了用户的: async h => {
    const name = await tempIn(h.dir);
    await writeFile(join(h.dir, 'mine'), 'user');
    await rename(join(h.dir, 'mine'), join(h.dir, name));
    return join(h.dir, name);
  },
  换成指向用户文件的链接: async h => {
    const name = await tempIn(h.dir);
    await writeFile(join(h.dir, 'mine'), 'user');
    await rm(join(h.dir, name));
    await symlink('mine', join(h.dir, name));
    return join(h.dir, name);
  },
};
const tempIn = async dir => (await listed(dir)).find(name => isTemp(`/${name}`));

for (const [label, change] of Object.entries(CHANGES)) {
  test(`定时清理：${label}，不删`, async t => {
    const h = await leftover(t);
    const kept = await change(h);
    h.clock.ahead = 2 * HOUR;
    await h.imports.sweep();
    assert.equal((await listed(join(kept, '..'))).includes(kept.split('/').pop()), true);
    assert.deepEqual(await h.left(), []);
  });

  test(`当场清理：${label}，不删`, async t => {
    let kept = null;
    const hooks = { link: (link, from, to) => { if (fromState(from)) throw failWith('EXDEV'); return link(from, to); } };
    hooks.open = onHandle(isTemp, 'sync', async sync => { await sync(); kept = await change(h); });
    const h = await importing(t, { hooks });
    const data = bytes(IMPORT_CHUNK);
    const token = await h.grant('a.bin', data);
    const reply = await h.upload(token, data);
    assert.ok(reply.code, `不该放好：${label}`);
    assert.equal((await listed(join(kept, '..'))).includes(kept.split('/').pop()), true);
    assert.deepEqual((await h.left()).filter(name => name.endsWith('.json')), []);
  });
}

test('上层目录移到根外原处换成链接：路径、设备号、inode 都还对得上，靠真实路径认出来，不删', async t => {
  const h = await leftover(t, 'dir/sub');
  await rename(h.dir, join(h.outside, 'moved'));
  await symlink(join(h.outside, 'moved'), h.dir);
  h.clock.ahead = 2 * HOUR;
  await h.imports.sweep();
  assert.deepEqual(await listed(join(h.outside, 'moved', 'sub')), [h.name]);
  assert.deepEqual(await h.left(), []);
});
