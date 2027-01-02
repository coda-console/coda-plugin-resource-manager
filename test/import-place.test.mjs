// 导入的落位（docs/design/phase-9.md 第 5 节）：跨盘准备、不支持硬链接、和作废抢先后。跨盘、挂住、失败用换掉的文件系统调用造。
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { IMPORT_CHUNK } from '../view/protocol.mjs';
import { deferred, flush } from './support/fake.mjs';
import { bytes, failWith, importing, isTemp, listed, onHandle } from './support/importing.mjs';

const fromState = path => path.includes('/state/import/');
// 状态目录和目标不在同一个盘：从状态目录直接硬链接回 EXDEV。
const acrossDisks = (link, from, to) => {
  if (fromState(from)) throw failWith('EXDEV');
  return link(from, to);
};
const DATA = bytes(IMPORT_CHUNK * 2 + 77);

// 传完到只差 done。
async function received(h, name = 'a.bin', data = DATA) {
  const token = await h.grant(name, data);
  for (let at = 0; at < data.length; at += IMPORT_CHUNK) await h.chunk(token, at, data.subarray(at, at + IMPORT_CHUNK));
  return token;
}

for (const [how, hooks] of Object.entries({
  设备号不同: { lstat: async (lstat, path) => { const info = await lstat(path); if (path.endsWith('/repo/dir')) info.dev += 1; return info; } },
  硬链接回EXDEV: { link: acrossDisks },
})) {
  test(`跨盘（${how}）：先在目标文件夹里备一份，记好位置才往里写，放好后不留东西`, async t => {
    const seen = [];
    const all = { ...hooks };
    all.open = onHandle(isTemp, 'write', async (write, ...args) => {
      if (!seen.length) {
        const records = (await h.left()).filter(name => name.endsWith('.json'));
        const record = JSON.parse(await readFile(join(h.state, 'import', records[0]), 'utf8'));
        const [temp] = await listed(h.dir);
        const info = await stat(join(h.dir, temp));
        assert.deepEqual([records.length, record.root, record.dir.path, record.file.ino, info.size], [1, h.root, h.dir, info.ino, 0]);
      }
      seen.push(args[2]);
      return write(...args);
    });
    const h = await importing(t, { hooks: all });
    const token = await received(h);
    const reply = await h.done(token, DATA);
    assert.deepEqual(reply.body, { name: 'a.bin', path: 'dir/a.bin' });
    assert.ok(seen.length >= 3, '一段一段复制');
    assert.deepEqual(await listed(h.dir), ['a.bin']);
    assert.ok((await h.read('dir/a.bin')).equals(DATA));
    assert.equal((await stat(join(h.dir, 'a.bin'))).nlink, 1);
    assert.deepEqual(await h.left(), []);
    assert.deepEqual((await h.done(token, DATA)).body, reply.body);
  });
}

for (const [where, cross] of Object.entries({ 同一个盘: false, 跨盘: true })) {
  test(`目标盘不支持硬链接（${where}）：unsupported，临时文件和半截都删掉`, async t => {
    let links = 0;
    const link = (original, from, to) => {
      if (cross && fromState(from)) throw failWith('EXDEV');
      links++;
      throw failWith('ENOTSUP');
    };
    const h = await importing(t, { hooks: { link } });
    const token = await received(h);
    for (let i = 0; i < 2; i++) {
      const reply = await h.done(token, DATA);
      assert.deepEqual([reply.status, reply.code], [422, 'unsupported']);
    }
    assert.equal(links, 1);
    assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
  });
}

test('复制到一半失败：目标里不留东西，半截留着，重发 done 放好', async t => {
  let writes = 0;
  const hooks = { link: acrossDisks };
  hooks.open = onHandle(isTemp, 'write', (write, ...args) => {
    if (++writes === 2) throw failWith('ENOSPC');
    return write(...args);
  });
  const h = await importing(t, { hooks });
  const token = await received(h);
  const reply = await h.done(token, DATA);
  assert.deepEqual([reply.status, reply.code], [507, 'no_space']);
  assert.deepEqual(await listed(h.dir), []);
  assert.deepEqual((await h.left()).map(name => name.split('.')[1]), ['part']);
  assert.equal((await h.done(token, DATA)).body.name, 'a.bin');
  assert.deepEqual(await listed(h.dir), ['a.bin']);
  assert.deepEqual(await h.left(), []);
});

test('复制到一半取消：停下来，没有落位，目标和状态目录都清干净', async t => {
  const gate = deferred(), entered = deferred();
  let writes = 0, links = 0;
  const hooks = { link: (link, from, to) => { links++; return acrossDisks(link, from, to); } };
  hooks.open = onHandle(isTemp, 'write', async (write, ...args) => {
    if (++writes === 1) { entered.resolve(); await gate.promise; }
    return write(...args);
  });
  const h = await importing(t, { hooks });
  const token = await received(h);
  const finishing = h.done(token, DATA);
  await entered.promise;
  const cancelling = h.view.cancel(token);
  gate.resolve();
  assert.equal(await cancelling, null);
  assert.equal((await finishing).code, 'gone');
  assert.deepEqual([writes, links], [1, 1], '作废后不再复制下一段，也不再发硬链接');
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('复制到一半目标目录被换成另一个：target_gone，新目录里没有东西', async t => {
  let swapped = false;
  const hooks = { link: acrossDisks };
  hooks.open = onHandle(isTemp, 'write', async (write, ...args) => {
    if (!swapped) {
      swapped = true;
      await rename(h.dir, join(h.root, 'old'));
      await mkdir(h.dir);
    }
    return write(...args);
  });
  const h = await importing(t, { hooks });
  const token = await received(h);
  assert.equal((await h.done(token, DATA)).code, 'target_gone');
  assert.deepEqual(await listed(h.dir), []);
  assert.equal(h.placed.length, 0);
  assert.equal((await h.done(token, DATA)).body.name, 'a.bin', '重试放进现在的目录');
  assert.deepEqual(await listed(h.dir), ['a.bin']);
});

test('临时文件被换成别人的：不拿它落位，也不删它', async t => {
  let swapped = null;
  const hooks = { link: acrossDisks };
  hooks.open = onHandle(isTemp, 'sync', async sync => {
    await sync();
    [swapped] = await listed(h.dir);
    await writeFile(join(h.dir, 'mine'), 'user');
    await rename(join(h.dir, 'mine'), join(h.dir, swapped));
  });
  const h = await importing(t, { hooks });
  const token = await received(h);
  assert.equal((await h.done(token, DATA)).code, 'io_error');
  assert.deepEqual(await listed(h.dir), [swapped]);
  assert.equal(String(await h.read(`dir/${swapped}`)), 'user');
  assert.deepEqual((await h.left()).filter(name => name.endsWith('.json')), []);
});

for (const cross of [false, true]) {
  const where = cross ? '跨盘' : '同一个盘';
  test(`硬链接成功，之后删半截和临时文件失败（${where}）：照样回成功，done 重发一样，只有一份；清理时再删`, async t => {
    let broken = true;
    const clock = { ahead: 0 };
    const hooks = {
      unlink: (unlink, path) => { if (broken && (fromState(path) || isTemp(path))) throw failWith('EACCES'); return unlink(path); },
      ...(cross ? { link: acrossDisks } : {}),
    };
    const h = await importing(t, { hooks, now: () => Date.now() + clock.ahead });
    const token = await received(h);
    const reply = await h.done(token, DATA);
    assert.deepEqual([reply.status, reply.body], [200, { name: 'a.bin', path: 'dir/a.bin' }]);
    assert.deepEqual((await h.done(token, DATA)).body, reply.body);
    assert.equal((await listed(h.dir)).filter(name => !name.endsWith('.part')).length, 1);
    assert.equal((await listed(h.dir)).length, cross ? 2 : 1);
    assert.equal((await h.left()).length, cross ? 2 : 1);
    broken = false;
    clock.ahead = 2 * 60 * 60 * 1000;
    await h.imports.sweep();
    assert.deepEqual(await listed(h.dir), ['a.bin']);
    assert.ok((await h.read('dir/a.bin')).equals(DATA));
    assert.deepEqual(await h.left(), []);
    assert.deepEqual((await h.done(token, DATA)).body, reply.body, '结果留到口令作废');
  });
}

// exFAT、FAT：空文件共用一个占位的 inode，写进内容才换成自己的。
function placeholderInodes(hooks) {
  const fake = info => { if (info.size === 0) info.ino = 1; return info; };
  const { open: opened = (open, ...args) => open(...args) } = hooks;
  return {
    ...hooks,
    lstat: async (lstat, path) => { const info = await lstat(path); return isTemp(path) ? fake(info) : info; },
    open: async (open, path, ...args) => {
      const handle = await opened(open, path, ...args);
      if (isTemp(path)) { const original = handle.stat.bind(handle); handle.stat = async () => fake(await original()); }
      return handle;
    },
  };
}

test('空文件 inode 是占位值的盘：照样放好；0 字节的也行', async t => {
  const h = await importing(t, { hooks: placeholderInodes({ link: acrossDisks }) });
  for (const [name, data] of [['a.bin', DATA], ['empty', Buffer.alloc(0)]]) {
    const token = await received(h, name, data);
    assert.equal((await h.done(token, data)).body.name, name);
    assert.ok((await h.read(`dir/${name}`)).equals(data));
  }
  assert.deepEqual([await listed(h.dir), await h.left()], [['a.bin', 'empty'], []]);
});

test('空文件 inode 是占位值的盘：不支持硬链接、第一段写到一半失败，目标里都不留东西', async t => {
  let failWrite = false;
  const link = (original, from, to) => { throw failWith(fromState(from) ? 'EXDEV' : 'ENOTSUP'); };
  const open = onHandle(isTemp, 'write', async (write, buffer, offset, length, position) => {
    if (!failWrite) return write(buffer, offset, length, position);
    await write(buffer, offset, 10, position);
    throw failWith('ENOSPC');
  });
  const h = await importing(t, { hooks: placeholderInodes({ link, open }) });
  for (const [expected, fail] of [['unsupported', false], ['no_space', true]]) {
    failWrite = fail;
    const token = await received(h);
    assert.equal((await h.done(token, DATA)).code, expected);
    assert.deepEqual(await listed(h.dir), [], expected);
    await h.view.revoke();
    assert.deepEqual(await h.left(), [], expected);
  }
});

test('空文件 inode 是占位值的盘：当场删不掉的，记录里是写入后的 inode，清理时删得掉', async t => {
  let broken = true;
  const clock = { ahead: 0 };
  const h = await importing(t, { now: () => Date.now() + clock.ahead, hooks: placeholderInodes({
    link: (link, from, to) => { throw failWith(fromState(from) ? 'EXDEV' : 'ENOTSUP'); },
    unlink: (unlink, path) => { if (broken && isTemp(path)) throw failWith('EACCES'); return unlink(path); },
  }) });
  const token = await received(h);
  await h.done(token, DATA);
  assert.equal((await listed(h.dir)).length, 1);
  broken = false;
  clock.ahead = 2 * 60 * 60 * 1000;
  await h.imports.sweep();
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

// 在提交前的某一步挂住，作废或取消，放开以后不能再发硬链接。
const GATES = {
  核对目标目录: { cross: false, hooks: (pause, count = { n: 0 }) => ({
    lstat: async (lstat, path) => { if (path.endsWith('/repo/dir') && ++count.n === 3) await pause(); return lstat(path); },
  }) },
  核对临时文件: { cross: true, hooks: (pause, count = { n: 0 }) => ({
    lstat: async (lstat, path) => { if (isTemp(path) && ++count.n === 1) await pause(); return lstat(path); },
  }) },
};
for (const [step, { cross, hooks }] of Object.entries(GATES)) {
  for (const how of ['作废', '取消']) {
    test(`${step}的途中${how}：没有发出硬链接`, async t => {
      const gate = deferred(), entered = deferred();
      const issued = [];
      const h = await importing(t, { hooks: {
        ...hooks(() => { entered.resolve(); return gate.promise; }),
        link: (link, from, to) => {
          if (cross && fromState(from)) throw failWith('EXDEV');
          issued.push(to);
          return link(from, to);
        },
      } });
      // 第 1 次 lstat 目标是发口令，第 2 次是落位第 2 步，第 3 次是提交前核对。
      const token = await received(h);
      const finishing = h.done(token, DATA);
      await entered.promise;
      const ending = how === '取消' ? h.view.cancel(token) : h.view.revoke();
      gate.resolve();
      assert.equal(await ending ?? null, null);
      assert.equal((await finishing).code, 'gone');
      await flush();
      assert.deepEqual(issued, []);
      assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
    });
  }
}

// 已经作废的，目标文件夹里连临时文件都不建。
for (const [label, data] of [['有内容', DATA], ['0 字节', Buffer.alloc(0)]]) {
  test(`跨盘（${label}）：解析目标的途中作废，不建临时文件`, async t => {
    const gate = deferred(), entered = deferred();
    let calls = 0, temps = 0;
    const h = await importing(t, { hooks: {
      lstat: async (lstat, path) => {
        const info = await lstat(path);
        if (path.endsWith('/repo/dir')) {
          info.dev += 1;
          if (++calls === 2) { entered.resolve(); await gate.promise; }
        }
        return info;
      },
      open: (open, path, ...args) => { if (isTemp(path)) temps++; return open(path, ...args); },
    } });
    const token = await received(h, 'a.bin', data);
    const finishing = h.done(token, data);
    await entered.promise;
    const ending = h.view.revoke();
    gate.resolve();
    await ending;
    assert.equal((await finishing).code, 'gone');
    assert.equal(temps, 0);
    assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
  });
}

test('硬链接在途时作废、回来是 EXDEV：不建临时文件', async t => {
  const gate = deferred(), entered = deferred();
  let temps = 0;
  const h = await importing(t, { hooks: {
    link: async () => { entered.resolve(); await gate.promise; throw failWith('EXDEV'); },
    open: (open, path, ...args) => { if (isTemp(path)) temps++; return open(path, ...args); },
  } });
  const token = await received(h);
  const finishing = h.done(token, DATA);
  await entered.promise;
  const ending = h.view.cancel(token);
  gate.resolve();
  assert.equal(await ending, null);
  assert.equal((await finishing).code, 'gone');
  assert.equal(temps, 0);
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('第一次硬链接在途时目标换成指向根外的链接、回来是 EXDEV：target_gone，根外什么都没有', async t => {
  const gate = deferred(), entered = deferred();
  let links = 0, temps = 0;
  const h = await importing(t, { hooks: {
    link: async () => { links++; entered.resolve(); await gate.promise; throw failWith('EXDEV'); },
    open: (open, path, ...args) => { if (isTemp(path)) temps++; return open(path, ...args); },
  } });
  const token = await received(h);
  const finishing = h.done(token, DATA);
  await entered.promise;
  await rm(h.dir, { recursive: true });
  await symlink(h.outside, h.dir);
  gate.resolve();
  assert.equal((await finishing).code, 'target_gone');
  assert.deepEqual([links, temps, await listed(h.outside)], [1, 0, []]);
});

// 最后一次作废检查和 link() 之间没有 await：让作废落在核对之后的每一个微任务上，发链接时都还没作废。
for (const [step, { cross }] of Object.entries(GATES)) {
  test(`作废落在${step}之后的任何时刻：发硬链接时一定还没作废`, async t => {
    let depth = 0, calls = 0, revoked = false;
    const issued = [];
    const after = (n, then) => queueMicrotask(() => (n ? after(n - 1, then) : then()));
    const h = await importing(t, { hooks: {
      lstat: async (lstat, path) => {
        const info = await lstat(path);
        const last = cross ? isTemp(path) : path.endsWith('/repo/dir') && ++calls === 3;
        if (last) after(depth, () => { revoked = true; h.view.revoke(); });
        return info;
      },
      link: (link, from, to) => {
        if (cross && fromState(from)) throw failWith('EXDEV');
        issued.push(revoked);
        return link(from, to);
      },
    } });
    const data = bytes(8);
    for (depth = 0; depth < 24; depth++) {
      calls = 0;
      revoked = false;
      const token = await received(h, 'a.bin', data);
      await h.done(token, data);
      await flush();
    }
    assert.ok(issued.length > 0 && issued.length < 24, '两边都碰到了');
    assert.ok(issued.every(late => !late), '作废以后没有再发');
  });
}

for (const how of ['取消', '作废']) {
  for (const taken of [false, true]) {
    const outcome = taken ? '回 EEXIST 的不算放好，也不发第二次' : '成功的照实算放好';
    test(`硬链接已经发出才${how}：${outcome}`, async t => {
      const gate = deferred(), entered = deferred();
      let links = 0;
      const h = await importing(t, { hooks: { link: async (link, from, to) => {
        links++;
        const issued = taken ? null : link(from, to);
        entered.resolve();
        await gate.promise;
        return issued ?? link(from, to);
      } } });
      const data = bytes(20);
      const token = await received(h, 'a.bin', data);
      const finishing = h.done(token, data);
      await entered.promise;
      if (taken) await writeFile(join(h.dir, 'a.bin'), 'user');
      let settled = false;
      const ending = (how === '取消' ? h.view.cancel(token) : h.view.revoke()).then(value => { settled = true; return value; });
      await flush();
      assert.equal(settled, false, '等发出去的那次有结果');
      gate.resolve();
      const placed = await ending;
      const reply = await finishing;
      await flush();
      assert.equal(links, 1);
      assert.deepEqual(await listed(h.dir), ['a.bin']);
      assert.equal(String(await h.read('dir/a.bin')), taken ? 'user' : String(data));
      assert.equal(h.placed.length, taken ? 0 : 1);
      if (how === '取消') assert.deepEqual(placed, taken ? null : { name: 'a.bin', path: 'dir/a.bin' });
      if (taken) assert.equal(reply.code, 'gone'); else assert.deepEqual(reply.body, { name: 'a.bin', path: 'dir/a.bin' });
      assert.deepEqual(await h.left(), []);
      assert.equal((await h.done(token, data)).code, 'gone');
    });
  }
}
