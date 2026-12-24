// 标签里那种来源（view/tab-source.mjs）：对假地址分段读、问大小、解析隔壁文件。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from '../view/preview.mjs';
import { ErrorCode, TEXT_LIMIT } from '../view/protocol.mjs';
import { resolveRelativePath } from '../view/rich.mjs';
import { RANGE_BYTES, tabSource } from '../view/tab-source.mjs';
import { BASE, OWN, addressOf, fileServer } from './support/tabfiles.mjs';

function opened(t, content, name = 'a.txt') {
  const server = fileServer(name, content === undefined ? {} : { [name]: content });
  t.mock.method(globalThis, 'fetch', server.fetch);
  const source = tabSource({ name, url: OWN });
  return { server, source, read: options => readFile(offset => source.read(name, offset), options) };
}

test('一段一段读：每次一个 Range 请求，拼起来是原文，没有修改时间', async t => {
  const content = '汉字abc\n'.repeat(Math.ceil(RANGE_BYTES * 1.5 / 10)); // 边界会切在字符中间
  const { server, read } = opened(t, content);
  const result = await read();
  assert.equal(result.text, content);
  assert.equal(result.mtimeMs, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(server.requests.map(r => r.range), [`bytes=0-${RANGE_BYTES - 1}`, `bytes=${RANGE_BYTES}-${2 * RANGE_BYTES - 1}`]);
  assert.ok(server.requests.every(r => r.url === OWN));
});

test('空文件：Range 回 416 就是一份空文本；不认 Range 回 200 也一样', async t => {
  const empty = opened(t, '');
  assert.deepEqual(await empty.read(), { same: false, kind: 'text', size: 0, mtimeMs: null, bytes: new Uint8Array(0), truncated: false, text: '' });
  empty.server.fetch = async () => new Response('', { status: 200 });
  t.mock.method(globalThis, 'fetch', empty.server.fetch);
  assert.equal((await empty.read()).text, '');
});

test('正好到文本上限的整份读完；超过的只读前面那些并记为截断，不越过上限去要', async t => {
  for (const [extra, truncated] of [[0, false], [10, true]]) {
    const { server, read } = opened(t, 'x'.repeat(TEXT_LIMIT + extra));
    const result = await read();
    assert.equal(result.text.length, TEXT_LIMIT);
    assert.equal(result.size, TEXT_LIMIT + extra);
    assert.equal(result.truncated, truncated);
    assert.equal(server.requests.at(-1).range.split('-')[1], String(TEXT_LIMIT - 1));
  }
});

test('二进制：按开头有没有 NUL 判断，只问一次，不给内容', async t => {
  const { server, read } = opened(t, Buffer.concat([Buffer.from('ab'), Buffer.from([0]), Buffer.alloc(RANGE_BYTES * 2)]));
  const result = await read();
  assert.equal(result.kind, 'binary');
  assert.equal(result.bytes.length, 0);
  assert.equal(server.requests.length, 1);
});

test('是不是二进制只看开头：后面某一段里有 NUL，照样整份读完', async t => {
  const content = `${'x'.repeat(RANGE_BYTES)}\0${'y'.repeat(100)}`;
  const result = await opened(t, content).read();
  assert.equal(result.kind, 'text');
  assert.equal(result.text, content);
});

test('读到一半文件变短了：重读，拿到新的内容', async t => {
  for (const shorter of ['b'.repeat(RANGE_BYTES + 5), 'short\n']) { // 变短后下一段还读得到；或者下一段整个落在外面（416）
    const { server, read } = opened(t, 'a'.repeat(RANGE_BYTES * 2));
    let calls = 0;
    const serve = server.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => { if (++calls === 2) server.files['a.txt'] = shorter; return serve(url, init); });
    assert.equal((await read()).text, shorter);
  }
});

test('404 是「没有这个文件」，别的错误说明状态码', async t => {
  const missing = opened(t, undefined);
  await assert.rejects(missing.read(), { code: ErrorCode.NOT_FOUND });
  await assert.rejects(missing.source.media('a.txt'), { code: ErrorCode.NOT_FOUND });
  const broken = opened(t, 'x');
  broken.server.status['a.txt'] = 500;
  await assert.rejects(broken.read(), { code: ErrorCode.IO, message: '读取失败（HTTP 500）' });
  await assert.rejects(broken.source.media('a.txt'), { code: ErrorCode.IO });
});

test('请求直接失败说「没连上文件所在的电脑」；主动中止的原样抛', async t => {
  const { source } = opened(t, 'x');
  let reason = new TypeError('Failed to fetch');
  t.mock.method(globalThis, 'fetch', async () => { throw reason; });
  await assert.rejects(source.media('a.txt'), { code: ErrorCode.IO, message: '没连上文件所在的电脑' });
  reason = new DOMException('aborted', 'AbortError');
  await assert.rejects(source.read('a.txt', 0), reason);
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ pull: stream => stream.error(reason) })));
  await assert.rejects(source.read('a.txt', 0), reason);
});

test('大小用 HEAD 问；文件自己的地址原样用，任何时候都不带查询参数', async t => {
  const { server, source } = opened(t, 'abcde', '100%?#.mp4');
  const granted = await source.media('100%?#.mp4');
  assert.equal(granted.size, 5);
  assert.equal(granted.mtimeMs, null);
  assert.equal(server.requests[0].method, 'HEAD');
  assert.equal(granted.files.url('100%?#.mp4', '5-null'), OWN);
  assert.ok(!granted.files.url('b.png', '5-null').includes('?'));
});

test('隔壁文件的地址以文件的地址为基准，每一段先编码：空格、中文、#、?、%、:、../', t => {
  const { source } = opened(t, 'x', 'a.md');
  for (const [target, expected] of [
    ['a b.png', `${BASE}a%20b.png`], ['图 片.png', `${BASE}%E5%9B%BE%20%E7%89%87.png`], ['a#L3.md', `${BASE}a%23L3.md`], ['x?y.md', `${BASE}x%3Fy.md`],
    ['50%.md', `${BASE}50%25.md`], ['c:d.md', `${BASE}c%3Ad.md`], ['../up.png', 'coda-view://opaque.test/T0ken/dir/up.png'], ['./m/n.mtl', `${BASE}m/n.mtl`],
  ]) assert.equal(source.files.url(target), expected, target);
  assert.equal(source.files.dir('a.md'), BASE);
  assert.equal(source.files.dir('m/n.mtl'), `${BASE}m/`);
  assert.equal(source.files.dir('../n.mtl'), 'coda-view://opaque.test/T0ken/dir/');
  assert.equal(source.files.url('a.md'), OWN);
});

test('链接目标：原样给相对路径（悬停提示看得懂），# 后面的和名字里的 # 分得开；查询参数去掉；/ 开头的不认', t => {
  const { source } = opened(t, 'x', 'a.md');
  const link = href => resolveRelativePath('a.md', href, source.resolve, true);
  assert.equal(link('b.md'), 'b.md');
  assert.equal(link('b.md#L12'), 'b.md\n#L12');
  assert.equal(link('a%23L3.md'), 'a#L3.md');
  assert.equal(link('%E5%9B%BE%20.md?raw=1#usage'), '图 .md\n#usage');
  assert.equal(source.resolve('m.obj', '/etc/m.mtl'), null);
  assert.equal(addressOf('b.md'), source.files.url(link('b.md')));
});

for (const [what, href, target] of [
  ['只有行号数字', 'b.md#12', 'b.md\n#12'],
  ['行号区间', 'b.md#L12-L20', 'b.md\n#L12-L20'],
  ['标题', 'b.md#安装', 'b.md\n#安装'],
  ['空的', 'b.md#', 'b.md'],
]) {
  test(`链接里 # 后面的部分原样接上：${what}`, t => {
    const { source } = opened(t, 'x', 'a.md');
    assert.equal(resolveRelativePath('a.md', href, source.resolve, true), target);
  });
}
