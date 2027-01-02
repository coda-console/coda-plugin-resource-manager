// 从 activate(coda) 入口走导入：两个消息、口令的作废、不能导入时的写法、清理的启动。真实临时目录。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { SWEEP_MS } from '../lib/import.mjs';
import { createListing } from '../lib/tree.mjs';
import { checkoutOf, deferred, fakeCoda, flush, tempDir, waitFor } from './support/fake.mjs';
import { failWith, fsWith, listed, sha256 } from './support/importing.mjs';

async function repo(t, name = 'repo') {
  const root = join(await tempDir(t), name);
  await mkdir(join(root, 'dir'), { recursive: true });
  return root;
}

async function opened(fake, session = 'S') {
  const view = fake.open(session);
  view.send({ type: 'hello' });
  await waitFor(() => view.of('root').length > 0, 'root');
  return view;
}

async function started(fake, options) {
  activate(fake.coda, options);
  return opened(fake);
}

let seq = 0;
function ask(view, type, body, generation = 1) {
  const requestId = `i${++seq}`;
  view.send({ type, generation, requestId, ...body });
  return view.answer(requestId);
}
const importing = (view, name = 'a.txt', generation) => ask(view, 'import', { dir: 'dir', name, size: 5 }, generation);

// 把登记的服务接到真实 http 服务器上。
async function service(t, fake) {
  const server = createServer((req, res) => fake.services.get('import')(req, res, { local: true }));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  return async (token, query, body) => (await fetch(`http://127.0.0.1:${server.address().port}/${token}?${query}`, { method: 'POST', body })).json();
}
const chunk = (post, token) => post(token, 'at=0', 'hello');
const done = (post, token) => post(token, `done=${sha256('hello')}`);

// 换根目录：改会话的回答，再让一轮开始、结束。
async function moveRoot(fake, view, root, state = 'ready') {
  fake.threads.S = checkoutOf(root, state);
  fake.emit('S', `turn-${++seq}`);
  fake.emit('S', null);
  await waitFor(() => view.lastRoot().path === root && view.lastRoot().state === state, '根目录换了');
}

test('申请口令、传、放好：root 不带 import，放好时丢掉进行中的目录读取', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  let detached = 0;
  const view = await started(fake, { makeListing: () => {
    const listing = createListing(), original = listing.detach;
    listing.detach = function detach() { detached++; original.call(this); };
    return listing;
  } });
  assert.ok(!('import' in view.lastRoot()));
  const granted = await importing(view);
  assert.deepEqual([granted.type, granted.generation, granted.error], ['import_granted', 1, undefined]);
  const post = await service(t, fake);
  await chunk(post, granted.token);
  assert.equal(detached, 0);
  assert.deepEqual(await done(post, granted.token), { by: 'import', name: 'a.txt', path: 'dir/a.txt' });
  assert.equal(detached, 1);
  assert.deepEqual(await listed(join(root, 'dir')), ['a.txt']);
  const cancelled = await ask(view, 'import_cancel', { token: granted.token });
  assert.deepEqual([cancelled.type, cancelled.placed], ['import_cancelled', { name: 'a.txt', path: 'dir/a.txt' }]);
});

test('取消：没放的回 null，不认识的口令回 gone；根目录没就绪时取消照样回 gone', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const view = await started(fake);
  const { token } = await importing(view);
  assert.equal((await ask(view, 'import_cancel', { token: 'nope' })).error.code, 'gone');
  assert.equal((await ask(view, 'import_cancel', { token })).placed, null);
  assert.equal((await ask(view, 'import_cancel', { token })).error.code, 'gone');
  await moveRoot(fake, view, root, 'gone');
  await moveRoot(fake, view, null, 'preparing');
  assert.equal((await ask(view, 'import_cancel', { token })).error.code, 'gone');
  assert.deepEqual(await listed(join(root, 'dir')), []);
  await view.close(); // 停掉「准备中」的轮询
});

test('同一代次里根目录没就绪时申请口令：no_root', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const view = await started(fake);
  await moveRoot(fake, view, null, 'preparing');
  const reply = await importing(view);
  assert.deepEqual([reply.type, reply.error.code, reply.token], ['import_granted', 'no_root', undefined]);
  await view.close(); // 停掉「准备中」的轮询
});

const ENDINGS = {
  换会话: (fake, view) => view.switchTo('T'),
  根目录变化: (fake, view, other) => moveRoot(fake, view, other),
  关视图: (fake, view) => view.close(),
  页面重建: (fake, view) => view.send({ type: 'hello' }),
};
for (const [label, end] of Object.entries(ENDINGS)) {
  test(`${label}以后旧口令收片和 done 都是 gone，没有文件冒出来`, async t => {
    const root = await repo(t), other = await repo(t, 'other');
    const fake = fakeCoda({ S: checkoutOf(root), T: checkoutOf(other) });
    const view = await started(fake);
    const { token } = await importing(view);
    const post = await service(t, fake);
    await chunk(post, token);
    await end(fake, view, other);
    for (const reply of [await chunk(post, token), await done(post, token)]) assert.equal(reply.error.code, 'gone');
    await flush();
    assert.deepEqual([await listed(join(root, 'dir')), await listed(join(other, 'dir'))], [[], []]);
    assert.deepEqual(await listed(join(fake.coda.plugin.state, 'import')), []);
  });
}

test('路径没变、根目录从 ready 变成 gone：旧口令收片和 done 都是 gone，目标里没有新文件', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const view = await started(fake);
  const { token } = await importing(view);
  const post = await service(t, fake);
  await chunk(post, token);
  await moveRoot(fake, view, root, 'gone');
  assert.equal(view.lastRoot().path, root);
  for (const reply of [await chunk(post, token), await done(post, token)]) assert.equal(reply.error.code, 'gone');
  assert.deepEqual(await listed(join(root, 'dir')), []);
  assert.deepEqual(await listed(join(fake.coda.plugin.state, 'import')), []);
});

for (const [label, end] of Object.entries({
  取消: async (view, token) => assert.equal((await ask(view, 'import_cancel', { token })).placed, null),
  换会话: view => view.switchTo('T'),
})) {
  test(`正文停住时${label}：收片请求马上回 gone`, async t => {
    const root = await repo(t), other = await repo(t, 'other');
    const fake = fakeCoda({ S: checkoutOf(root), T: checkoutOf(other) });
    const view = await started(fake);
    const { token } = await importing(view);
    let seen = 0;
    const server = createServer((req, res) => { fake.services.get('import')(req, res, { local: true }); seen++; });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
    const req = request({ port: server.address().port, path: `/${token}?at=0`, method: 'POST', headers: { 'content-length': '5' }, agent: false });
    const answer = new Promise((resolve, reject) => {
      req.on('error', reject);
      req.on('response', res => {
        let text = '';
        res.on('data', piece => { text += piece; });
        res.on('end', () => resolve(JSON.parse(text)));
      });
    });
    req.write('he');
    await waitFor(() => seen === 1, '收片请求到了');
    const began = Date.now();
    await end(view, token);
    assert.equal((await answer).error.code, 'gone');
    assert.ok(Date.now() - began < 20_000, '没有等到正文的时限');
    req.destroy();
    assert.deepEqual(await listed(join(root, 'dir')), []);
  });
}

// 让解析目标目录挂住，期间做点别的。
async function held(t) {
  const root = await repo(t, 'A'), other = await repo(t, 'B');
  const fake = fakeCoda({ S: checkoutOf(root), T: checkoutOf(other) });
  const gate = deferred(), entered = deferred();
  let hold = true;
  const view = await started(fake, { importFs: fsWith({ realpath: async (realpath, path) => {
    if (hold) { hold = false; entered.resolve(); await gate.promise; }
    return realpath(path);
  } }) });
  view.send({ type: 'import', generation: 1, requestId: 'slow', dir: 'dir', name: 'a.txt', size: 5 });
  await entered.promise;
  return { root, other, fake, view, release: gate.resolve };
}

test('申请口令途中根目录 A→B→A：gone，不发口令', async t => {
  const h = await held(t);
  await moveRoot(h.fake, h.view, h.other);
  await moveRoot(h.fake, h.view, h.root);
  h.release();
  const reply = await h.view.answer('slow');
  assert.deepEqual([reply.error.code, reply.token], ['gone', undefined]);
});

test('申请口令途中根目录变成 gone（路径没变）：gone，不发口令', async t => {
  const h = await held(t);
  await moveRoot(h.fake, h.view, h.root, 'gone');
  h.release();
  const reply = await h.view.answer('slow');
  assert.deepEqual([reply.error.code, reply.token], ['gone', undefined]);
});

test('申请口令途中页面重建：gone，不发口令', async t => {
  const h = await held(t);
  h.view.send({ type: 'hello' });
  h.release();
  const reply = await h.view.answer('slow');
  assert.deepEqual([reply.error.code, reply.token], ['gone', undefined]);
});

test('申请口令途中换了会话：不回答', async t => {
  const h = await held(t);
  h.view.switchTo('T');
  h.release();
  await flush();
  assert.equal(h.view.of('import_granted').length, 0);
});

test('两个视图各传各的，互不作废', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const one = await started(fake), two = await opened(fake);
  const a = (await importing(one)).token, b = (await importing(two)).token;
  const post = await service(t, fake);
  for (const token of [a, b]) await chunk(post, token);
  assert.deepEqual([(await done(post, a)).name, (await done(post, b)).name], ['a.txt', 'a 2.txt']);
});

const UNAVAILABLE = {
  没有流式服务: coda => { delete coda.services; },
  登记抛错: coda => { coda.services.register = () => { throw new Error('不支持'); }; },
  登记被拒: coda => { coda.services.register = async () => { throw new Error('不支持'); }; },
  没有状态目录: coda => { delete coda.plugin.state; },
};
for (const [label, break_] of Object.entries(UNAVAILABLE)) {
  test(`${label}：root 带 import: false，申请口令回 forbidden`, async t => {
    const root = await repo(t);
    const fake = fakeCoda({ S: checkoutOf(root) });
    break_(fake.coda);
    const view = await started(fake);
    assert.equal(view.lastRoot().import, false);
    const reply = await importing(view);
    assert.deepEqual([reply.error, reply.token], [{ code: 'forbidden', message: '这个版本的 Coda 不能导入' }, undefined]);
    assert.ok(!fake.services.has('import'));
    assert.deepEqual(await listed(join(root, 'dir')), []);
  });
}

test('登记失败来得晚、root 已经发过：申请口令回 forbidden', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const late = deferred();
  fake.coda.services.register = () => late.promise;
  const view = await started(fake);
  assert.ok(!('import' in view.lastRoot()));
  late.reject(new Error('不支持'));
  await flush();
  assert.equal((await importing(view)).error.code, 'forbidden');
});

test('启动时清一次，之后每小时一次；定时器不拖住进程', async t => {
  const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
  const before = timers();
  activate(fakeCoda({}).coda);
  assert.equal(timers(), before, '定时器 unref 了');

  t.mock.timers.enable({ apis: ['setInterval'] });
  let sweeps = 0;
  activate(fakeCoda({}).coda, { importFs: fsWith({ readdir: (readdir, path) => { sweeps++; return readdir(path); } }) });
  await flush();
  assert.equal(sweeps, 1);
  t.mock.timers.tick(SWEEP_MS - 1);
  assert.equal(sweeps, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(sweeps, 2);
  assert.equal(SWEEP_MS, 60 * 60 * 1000);
});

test('清理出错不影响启动和导入', async t => {
  const root = await repo(t);
  const fake = fakeCoda({ S: checkoutOf(root) });
  const view = await started(fake, { importFs: fsWith({ readdir: () => { throw failWith('EIO'); } }) });
  assert.equal((await importing(view)).error, undefined);
});
