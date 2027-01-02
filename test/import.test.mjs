// 导入文件的模块（lib/import.mjs，设计见 docs/design/phase-9.md 第 4～6 节）：收片和落位。每条都看磁盘。
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { createImports, numbered } from '../lib/import.mjs';
import { createMedia } from '../lib/media.mjs';
import { IMPORT_CHUNK, IMPORT_LIMIT, importUrl } from '../view/protocol.mjs';
import { deferred, flush, tempDir, waitFor } from './support/fake.mjs';
import { bytes, failWith, fakeTimers, importing, listed, onHandle, sha256 } from './support/importing.mjs';

const code = expected => error => error.code === expected;

test('服务地址：参数都在查询串里', () => {
  assert.equal(importUrl('tok', { at: 0 }), 'coda-view://service/import/tok?at=0');
  assert.equal(importUrl('tok', { done: 'ab' }), 'coda-view://service/import/tok?done=ab');
});

test('分片传完落位：内容一字不差、权限按系统默认、修改时间是放进来的时间、状态目录清干净', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK * 2 + 123);
  const before = Date.now() - 2000;
  const token = await h.grant('报告.pdf', data);
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.deepEqual(await listed(h.dir), [], '传完之前目标里什么都没有');
  const reply = await h.upload(token, data);
  assert.deepEqual([reply.status, reply.body], [200, { name: '报告.pdf', path: 'dir/报告.pdf' }]);
  assert.deepEqual(await listed(h.dir), ['报告.pdf']);
  assert.ok((await h.read('dir/报告.pdf')).equals(data));
  const info = await stat(join(h.dir, '报告.pdf'));
  assert.equal(info.mode & 0o777, 0o666 & ~process.umask());
  assert.equal(info.nlink, 1, '半截文件那个名字删掉了');
  assert.ok(info.mtimeMs >= before);
  assert.deepEqual(await h.left(), []);
  assert.equal((await stat(join(h.state, 'import'))).mode & 0o777, 0o700);
  assert.equal(h.placed.length, 1);
});

test('0 字节照样放；放到最外层时 path 就是名字', async t => {
  const h = await importing(t);
  const token = await h.grant('empty', Buffer.alloc(0), '');
  assert.deepEqual((await h.done(token, Buffer.alloc(0))).body, { name: 'empty', path: 'empty' });
  assert.deepEqual(await listed(h.root), ['dir', 'empty']);
  assert.equal((await h.read('empty')).length, 0);
  assert.deepEqual(await h.left(), []);
});

test('大小：正好 256 MiB 发口令，多一个字节 too_large，不是非负整数的 invalid', async t => {
  const h = await importing(t);
  const ask = size => h.view.grant(h.root, { dir: 'dir', name: 'big', size });
  assert.equal(IMPORT_LIMIT, 256 * 1024 * 1024);
  assert.match(await ask(IMPORT_LIMIT), /^[0-9a-f]{32}$/);
  await assert.rejects(ask(IMPORT_LIMIT + 1), code('too_large'));
  for (const size of [-1, 1.5, '3', undefined]) await assert.rejects(ask(size), code('invalid'), String(size));
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('同一片重发不写两遍，跳一片不写，没收满就 done 回 at，done 重发是同一个结果', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK * 2 + 10);
  const token = await h.grant('a.bin', data);
  const first = data.subarray(0, IMPORT_CHUNK), second = data.subarray(IMPORT_CHUNK, IMPORT_CHUNK * 2), last = data.subarray(IMPORT_CHUNK * 2);
  assert.deepEqual((await h.chunk(token, 0, first)).body, { at: IMPORT_CHUNK });
  assert.deepEqual((await h.chunk(token, 0, bytes(IMPORT_CHUNK, 9))).body, { at: IMPORT_CHUNK }, '重发的不写，内容不一样也不写');
  assert.deepEqual((await h.chunk(token, IMPORT_CHUNK * 2, last)).body, { at: IMPORT_CHUNK }, '跳了一片');
  assert.equal((await stat(join(h.state, 'import', (await h.left())[0]))).size, IMPORT_CHUNK);
  assert.deepEqual((await h.done(token, data)).body, { at: IMPORT_CHUNK });
  assert.deepEqual(await listed(h.dir), []);
  await h.chunk(token, IMPORT_CHUNK, second);
  await h.chunk(token, IMPORT_CHUNK * 2, last);
  const reply = await h.done(token, data);
  assert.deepEqual(reply.body, { name: 'a.bin', path: 'dir/a.bin' });
  assert.deepEqual((await h.done(token, data)).body, reply.body);
  assert.deepEqual((await h.chunk(token, data.length, Buffer.from('x'))).body, { at: data.length }, '放好以后不再写');
  assert.deepEqual(await listed(h.dir), ['a.bin']);
  assert.ok((await h.read('dir/a.bin')).equals(data));
  assert.equal(h.placed.length, 1);
  assert.deepEqual(await h.left(), []);
});

test('正文断在半路：什么都不写，重发照常', async t => {
  const h = await importing(t);
  const data = bytes(4000);
  const token = await h.grant('a.bin', data);
  const { req } = h.raw(`${token}?at=0`, { 'content-length': String(data.length) });
  await new Promise(done => req.write(data.subarray(0, 1000), done));
  await flush();
  req.destroy();
  await flush();
  assert.deepEqual(await h.left(), [], '半截的一片没有写');
  assert.deepEqual((await h.upload(token, data)).body, { name: 'a.bin', path: 'dir/a.bin' });
  assert.ok((await h.read('dir/a.bin')).equals(data));
});

test('超过一片的正文不等发完就拒；超过报的大小的拒；at 不是数字、没带参数的拒', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK * 2);
  const token = await h.grant('a.bin', data);
  const { req, answer } = h.raw(`${token}?at=0`, { 'transfer-encoding': 'chunked' });
  req.write(bytes(IMPORT_CHUNK + 1)); // 不 end
  const reply = await answer;
  assert.deepEqual([reply.status, reply.code], [413, 'too_large']);
  req.destroy();
  assert.deepEqual(await h.left(), []);

  const small = await h.grant('b.bin', bytes(10));
  assert.deepEqual([(await h.chunk(small, 0, bytes(11))).code, await h.left()], ['too_large', []]);
  for (const query of ['', '?at=', '?at=-1', '?at=1.5']) {
    const bad = await h.send(`${small}${query}`, { body: 'x' });
    assert.deepEqual([bad.status, bad.code], [400, 'invalid'], query);
  }
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('写到一半失败：已收字节数和哈希不动，重发盖着写', async t => {
  let fail = true;
  const hooks = {};
  hooks.open = onHandle(path => path.endsWith('.part'), 'write', async (write, buffer, offset, length, position) => {
    if (!fail) return write(buffer, offset, length, position);
    fail = false;
    await write(buffer, offset, length >> 1, position);
    throw failWith('ENOSPC');
  });
  const h = await importing(t, { hooks });
  const data = bytes(3000);
  const token = await h.grant('a.bin', data);
  const failed = await h.chunk(token, 0, data);
  assert.deepEqual([failed.status, failed.code], [507, 'no_space']);
  assert.deepEqual((await h.upload(token, data)).body, { name: 'a.bin', path: 'dir/a.bin' });
  assert.ok((await h.read('dir/a.bin')).equals(data));
  assert.deepEqual(await h.left(), []);
});

test('前后内容不是同一份：mismatch，目标里什么都没有，半截也没了，done 重发还是 mismatch', async t => {
  const h = await importing(t);
  const data = bytes(2000);
  const token = await h.grant('a.bin', data);
  await h.chunk(token, 0, data);
  for (let i = 0; i < 2; i++) {
    const reply = await h.done(token, bytes(2000, 7));
    assert.deepEqual([reply.status, reply.code], [422, 'mismatch']);
  }
  assert.equal((await h.chunk(token, 0, data)).code, 'mismatch');
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('重名加序号，已有的文件一个字节不变', async t => {
  const h = await importing(t);
  const old = { '报告.pdf': 'old-1', '报告 2.pdf': 'old-2', Makefile: 'old-m', '.env': 'old-e', 'a.tar.gz': 'old-t' };
  for (const [name, content] of Object.entries(old)) await writeFile(join(h.dir, name), content);
  await mkdir(join(h.dir, 'folder'));
  await symlink('nowhere', join(h.dir, 'dangling'));
  const put = async name => (await h.upload(await h.grant(name, Buffer.from(`new ${name}`)), Buffer.from(`new ${name}`))).body.name;
  assert.deepEqual([await put('报告.pdf'), await put('报告.pdf')], ['报告 3.pdf', '报告 4.pdf']);
  assert.equal(await put('Makefile'), 'Makefile 2');
  assert.equal(await put('.env'), '.env 2');
  assert.equal(await put('a.tar.gz'), 'a.tar 2.gz');
  assert.equal(await put('folder'), 'folder 2', '同名的文件夹也算重名');
  assert.equal(await put('dangling'), 'dangling 2', '失效的链接不跟过去');
  for (const [name, content] of Object.entries(old)) assert.equal(String(await h.read(`dir/${name}`)), content, name);
  assert.equal((await listed(h.dir)).length, 5 + 2 + 7);
  assert.deepEqual(await h.left(), []);
});

test('大小写：由文件系统说重不重名', async t => {
  const h = await importing(t);
  await writeFile(join(h.dir, 'Note.txt'), 'old');
  const insensitive = await stat(join(h.dir, 'note.TXT')).then(() => true, () => false);
  const data = Buffer.from('new');
  const reply = await h.upload(await h.grant('note.TXT', data), data);
  assert.equal(reply.body.name, insensitive ? 'note 2.TXT' : 'note.TXT');
  assert.equal(String(await h.read('dir/Note.txt')), 'old');
  assert.equal((await listed(h.dir)).length, 2);
});

test('长名字：加序号超过 255 字节时从主名末尾按整个字符截短', async t => {
  const h = await importing(t);
  const name = `${'长'.repeat(83)}ab.pdf`; // 249 + 2 + 4 = 255 字节
  assert.equal(Buffer.byteLength(name), 255);
  await writeFile(join(h.dir, name), 'old');
  const data = Buffer.from('new');
  const reply = await h.upload(await h.grant(name, data), data);
  assert.equal(reply.body.name, `${'长'.repeat(83)} 2.pdf`);
  assert.ok(Buffer.byteLength(reply.body.name) <= 255);
  assert.equal(String(await h.read(`dir/${name}`)), 'old');
  assert.equal(String(await h.read(`dir/${reply.body.name}`)), 'new');
  // 后缀长到放不下序号的，当没有后缀，照样能停下来。
  const next = numbered(`a.${'x'.repeat(253)}`, 2);
  assert.ok(Buffer.byteLength(next) <= 255 && next.startsWith('a.x') && next.endsWith(' 2'), next.slice(0, 8));
  assert.equal(numbered(`ab.${'长'.repeat(84)}`, 2), ` 2.${'长'.repeat(84)}`, '主名截没了，后缀还在');
  assert.equal(numbered('😀'.repeat(63) + '.md', 10), `${'😀'.repeat(62)} 10.md`);
});

test('两份同名的同时落位，各得一个名字', async t => {
  const gate = deferred();
  let waiting = 0;
  const h = await importing(t, { hooks: { link: async (link, from, to) => { if (++waiting === 2) gate.resolve(); await gate.promise; return link(from, to); } } });
  const other = h.imports.view();
  const one = Buffer.from('one'), two = Buffer.from('two-two');
  const a = await h.grant('a.txt', one), b = await h.grant('a.txt', two, 'dir', other);
  await h.chunk(a, 0, one);
  await h.chunk(b, 0, two);
  const replies = await Promise.all([h.done(a, one), h.done(b, two)]);
  assert.deepEqual(replies.map(r => r.body.name).sort(), ['a 2.txt', 'a.txt']);
  assert.equal(String(await h.read(`dir/${replies[0].body.name}`)), 'one');
  assert.equal(String(await h.read(`dir/${replies[1].body.name}`)), 'two-two');
  assert.deepEqual(await h.left(), []);
});

test('试到 1000 还重名：exists，已有的不动，半截留着', async t => {
  const h = await importing(t);
  await Promise.all(Array.from({ length: 1000 }, (_, i) => writeFile(join(h.dir, numbered('a.txt', i + 1)), 'old')));
  const data = Buffer.from('new');
  const token = await h.grant('a.txt', data);
  const reply = await h.upload(token, data);
  assert.deepEqual([reply.status, reply.code], [409, 'exists']);
  assert.equal((await listed(h.dir)).length, 1000);
  assert.equal((await h.left()).length, 1);
  await h.view.revoke();
  assert.deepEqual(await h.left(), []);
});

test('文件名：带 /、..、控制字符、空、过长的不行；名字规范成 NFC', async t => {
  const h = await importing(t);
  const ask = name => h.view.grant(h.root, { dir: 'dir', name, size: 0 });
  for (const name of ['', '.', '..', 'a/b', '../a', '/a', 'a\u0000b', 'a\nb', 'a\u007f', '长'.repeat(86), 7, undefined]) {
    await assert.rejects(ask(name), code('invalid'), JSON.stringify(name));
  }
  const decomposed = 'e\u0301.txt';
  const token = await ask(decomposed);
  assert.equal((await h.done(token, Buffer.alloc(0))).body.name, decomposed.normalize('NFC'));
  assert.deepEqual((await listed(h.dir)).map(name => name.normalize('NFC')), ['é.txt']);
});

test('目标目录：跑到根外、指向外面的链接、是文件、不存在，都不发口令', async t => {
  const h = await importing(t);
  await symlink(h.outside, join(h.root, 'out'));
  await writeFile(join(h.root, 'file'), '');
  const ask = dir => h.view.grant(h.root, { dir, name: 'a', size: 0 });
  for (const dir of ['..', '../outside', '/tmp', 'dir\u0000', 7]) await assert.rejects(ask(dir), code('invalid'), String(dir));
  for (const dir of ['out', 'file', 'nope', 'file/x']) await assert.rejects(ask(dir), code('target_gone'), dir);
  assert.deepEqual([await listed(h.outside), await h.left()], [[], []]);
});

test('传到一半目标被删、变成文件、变成指向外面的链接：target_gone，外面没有东西；目录回来后重发 done 放好', async t => {
  const h = await importing(t);
  const changes = {
    删掉: async () => {},
    变成文件: () => writeFile(h.dir, 'x'),
    链接到外面: () => symlink(h.outside, h.dir),
  };
  const data = bytes(100);
  for (const [label, change] of Object.entries(changes)) {
    const token = await h.grant(`${label}.bin`, data);
    await h.chunk(token, 0, data);
    await rm(h.dir, { recursive: true });
    await change();
    const reply = await h.done(token, data);
    assert.deepEqual([reply.status, reply.code], [409, 'target_gone'], label);
    assert.deepEqual(await listed(h.outside), [], label);
    assert.equal((await h.left()).length, 1, '半截留着');
    await rm(h.dir, { force: true });
    await mkdir(h.dir);
    assert.equal((await h.done(token, data)).body.name, `${label}.bin`, label);
    assert.deepEqual(await listed(h.dir), [`${label}.bin`]);
    assert.deepEqual(await h.left(), []);
  }
});

test('落位失败（没有权限）：半截留着，只重发 done 就行', async t => {
  let refuse = true;
  const h = await importing(t, { hooks: { link: (link, from, to) => { if (refuse) throw failWith('EACCES'); return link(from, to); } } });
  const data = bytes(50);
  const token = await h.grant('a.bin', data);
  const reply = await h.upload(token, data);
  assert.deepEqual([reply.status, reply.code], [403, 'denied']);
  assert.equal(reply.body.error.message, '没有权限');
  assert.ok(!reply.body.error.message.includes(h.base));
  assert.deepEqual([await listed(h.dir), (await h.left()).length], [[], 1]);
  refuse = false;
  assert.equal((await h.done(token, data)).body.name, 'a.bin');
  assert.deepEqual(await h.left(), []);
});

test('目标文件夹不让写：真实的权限错误回 denied', { skip: process.getuid?.() === 0 }, async t => {
  const h = await importing(t);
  await chmod(h.dir, 0o500);
  t.after(() => chmod(h.dir, 0o700).catch(() => {}));
  const data = bytes(10);
  const reply = await h.upload(await h.grant('a.bin', data), data);
  assert.equal(reply.code, 'denied');
  assert.deepEqual(await listed(h.dir), []);
});

test('作废以后旧口令收片和 done 都是 gone，没有文件冒出来；新发口令作废旧的', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK + 5);
  const old = await h.grant('a.bin', data);
  await h.chunk(old, 0, data.subarray(0, IMPORT_CHUNK));
  const fresh = await h.grant('b.bin', data);
  await flush();
  assert.deepEqual(await h.left(), [], '旧的半截删了');
  for (const reply of [await h.chunk(old, IMPORT_CHUNK, data.subarray(IMPORT_CHUNK)), await h.done(old, data)]) {
    assert.deepEqual([reply.status, reply.code], [404, 'gone']);
  }
  await h.chunk(fresh, 0, data.subarray(0, IMPORT_CHUNK));
  await h.view.revoke();
  assert.equal((await h.done(fresh, data)).code, 'gone');
  assert.equal((await h.done('nope', data)).code, 'gone');
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
  await assert.rejects(h.view.cancel(fresh), code('gone'));
});

test('作废时手上正在写：那一步和排在后面的都回 gone，写完才删半截', async t => {
  const gate = deferred(), entered = deferred();
  const hooks = { open: onHandle(path => path.endsWith('.part'), 'write', async (write, ...args) => { entered.resolve(); await gate.promise; return write(...args); }) };
  const h = await importing(t, { hooks });
  const data = bytes(IMPORT_CHUNK + 5);
  const token = await h.grant('a.bin', data);
  const writing = h.chunk(token, 0, data.subarray(0, IMPORT_CHUNK));
  await entered.promise;
  const queued = h.done(token, data);
  await flush();
  let cancelled = null;
  const cancelling = h.view.cancel(token).then(placed => { cancelled = { placed }; });
  await flush();
  assert.equal(cancelled, null, '取消等手上的那一步停下来');
  gate.resolve();
  await cancelling;
  assert.deepEqual(cancelled, { placed: null });
  assert.deepEqual([(await writing).code, (await queued).code], ['gone', 'gone']);
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
});

test('申请口令时目录还没解析完就又申请了一个：先前的回 gone，后面的照常', async t => {
  const gate = deferred();
  let held = true;
  const h = await importing(t, { hooks: { realpath: async (realpath, path) => { if (held) { held = false; await gate.promise; } return realpath(path); } } });
  const first = h.grant('a', Buffer.alloc(0));
  const second = await h.grant('b', Buffer.alloc(0));
  gate.resolve();
  await assert.rejects(first, code('gone'));
  assert.equal((await h.done(second, Buffer.alloc(0))).body.name, 'b');
  assert.deepEqual(await listed(h.dir), ['b']);
});

test('访客、好友、别的插件、没有 caller 的，不读正文就拒', async t => {
  const h = await importing(t);
  const data = bytes(100);
  const token = await h.grant('a.bin', data);
  const refused = [
    { local: true, principal: { owner: false } },
    { device: 'd', role: 'client', principal: { owner: false } },
    { device: 'd', friend: { machine: 'm' } },
    { device: 'd', delegatedFriend: { author: 'a' } },
    { plugin: 'other' },
    undefined,
  ];
  for (const caller of refused) {
    h.who.caller = caller;
    const { req, answer } = h.raw(`${token}?at=0`, { 'content-length': String(data.length) });
    req.flushHeaders(); // 正文一个字节都不发
    const reply = await answer;
    assert.deepEqual([reply.status, reply.code], [403, 'forbidden'], JSON.stringify(caller));
    if (!caller) assert.equal(reply.body.error.message, '这个版本的 Coda 不能导入');
    req.destroy();
    assert.equal((await h.done(token, data)).code, 'forbidden');
  }
  assert.deepEqual(await h.left(), []);
  const allowed = [{ local: true }, { device: 'd', role: 'client' }, { device: 'd', role: 'client', principal: { owner: true } }, { plugin: 'resource-manager' }];
  for (const caller of allowed) {
    h.who.caller = caller;
    assert.deepEqual((await h.chunk(token, 0, data)).body, { at: data.length }, JSON.stringify(caller));
  }
  assert.equal((await h.done(token, data)).body.name, 'a.bin');
});

test('只收 POST，别的方法也带跨源头', async t => {
  const h = await importing(t);
  const token = await h.grant('a', Buffer.alloc(0));
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
    const reply = await h.send(`${token}?done=${sha256('')}`, { method });
    assert.deepEqual([reply.status, reply.code], [405, 'invalid'], method);
  }
  assert.deepEqual(await listed(h.dir), []);
});

test('意料之外的错是 io_error，消息里没有路径', async t => {
  const h = await importing(t, { hooks: { link: () => { throw failWith('EIO'); } } });
  const data = bytes(10);
  const reply = await h.upload(await h.grant('a', data), data);
  assert.deepEqual([reply.status, reply.code, reply.body.error.message], [500, 'io_error', '写入失败']);
  assert.deepEqual(await listed(h.dir), []);
});

test('media 服务照旧只收 GET、HEAD，它的口令写不了', async t => {
  const root = await tempDir(t);
  await writeFile(join(root, 'a.mp3'), 'AUDIO');
  const media = createMedia(), server = createServer(media.handler);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const token = media.grant(root);
  const post = await fetch(`http://127.0.0.1:${server.address().port}/${token}/a.mp3`, { method: 'POST', body: 'zzz' });
  assert.equal(post.status, 405);
  assert.equal(String(await readFile(join(root, 'a.mp3'))), 'AUDIO');

  const h = await importing(t);
  const reply = await h.chunk(token, 0, Buffer.from('zzz'));
  assert.equal(reply.code, 'gone', '媒体口令在导入服务里不认');
});

test('没有状态目录时建模块不碰磁盘', () => {
  assert.doesNotThrow(() => createImports({ stateDir: undefined, self: 'resource-manager' }));
});

test('半截文件被外面清掉后这份上传是 gone，不会补出一个带空洞的', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK + 5);
  const token = await h.grant('a.bin', data);
  await h.chunk(token, 0, data.subarray(0, IMPORT_CHUNK));
  await rm(join(h.state, 'import'), { recursive: true });
  assert.equal((await h.chunk(token, IMPORT_CHUNK, data.subarray(IMPORT_CHUNK))).code, 'gone');
  assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
  await rename(h.dir, join(h.root, 'moved'));
  await assert.rejects(h.grant('a.bin', data), code('target_gone'));
});

// 发一片但只发前 sent 个字节，停住；处理函数接手了才返回。
async function stalled(h, token, at, data, sent) {
  const seen = h.who.seen;
  const request = h.raw(`${token}?at=${at}`, { 'content-length': String(data.length) });
  request.req.write(data.subarray(0, sent));
  await waitFor(() => h.who.seen > seen, '收片请求到了');
  return request;
}
const arrived = async (h, send) => {
  const seen = h.who.seen, reply = send();
  await waitFor(() => h.who.seen > seen, '请求到了');
  return { reply };
};

test('最后一片的正文还没到完、done 后到：放开以后先推进到末尾再落位', async t => {
  const h = await importing(t);
  const data = bytes(IMPORT_CHUNK + 100), tail = data.subarray(IMPORT_CHUNK);
  const token = await h.grant('a.bin', data);
  await h.chunk(token, 0, data.subarray(0, IMPORT_CHUNK));
  const last = await stalled(h, token, IMPORT_CHUNK, tail, 40);
  let finished = false;
  const done = await arrived(h, () => h.done(token, data).finally(() => { finished = true; }));
  await flush();
  assert.equal(finished, false, 'done 排在后面');
  assert.deepEqual(await listed(h.dir), []);
  last.req.end(tail.subarray(40));
  assert.deepEqual((await last.answer).body, { at: data.length });
  assert.equal((await done.reply).body.name, 'a.bin');
  assert.ok((await h.read('dir/a.bin')).equals(data));
});

for (const [how, end] of Object.entries({ 取消: (h, token) => h.view.cancel(token), 换会话: h => h.view.revoke() })) {
  test(`正文停住时${how}：不等它读完，这个请求和排着的都回 gone`, async t => {
    const h = await importing(t, { stallMs: 60_000 });
    const data = bytes(1000);
    const token = await h.grant('a.bin', data);
    const first = await stalled(h, token, 0, data, 100);
    const resent = await arrived(h, () => h.chunk(token, 0, data));
    const done = await arrived(h, () => h.done(token, data));
    const started = Date.now();
    assert.equal(await end(h, token) ?? null, null);
    const replies = await Promise.all([first.answer, resent.reply, done.reply]);
    assert.ok(Date.now() - started < 20_000, '没有等到正文的时限');
    assert.deepEqual(replies.map(reply => reply.code), ['gone', 'gone', 'gone']);
    assert.equal(replies[0].connection, 'close', '正文没读完，回完关连接');
    assert.deepEqual([await listed(h.dir), await h.left()], [[], []]);
  });
}

// 假定时器下的时限（默认值）。推进时间之前先等服务端真的读到了发出去的字节。
const STALL = 30_000;
const reached = (h, total) => waitFor(() => h.who.received === total, `服务端读到 ${total} 字节`);

test('正文停住到时限：回 io_error，排在后面的重发收得下，内容不重复；at 对不上的停住也一样结束', async t => {
  const timers = fakeTimers();
  const h = await importing(t, { timers });
  const data = bytes(5000);
  const token = await h.grant('a.bin', data);
  const first = await stalled(h, token, 0, data, 2000);
  await reached(h, 2000);
  const resent = await arrived(h, () => h.chunk(token, 0, data));
  assert.deepEqual([timers.advance(STALL - 1), timers.advance(1)], [0, 1]);
  const reply = await first.answer;
  assert.deepEqual([reply.status, reply.code, reply.connection], [500, 'io_error', 'close']);
  assert.deepEqual((await resent.reply).body, { at: data.length });
  const before = h.who.received;
  const wrong = await stalled(h, token, 0, data, 2000);
  await reached(h, before + 2000);
  assert.equal(timers.advance(STALL), 1);
  const stuck = await wrong.answer;
  assert.deepEqual([stuck.code, stuck.connection], ['io_error', 'close']);
  const whole = await stalled(h, token, 0, data, data.length); // at 对不上但正文发全了：读掉，连接照用
  const again = await whole.answer;
  assert.deepEqual([again.body, again.connection], [{ at: data.length }, 'keep-alive']);
  assert.equal((await stat(join(h.state, 'import', (await h.left())[0]))).size, data.length);
  assert.equal((await h.done(token, data)).body.name, 'a.bin');
  assert.ok((await h.read('dir/a.bin')).equals(data));
});

test('慢但一直有新字节的正文不算停住；从最后一个字节起满了时限才算', async t => {
  const timers = fakeTimers();
  const h = await importing(t, { timers });
  const data = bytes(1000);
  const token = await h.grant('a.bin', data);
  const { req, answer } = await stalled(h, token, 0, data, 100);
  for (let at = 100; at < data.length; at += 100) { // 每段之间差一点到时限，累计远超过
    await reached(h, at);
    assert.equal(timers.advance(STALL - 1), 0);
    req.write(data.subarray(at, at + 100));
  }
  req.end();
  assert.deepEqual((await answer).body, { at: data.length });
  assert.equal((await h.done(token, data)).body.name, 'a.bin');
  assert.ok((await h.read('dir/a.bin')).equals(data));

  const next = await h.grant('b.bin', data);
  const before = h.who.received;
  const stopped = await stalled(h, next, 0, data, 100);
  await reached(h, before + 100);
  assert.equal(timers.advance(STALL - 1), 0);
  stopped.req.write(data.subarray(100, 200));
  await reached(h, before + 200);
  assert.deepEqual([timers.advance(STALL - 1), timers.advance(1)], [0, 1]);
  assert.equal((await stopped.answer).code, 'io_error');
  assert.deepEqual(await listed(h.dir), ['a.bin']);
});
