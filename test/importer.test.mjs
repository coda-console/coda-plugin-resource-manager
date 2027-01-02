// 页面这一侧的导入队列（view/importer.mjs）：消息调用和 fetch 都由测试手动回答，定时器由测试推进。
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHUNK_MS, DONE_MS, RETRY_MS, SHOW_MS, createImporter } from '../view/importer.mjs';
import { IMPORT_CHUNK, IMPORT_LIMIT } from '../view/protocol.mjs';
import { deferred, flush, waitFor } from './support/fake.mjs';
import { bytes, fakeTimers, sha256 } from './support/importing.mjs';

const fileOf = (name, data = bytes(10)) => new File([data], name);

function rig() {
  const calls = [], requests = [], notes = [], placed = [], maybes = [], settled = [];
  const timers = fakeTimers();
  const importer = createImporter({
    timers,
    call(type, fields) {
      const answer = deferred();
      calls.push({ type, ...fields, reply: answer.resolve, fail: (code, message = code) => answer.reject(Object.assign(new Error(message), { code })) });
      return answer.promise;
    },
    fetch(url, { method, body, signal }) {
      const answer = deferred(), at = new URL(url);
      const respond = (status, text) => answer.resolve({ status, text: async () => text });
      const module = (status, data) => respond(status, JSON.stringify({ by: 'import', ...data }));
      signal.addEventListener('abort', () => answer.reject(new Error('aborted')));
      assert.equal(method, 'POST');
      requests.push({
        token: at.pathname.split('/').pop(), at: at.searchParams.has('at') ? Number(at.searchParams.get('at')) : null, done: at.searchParams.get('done'), body, signal,
        ok: data => module(200, data), code: (code, status = 500) => module(status, { error: { code, message: code } }),
        platform: (status, text = 'nope') => respond(status, text), drop: () => answer.reject(new TypeError('offline')),
      });
      return answer.promise;
    },
    onChange: () => {},
    notify: (text, { warn }) => notes.push({ text, warn }),
    onPlaced: item => placed.push(item.placed.path),
    onMaybe: dir => maybes.push(dir),
    onSettled: batch => settled.push(batch),
  });

  const take = async (list, what) => { await waitFor(() => list.length > 0, what); return list.shift(); };
  const r = {
    importer, timers, calls, requests, notes, placed, maybes, settled,
    state: () => importer.state(),
    add: (files, dir = 'src') => importer.add(files, { dir }),
    call: () => take(calls, '一条消息'),
    request: () => take(requests, '一个请求'),
    async grant(token = 't1') {
      const call = await r.call();
      assert.equal(call.type, 'import');
      call.reply({ token });
      return call;
    },
    async ack() {
      const request = await r.request();
      request.ok({ at: request.at + request.body.length });
      return request;
    },
    async finish(name, dir = 'src') {
      const request = await r.request();
      assert.ok(request.done, '该发 done 了');
      request.ok({ name, path: dir ? `${dir}/${name}` : name });
      return request;
    },
    // 一个一片的文件从头到尾。
    async whole(name) {
      await r.grant();
      await r.ack();
      await r.finish(name);
      await flush();
    },
    // 没有发出任何新东西。
    async quiet() {
      await flush();
      assert.deepEqual([calls.map(c => c.type), requests.length], [[], 0]);
    },
    // 过了自动重试要等的时间：之前一毫秒什么都不发。
    async waited(ms) {
      await flush();
      timers.advance(ms - 1);
      await r.quiet();
      timers.advance(1);
    },
    shown: () => timers.advance(SHOW_MS),
  };
  return r;
}

const stopped = async r => { await waitFor(() => r.state()?.kind === 'stopped', '停住'); return r.state().reason; };
const results = async r => { await waitFor(() => r.state()?.kind === 'results', '结果'); return r.state().lines; };

test('几片的文件：一片片串行发，done 带整份的哈希；传完收掉进度只说一声', async () => {
  const r = rig(), data = bytes(IMPORT_CHUNK * 2 + 5);
  r.add([fileOf('big.bin', data)]);
  const call = await r.grant();
  assert.deepEqual([call.dir, call.name, call.size], ['src', 'big.bin', data.length]);
  const sent = [];
  for (let i = 0; i < 3; i++) {
    const request = await r.request();
    assert.equal(request.at, i * IMPORT_CHUNK);
    assert.ok(request.body instanceof Uint8Array, '发字节，不发 Blob');
    sent.push(Buffer.from(request.body));
    await flush();
    assert.equal(r.requests.length, 0, '上一片没回来不发下一片');
    request.ok({ at: request.at + request.body.length });
  }
  assert.ok(Buffer.concat(sent).equals(data));
  const done = await r.finish('big.bin');
  assert.equal(done.done, sha256(data));
  assert.equal(done.body, undefined);
  await flush();
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已导入 big.bin', warn: false }]);
  assert.deepEqual(r.placed, ['src/big.bin']);
});

test('0 字节的照样导入；几个文件一个一个传，说一共几个', async () => {
  const r = rig();
  r.add([fileOf('empty', bytes(0)), fileOf('b')]);
  await r.grant('t1');
  assert.equal((await r.finish('empty')).done, sha256(bytes(0)));
  assert.equal((await r.grant('t2')).name, 'b');
  await r.ack();
  await r.finish('b');
  await flush();
  assert.deepEqual(r.notes, [{ text: '已导入 2 个文件', warn: false }]);
});

test('0.4 秒后还没传完才出现进度条；传得快的从头到尾不出现', async () => {
  const slow = rig();
  slow.add([fileOf('a', bytes(IMPORT_CHUNK * 2))]);
  await slow.grant();
  slow.timers.advance(SHOW_MS - 1);
  assert.equal(slow.state(), null);
  slow.timers.advance(1);
  assert.deepEqual(slow.state(), { kind: 'progress', name: 'a', percent: 0, index: 1, total: 1, dir: 'src', retrying: false });
  await slow.ack();
  await waitFor(() => slow.state().percent === 50, '一半');

  const fast = rig();
  fast.add([fileOf('a')]);
  await fast.whole('a');
  fast.shown();
  assert.equal(fast.state(), null);
});

const PASSING = {
  '连不上': request => request.drop(),
  '平台 404': request => request.platform(404),
  '平台 408': request => request.platform(408),
  '平台 409': request => request.platform(409),
  '平台 429': request => request.platform(429),
  '平台 503': request => request.platform(503),
  '回答读不出': request => request.platform(200, '<html>'),
  '模块 io_error': request => request.code('io_error'),
  '超时': (request, r) => { r.timers.advance(CHUNK_MS - 1); assert.equal(request.signal.aborted, false); r.timers.advance(1); },
};
for (const [name, break_] of Object.entries(PASSING)) {
  test(`自动重试：${name}，等一会儿用同一份字节重发`, async () => {
    const r = rig();
    r.add([fileOf('a')]);
    await r.grant();
    const first = await r.request();
    break_(first, r);
    await r.waited(RETRY_MS[0]);
    const again = await r.request();
    assert.deepEqual([again.token, again.at], ['t1', 0]);
    assert.equal(again.body, first.body, '同一份字节，不重读');
    r.shown();
    assert.equal(r.state().retrying, true);
    again.ok({ at: 10 });
    assert.equal((await r.finish('a')).done, sha256(bytes(10)), '哈希只喂了一次');
  });
}

test('次数用完停住；手动重试从断点接着，口令还在用原来的', async () => {
  const r = rig(), data = bytes(IMPORT_CHUNK + 1);
  r.add([fileOf('a', data)]);
  await r.grant();
  await r.ack();
  for (const ms of RETRY_MS) {
    (await r.request()).drop();
    await r.waited(ms);
  }
  (await r.request()).drop();
  assert.equal(await stopped(r), '断了');
  assert.equal(r.state().percent, 99);
  r.timers.advance(DONE_MS);
  await r.quiet();
  r.importer.retry();
  const resent = await r.ack();
  assert.deepEqual([resent.token, resent.at, resent.body.length], ['t1', IMPORT_CHUNK, 1]);
  assert.equal((await r.finish('a')).done, sha256(data));
  await flush();
  assert.equal(r.calls.length, 0, '没有重新要口令');
});

test('io_error 用完次数写「写入失败」', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  for (const ms of RETRY_MS) {
    (await r.request()).code('io_error');
    await r.waited(ms);
  }
  (await r.request()).code('io_error');
  assert.equal(await stopped(r), '写入失败');
});

test('有进展就重新数次数', async () => {
  const r = rig();
  r.add([fileOf('a', bytes(IMPORT_CHUNK + 1))]);
  await r.grant();
  for (let chunk = 0; chunk < 2; chunk++) {
    for (const ms of RETRY_MS) {
      (await r.request()).drop();
      await r.waited(ms);
    }
    await r.ack();
  }
  await r.finish('a');
  await flush();
  assert.deepEqual(r.placed, ['src/a']);
});

test('done 等 120 秒', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  await r.ack();
  const done = await r.request();
  r.timers.advance(DONE_MS - 1);
  assert.equal(done.signal.aborted, false);
  r.timers.advance(1);
  await r.waited(RETRY_MS[0]);
  assert.ok((await r.request()).done);
});

test('平台的其余 4xx 直接停住，可以重试', async () => {
  for (const status of [400, 403, 413]) {
    const r = rig();
    r.add([fileOf('a')]);
    await r.grant();
    (await r.request()).platform(status);
    assert.equal(await stopped(r), '传不上去', String(status));
    r.timers.advance(DONE_MS);
    await r.quiet();
    r.importer.retry();
    assert.equal((await r.request()).token, 't1');
  }
});

test('申请口令没听到回答也自动重试；no_root 停住，重试重新申请', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  (await r.call()).fail('timeout');
  await r.waited(RETRY_MS[0]);
  (await r.call()).fail('io_error', '消息发不出去');
  await r.waited(RETRY_MS[1]);
  (await r.call()).fail('no_root');
  assert.equal(await stopped(r), '工作目录现在用不了');
  r.importer.retry();
  await r.whole('a');
  assert.deepEqual(r.placed, ['src/a']);
});

test('整队停住的错误：停在这个文件，重试接着做', async () => {
  const cases = { target_gone: '目标文件夹不在了', no_space: '磁盘满了', forbidden: '这个版本的 Coda 不能导入' };
  for (const [code, reason] of Object.entries(cases)) {
    const r = rig();
    r.add([fileOf('a'), fileOf('b')]);
    await r.grant();
    await r.ack();
    (await r.request()).code(code, 409);
    assert.equal(await stopped(r), reason);
    await r.quiet();
    r.importer.retry();
    await r.finish('a');
    await r.whole('b');
    assert.deepEqual(r.placed, ['src/a', 'src/b']);
  }
});

test('只和这个文件有关的错误：记下原因，接着传下一个', async () => {
  const cases = { unsupported: '这个文件夹所在的磁盘不支持导入', invalid: '名字不能用', too_large: '超过 256 MiB', mismatch: '传的时候内容变了', denied: '没有权限', exists: '同名的文件太多了' };
  for (const [code, reason] of Object.entries(cases)) {
    const r = rig();
    r.add([fileOf('a'), fileOf('b')]);
    (await r.call()).fail(code);
    await r.whole('b');
    assert.deepEqual(await results(r), [`a ${reason}，没有导入`], code);
    assert.equal(r.settled.length, 1);

    const service = rig();
    service.add([fileOf('a'), fileOf('b')]);
    await service.grant();
    (await service.request()).code(code, 400);
    await service.whole('b');
    assert.deepEqual(await results(service), [`a ${reason}，没有导入`], code);
  }
});

// ---- gone、两边对不上 ----

test('gone：没发过 done 的自动从头传一次，再遇到停住；手动重试从头传', async () => {
  const r = rig(), data = bytes(IMPORT_CHUNK + 5);
  r.add([fileOf('a', data)]);
  await r.grant('t1');
  await r.ack();
  (await r.request()).code('gone', 404);
  await r.grant('t2');
  const restarted = await r.ack();
  assert.deepEqual([restarted.token, restarted.at], ['t2', 0], '从头传');
  (await r.request()).code('gone', 404);
  assert.equal(await stopped(r), '这次导入中断了');
  await r.quiet();
  r.importer.retry();
  await r.grant('t3');
  assert.equal((await r.ack()).at, 0);
  await r.ack();
  assert.equal((await r.finish('a')).done, sha256(data), '哈希是从头算的');
});

test('gone：发过 done 没听到结果的不自动重来，说可能放好了并刷新那一层；手动重试才从头传', async () => {
  // 丢掉 done 的回答：前两种要再发一次 done 才听到 gone，最后一种 done 直接回 gone。
  const losses = [[request => request.drop(), true], [request => request.platform(503), true], [request => request.code('gone', 404), false]];
  for (const [lose, resent] of losses) {
    const r = rig();
    r.add([fileOf('a')]);
    await r.grant('t1');
    await r.ack();
    lose(await r.request());
    if (resent) {
      await r.waited(RETRY_MS[0]);
      (await r.request()).code('gone', 404);
    }
    assert.equal(await stopped(r), '可能已经放好了，看一下列表');
    assert.deepEqual(r.maybes, ['src']);
    await r.quiet();
    r.importer.retry();
    await r.grant('t2');
    assert.equal((await r.ack()).at, 0);
    await r.finish('a 2');
    await flush();
    assert.deepEqual(r.placed, ['src/a 2']);
  }
});

test('以最后一次 done 为准：丢了之后模块明确回过就算听到了，再遇到 gone 自动重来', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant('t1');
  await r.ack();
  (await r.request()).drop();
  await r.waited(RETRY_MS[0]);
  (await r.request()).code('no_space', 507);
  await stopped(r);
  r.importer.retry();
  (await r.request()).drop();
  await r.waited(RETRY_MS[0]);
  // 这次的 done 丢了：又算没听到。
  (await r.request()).code('gone', 404);
  assert.equal(await stopped(r), '可能已经放好了，看一下列表');

  const heard = rig();
  heard.add([fileOf('a')]);
  await heard.grant('t1');
  await heard.ack();
  (await heard.request()).drop();
  await heard.waited(RETRY_MS[0]);
  (await heard.request()).code('io_error');
  await heard.waited(RETRY_MS[1]);
  (await heard.request()).ok({ at: 0 }); // 没收满：模块回过了，两边对不上
  await heard.grant('t2');
  await heard.ack();
  await heard.finish('a');
  await flush();
  assert.deepEqual(heard.placed, ['src/a']);
});

test('两边对不上：别的 at、done 回 { at } 都从头传，和 gone 共用那一次自动重来', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant('t1');
  (await r.request()).ok({ at: 3 });
  await r.grant('t2');
  assert.equal((await r.ack()).at, 0);
  (await r.request()).ok({ at: 4 });
  assert.equal(await stopped(r), '这次导入中断了');
  r.importer.retry();
  await r.grant('t3');
  await r.ack();
  await r.finish('a');

  const shared = rig();
  shared.add([fileOf('a')]);
  await shared.grant('t1');
  (await shared.request()).code('gone', 404);
  await shared.grant('t2');
  (await shared.request()).ok({ at: 7 });
  assert.equal(await stopped(shared), '这次导入中断了');
});

test('回的是这一片的开头：重发同一片，一直这样会停住', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  for (const ms of RETRY_MS) {
    (await r.request()).ok({ at: 0 });
    await r.waited(ms);
  }
  (await r.request()).ok({ at: 0 });
  assert.equal(await stopped(r), '断了');
});

test('读不到文件（读失败、读出来比该有的短）：停住，重试重读', async () => {
  for (const broken of [async () => { throw new Error('NotFoundError'); }, async () => new ArrayBuffer(4)]) {
    const r = rig(), file = fileOf('a');
    let fine = false;
    r.add([{ name: 'a', size: 10, slice: (from, to) => ({ arrayBuffer: () => (fine ? file.slice(from, to).arrayBuffer() : broken()) }) }]);
    await r.grant();
    assert.equal(await stopped(r), '读不到这个文件了');
    await r.quiet();
    fine = true;
    r.importer.retry();
    await r.ack();
    assert.equal((await r.finish('a')).done, sha256(bytes(10)));
  }
});

// ---- 取消 ----

test('申请口令时取消：直接取消，晚到的口令发一次取消', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  const grant = await r.call();
  r.shown();
  r.importer.cancel();
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已取消', warn: false }]);
  grant.reply({ token: 'late' });
  const cancel = await r.call();
  assert.deepEqual([cancel.type, cancel.token], ['import_cancel', 'late']);
  cancel.fail('gone');
  await r.quiet();
  assert.equal(r.state(), null);
});

test('传到一半取消：掐掉在途的请求，写「正在取消…」，听到以后才报数；已经放好的留着', async () => {
  const r = rig();
  r.add([fileOf('a'), fileOf('b'), fileOf('c')]);
  await r.whole('a');
  await r.grant('t2');
  const chunk = await r.request();
  r.shown();
  r.importer.cancel();
  assert.equal(chunk.signal.aborted, true);
  assert.deepEqual(r.state(), { kind: 'cancelling' });
  assert.deepEqual(r.notes, []);
  const cancel = await r.call();
  assert.equal(cancel.token, 't2');
  chunk.ok({ at: 10 }); // 晚到的回答不再改状态
  await flush();
  assert.deepEqual(r.state(), { kind: 'cancelling' });
  cancel.reply({ placed: null });
  await r.quiet();
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已取消，前 1 个已经导入', warn: false }]);
  assert.equal(r.settled.length, 0, '取消的不定位');
});

test('done 已发出时取消：模块说放好了就算放好了；gone 按没听到处理；没听到回答说可能放好了', async () => {
  const sent = async () => {
    const r = rig();
    r.add([fileOf('a'), fileOf('b')]);
    await r.grant();
    await r.ack();
    await r.request();
    r.shown();
    r.importer.cancel();
    return { r, cancel: await r.call() };
  };
  const placed = await sent();
  placed.cancel.reply({ placed: { name: 'a', path: 'src/a' } });
  await flush();
  assert.deepEqual(placed.r.placed, ['src/a']);
  assert.deepEqual(placed.r.notes, [{ text: '已取消，前 1 个已经导入', warn: false }]);

  for (const code of ['gone', 'timeout']) {
    const { r, cancel } = await sent();
    cancel.fail(code);
    assert.deepEqual(await results(r), ['已取消，a 可能已经放好了，看一下列表'], code);
    assert.deepEqual(r.maybes, ['src']);
  }
});

test('没发过 done 的回 gone 就是没放', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  await r.request();
  r.importer.cancel();
  (await r.call()).fail('gone');
  await flush();
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已取消', warn: false }]);
  assert.deepEqual(r.maybes, []);
});

test('取消途中又导入：排着，等取消有了结果再开始；没听到取消的回答，下一批传完后还看得到', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant('t1');
  await r.ack();
  await r.request();
  r.importer.cancel();
  const cancel = await r.call();
  r.add([fileOf('b')], 'docs');
  await r.quiet();
  cancel.fail('timeout');
  await r.grant('t2');
  await r.ack();
  await r.finish('b', 'docs');
  assert.deepEqual(await results(r), ['已取消，a 可能已经放好了，看一下列表']);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.placed, ['docs/b']);
});

test('取消途中又导入：上一批改名的留到下一批传完，下一批又被取消也不丢', async () => {
  const r = rig();
  r.add([fileOf('a'), fileOf('b')]);
  await r.grant();
  await r.ack();
  await r.finish('a 2');
  await r.grant();
  await r.request();
  r.importer.cancel();
  const first = await r.call();
  r.add([fileOf('c')]);
  first.reply({ placed: null });
  await r.grant('t3');
  await r.request();
  r.importer.cancel();
  const second = await r.call();
  r.add([fileOf('d')]);
  second.reply({ placed: null });
  await r.whole('d');
  assert.deepEqual(await results(r), ['a 改名为 a 2', '已取消，前 1 个已经导入', '已取消']);
  assert.deepEqual(r.notes, []);
});

test('取消途中又导入：上一批没有要留的，只说一声，下一批全成时进度照旧收掉', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  await r.request();
  r.importer.cancel();
  const cancel = await r.call();
  r.add([fileOf('b')]);
  cancel.reply({ placed: null });
  await r.whole('b');
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已取消', warn: false }, { text: '已导入 b', warn: false }]);
});

test('停住时取消：发过 done 没听到的照实说；口令用不了又肯定没放的直接取消', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  await r.ack();
  (await r.request()).drop();
  await r.waited(RETRY_MS[0]);
  (await r.request()).code('gone', 404);
  await stopped(r);
  r.importer.cancel();
  (await r.call()).fail('gone');
  assert.deepEqual(await results(r), ['已取消，a 可能已经放好了，看一下列表']);

  const dead = rig();
  dead.add([fileOf('a')]);
  await dead.grant();
  (await dead.request()).code('gone', 404);
  await dead.grant('t2');
  (await dead.request()).code('gone', 404);
  await stopped(dead);
  dead.importer.cancel();
  await dead.quiet();
  assert.equal(dead.state(), null);
});

test('等着自动重试时取消：不再重发', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  await r.grant();
  (await r.request()).drop();
  await flush();
  r.importer.cancel();
  (await r.call()).reply({ placed: null });
  await flush();
  r.timers.advance(DONE_MS);
  await r.quiet();
});

// ---- 整队作废、排队、结果 ----

test('整队作废：回有没有没传完的；晚到的口令发取消，晚到的回答不改状态', async () => {
  const r = rig();
  assert.equal(r.importer.reset(), false);
  r.add([fileOf('a'), fileOf('b')]);
  const grant = await r.call();
  assert.equal(r.importer.reset(), true);
  grant.reply({ token: 'late' });
  assert.equal((await r.call()).token, 'late');
  await r.quiet();

  r.add([fileOf('c')]);
  await r.grant();
  const chunk = await r.request();
  r.shown();
  assert.equal(r.importer.reset(), true);
  assert.equal(chunk.signal.aborted, true);
  chunk.ok({ at: 10 });
  await r.quiet();
  assert.equal(r.state(), null);
  assert.deepEqual([r.placed, r.notes], [[], []]);
});

test('结果留着时作废不算「停了」', async () => {
  const r = rig();
  r.add([{ name: 'big', size: IMPORT_LIMIT + 1 }]);
  assert.equal(r.state().kind, 'results');
  assert.equal(r.importer.reset(), false);
  assert.equal(r.state(), null);
});

test('正在传时又导入：接在后面，各去各的目标；定位看最后一次点菜单的那几个', async () => {
  const r = rig();
  r.add([fileOf('a')], 'src');
  await r.grant();
  r.shown();
  r.add([fileOf('b'), fileOf('c')], 'docs');
  assert.equal(r.state().total, 3);
  await r.ack();
  await r.finish('a');
  for (const name of ['b', 'c']) {
    assert.equal((await r.grant()).dir, 'docs');
    await r.ack();
    await r.finish(name, 'docs');
  }
  await flush();
  assert.deepEqual(r.notes, [{ text: '已导入 3 个文件', warn: false }]);
  assert.deepEqual(r.settled[0].group.items.map(item => item.name), ['b', 'c']);
});

test('停住时又导入：排在后面，还停着', async () => {
  const r = rig();
  r.add([fileOf('a')]);
  (await r.call()).fail('no_space');
  await stopped(r);
  r.add([fileOf('b')]);
  await r.quiet();
  assert.equal(r.state().kind, 'stopped');
  r.importer.retry();
  await r.whole('a');
  await r.whole('b');
  assert.deepEqual(r.placed, ['src/a', 'src/b']);
});

test('一批里有太大的、改名的、没成的：逐个写，不自己收；只差规范形式的不算改名', async () => {
  const r = rig(), nfd = 'cafe\u0301.txt';
  r.add([{ name: '大片.mov', size: IMPORT_LIMIT + 1 }, fileOf('报告.pdf'), fileOf(nfd), fileOf('x')]);
  await r.grant();
  await r.ack();
  await r.finish('报告 2.pdf');
  await r.grant();
  await r.ack();
  await r.finish(nfd.normalize('NFC'));
  (await r.call()).fail('denied');
  assert.deepEqual(await results(r), ['大片.mov 超过 256 MiB，没有导入', '报告.pdf 改名为 报告 2.pdf', 'x 没有权限，没有导入']);
  assert.deepEqual(r.notes, []);
  r.timers.advance(10 ** 9);
  assert.equal(r.state().kind, 'results');
  r.importer.dismiss();
  assert.equal(r.state(), null);
});

test('正好 256 MiB 的传，超一个字节的不传；全超了马上出结果', async () => {
  const r = rig();
  r.add([{ name: 'edge', size: IMPORT_LIMIT, slice: () => ({ arrayBuffer: () => new Promise(() => {}) }) }]);
  assert.equal((await r.call()).size, IMPORT_LIMIT);

  const over = rig();
  over.add([{ name: 'big', size: IMPORT_LIMIT + 1 }]);
  assert.deepEqual(over.state(), { kind: 'results', lines: ['big 超过 256 MiB，没有导入'] });
  await over.quiet();
});

test('还没按「好」又导入：旧的结果让位', async () => {
  const r = rig();
  r.add([{ name: 'big', size: IMPORT_LIMIT + 1 }]);
  r.add([fileOf('a')]);
  assert.equal(r.state(), null);
  await r.whole('a');
  assert.equal(r.state(), null);
  assert.deepEqual(r.notes, [{ text: '已导入 a', warn: false }]);
});

test('取消时有改名和没成的：连同取消一起留着', async () => {
  const r = rig();
  r.add([{ name: 'big', size: IMPORT_LIMIT + 1 }, fileOf('a'), fileOf('b')]);
  await r.grant();
  await r.ack();
  await r.finish('a 2');
  await r.grant();
  await r.request();
  r.importer.cancel();
  (await r.call()).reply({ placed: null });
  assert.deepEqual(await results(r), ['big 超过 256 MiB，没有导入', 'a 改名为 a 2', '已取消，前 1 个已经导入']);
});
