// 页面的导入队列接真的 lib/import.mjs：真实临时目录、真实 http 服务器，中间丢掉回答。
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHUNK_MS, createImporter } from '../view/importer.mjs';
import { IMPORT_CHUNK, Type } from '../view/protocol.mjs';
import { waitFor } from './support/fake.mjs';
import { bytes, importing, listed, sha256 } from './support/importing.mjs';

// 自动重试和「0.4 秒」的定时器下一轮就到点；请求超时那些永远不到点：不靠真实时间。
const timers = {
  setTimeout: (fn, ms) => (ms >= CHUNK_MS ? null : setImmediate(fn)),
  clearTimeout: handle => clearImmediate(handle),
};

// lose(种类, 第几次)：回 true 就把这个回答丢掉（模块已经做完了）。种类是 grant、chunk、done。
async function connected(t, lose = () => false) {
  const module = await importing(t), counts = {}, notes = [], maybes = [];
  const drop = kind => lose(kind, counts[kind] = (counts[kind] ?? 0) + 1);
  const importer = createImporter({
    timers,
    async call(type, fields) {
      if (type === Type.IMPORT_CANCEL) return { placed: await module.view.cancel(fields.token) };
      const token = await module.view.grant(module.root, fields);
      if (drop('grant')) throw Object.assign(new Error('30 秒没有回答'), { code: 'timeout' });
      return { token };
    },
    async fetch(url, init) {
      const address = new URL(url);
      const response = await fetch(`${module.url}/${address.pathname.split('/').pop()}${address.search}`, init);
      const text = await response.text();
      if (drop(address.searchParams.has('done') ? 'done' : 'chunk')) throw new TypeError('回答丢了');
      return { status: response.status, text: async () => text };
    },
    onChange: () => {}, notify: text => notes.push(text), onPlaced: () => {}, onMaybe: dir => maybes.push(dir), onSettled: () => {},
  });
  const add = data => importer.add([new File([data], 'a.bin')], { dir: 'dir' });
  return { module, importer, counts, notes, maybes, add };
}

const finished = async (ctx, what) => {
  await waitFor(() => ctx.notes.length > 0 || ctx.importer.state()?.kind === 'stopped', what);
  return ctx.notes;
};

async function onlyOne(module, data) {
  assert.deepEqual(await listed(module.dir), ['a.bin']);
  assert.equal(sha256(await module.read('dir/a.bin')), sha256(data));
  assert.deepEqual((await module.left()).filter(name => name.endsWith('.part')), []);
}

test('几片的文件，丢掉口令、几片和 done 的回答：最后只有一份，内容和哈希一致', async t => {
  const data = bytes(IMPORT_CHUNK * 3 + 77, 3);
  const lost = new Set(['grant 1', 'chunk 2', 'chunk 3', 'chunk 6', 'done 1', 'done 2']);
  const ctx = await connected(t, (kind, n) => lost.has(`${kind} ${n}`));
  ctx.add(data);
  assert.deepEqual(await finished(ctx, '传完'), ['已导入 a.bin']);
  assert.deepEqual([ctx.counts.grant, ctx.counts.done], [2, 3], '重发同一个口令的 done，不另要口令');
  await onlyOne(ctx.module, data);
});

test('传到一半模块把口令作废了：从头传一次，只有一份', async t => {
  const data = bytes(IMPORT_CHUNK * 2 + 1, 4);
  let ctx = null;
  ctx = await connected(t, (kind, n) => {
    if (kind === 'chunk' && n === 1) ctx.module.view.revoke();
    return false;
  });
  ctx.add(data);
  assert.deepEqual(await finished(ctx, '传完'), ['已导入 a.bin']);
  assert.equal(ctx.counts.grant, 2);
  await onlyOne(ctx.module, data);
});

test('done 的回答丢了、口令随后作废：说可能放好了，不自己重来，目标里只有一份', async t => {
  const data = bytes(1000, 6);
  let ctx = null;
  ctx = await connected(t, (kind, n) => {
    if (kind !== 'done' || n !== 1) return false;
    ctx.module.view.revoke();
    return true;
  });
  ctx.add(data);
  await finished(ctx, '停住');
  assert.equal(ctx.importer.state().reason, '可能已经放好了，看一下列表');
  assert.deepEqual(ctx.maybes, ['dir']);
  assert.equal(ctx.counts.grant, 1);
  await onlyOne(ctx.module, data);
  // 手动重试才从头传：多出来的那一份加序号（设计里已接受）。
  ctx.importer.retry();
  await waitFor(() => ctx.importer.state()?.kind === 'results', '结果');
  assert.deepEqual(ctx.importer.state().lines, ['a.bin 改名为 a 2.bin']);
});

test('done 的回答一直丢到停住，取消：模块照实说放好了', async t => {
  const data = bytes(1000, 7);
  const ctx = await connected(t, kind => kind === 'done');
  ctx.add(data);
  await finished(ctx, '停住');
  assert.equal(ctx.importer.state().reason, '断了');
  ctx.importer.cancel();
  await waitFor(() => ctx.notes.length > 0, '取消的结果');
  assert.deepEqual(ctx.notes, ['已取消，前 1 个已经导入']);
  await onlyOne(ctx.module, data);
});
