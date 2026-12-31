// 标签里那一页没有头部（设计 docs/design/phase-8.md 第 3 节）：右下角的图标、左下角的小字、图标上面的提示、正文末尾的说明。
// 位置和遮挡在真实浏览器里量（test/harness/tab.mjs）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountPreview } from '../view/preview.mjs';
import { Element, loadTabApp, visible } from './support/dom.mjs';
import { flush } from './support/fake.mjs';
import { installParser } from './support/htmlparser.mjs';
import { open as installDom } from './support/filepage.mjs';
import { OWN, fileServer } from './support/tabfiles.mjs';

const timers = new WeakSet();
async function tab(t, name, content, { platform = 'mac', embed, server = fileServer(name, { [name]: content }) } = {}) {
  if (!timers.has(t)) { timers.add(t); t.mock.timers.enable({ apis: ['setTimeout'] }); }
  t.mock.method(globalThis, 'fetch', (...args) => server.fetch(...args));
  const events = {};
  const page = await loadTabApp(t, {
    platform, session: null, args: { file: { name, url: OWN } }, getState: () => undefined, setState() {},
    on: (event, fn) => { events[event] = fn; }, open: async () => { throw new Error('打不开'); }, copy: async () => {}, ...(embed ? { embed } : {}),
  });
  await flush();
  return ui(page.preview, { server, page, events, context: async () => { events.context({ args: { file: { name, url: OWN } } }); await flush(); } });
}

function ui(el, extra) {
  const find = test => el.find(test);
  const byClass = cls => find(node => node.classList.contains(cls))[0];
  const group = () => byClass('pfloat');
  // 看得见的图标，按 DOM 顺序。
  const icons = () => group().find(node => (node.tagName === 'BUTTON' || node.tagName === 'SELECT') && visible(node));
  return {
    el, byClass, group, ...extra,
    body: () => byClass('pbody'),
    labels: () => icons().map(node => node.getAttribute('aria-label')),
    lit: () => icons().filter(node => node.getAttribute('aria-pressed') === 'true').map(node => node.getAttribute('aria-label')),
    button: label => find(node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') === label || node.textContent === label))[0],
    async press(label) { this.button(label).dispatch('click'); await flush(); },
    info: () => (visible(byClass('pinfo')) ? byClass('pinfo').textContent : null),
    warning: () => (visible(byClass('palert')) ? byClass('palert').children[0].textContent : null),
    note: () => byClass('pnote')?.textContent ?? null,
    key(key, more = {}) { byClass('pbody').dispatch('keydown', { key, ...more }); },
  };
}

const hint = page => (page.hint.hidden ? null : page.hint.textContent);

test('没有头部：图标是一组「显示方式」，排在正文前面；小字和提示各有自己的位置', async t => {
  const u = await tab(t, 'a.md', '# T\n');
  assert.equal(u.byClass('phead'), undefined);
  assert.deepEqual([u.group().getAttribute('role'), u.group().getAttribute('aria-label')], ['group', '显示方式']);
  const order = u.el.find(() => true);
  assert.ok(order.indexOf(u.group()) < order.indexOf(u.body()), 'Tab 先到图标');
  assert.deepEqual(u.labels(), ['源码', '查找']);
  assert.equal(u.info(), null, '读完以后没有小字');
  assert.equal(u.warning(), null);
  assert.equal(u.note(), null);
});

test('各种文件有哪几个图标：平常的样子没有图标，亮着的再点一次回到它', async t => {
  installParser(t);
  const u = await tab(t, 'a.html', '<p>x</p>\n', { embed: async () => ({ url: 'coda-web://p' }) });
  const state = () => [u.labels(), u.lit()];
  assert.deepEqual(state(), [['阅读', '源码'], []]);
  assert.deepEqual([u.button('阅读').title, u.button('源码').title], ['阅读', '源码']);
  await u.press('阅读');
  assert.deepEqual(state(), [['阅读', '源码', '查找'], ['阅读']]);
  assert.equal(u.button('阅读').title, '回到网页');
  await u.press('源码');
  assert.deepEqual(state(), [['阅读', '源码', '查找'], ['源码']]);
  assert.deepEqual([u.button('阅读').title, u.button('源码').title], ['阅读', '回到网页']);
  await u.press('源码');
  assert.deepEqual(state(), [['阅读', '源码'], []]);
  assert.equal(u.page.preview.find(n => n.tagName === 'IFRAME').length, 1);
});

test('Markdown、没有网页的 HTML、代码、3D 的文本：各自的图标和提示语', async t => {
  const md = await tab(t, 'a.md', '# T\n');
  await md.press('源码');
  assert.deepEqual([md.lit(), md.button('源码').title], [['源码'], '回到预览']);
  await md.press('源码');
  assert.deepEqual([md.lit(), md.button('源码').title], [[], '源码']);
  const code = await tab(t, 'a.js', 'const a = 1;\n');
  assert.deepEqual(code.labels(), ['查找']);
  const model = await tab(t, 'm.obj', 'v 0 0 0\n');
  assert.deepEqual(model.labels(), ['文本']); // 假 DOM 里没有 WebGL：只有文本的图标，没有检视
  await model.press('文本');
  assert.deepEqual([model.labels(), model.lit(), model.button('文本').title], [['文本', '查找'], ['文本'], '回到 3D']);
});

test('一个图标都没有：二进制、音视频、说明页', async t => {
  for (const [name, content] of [['a.log', 'a\0b'], ['a.mp4', 'x']]) {
    const u = await tab(t, name, content, { platform: 'ios' });
    assert.deepEqual(u.labels(), [], name);
    assert.ok(u.group().children.every(child => child.hidden), `${name}：组里的几样都收着，整块不出现`);
  }
});

test('音视频：左下角写大小，问到时长再接上', async t => {
  const u = await tab(t, 'a.mp4', 'x', { platform: 'ios' });
  assert.equal(u.info(), '1 B');
  const [video] = u.page.preview.find(n => n.tagName === 'VIDEO');
  video.duration = 65;
  video.dispatch('loadedmetadata');
  assert.equal(u.info(), '1 B · 1:05');
});

test('「查找」亮不亮只看查找条开没开：点图标、⌘F、Esc、「完成」、换看法、重读、收起再点', async t => {
  installParser(t);
  const u = await tab(t, 'a.html', '<p>x</p>\n', { embed: async () => ({ url: 'coda-web://p' }) });
  await u.press('源码');
  const state = () => [visible(u.byClass('fbar')), u.button('查找').getAttribute('aria-pressed'), u.button('查找').title];
  const ON = [true, 'true', '收起查找'], OFF = [false, 'false', '查找'];
  assert.deepEqual(state(), OFF);
  await u.press('查找');
  assert.deepEqual(state(), ON);
  await u.press('查找');
  assert.deepEqual(state(), OFF);
  assert.equal(globalThis.document.activeElement, u.body(), '收起后焦点回正文，同「完成」');
  globalThis.document.emit({ type: 'keydown', key: 'f', metaKey: true, preventDefault() {} });
  assert.deepEqual(state(), ON);
  u.key('Escape');
  assert.deepEqual(state(), OFF);
  await u.press('查找');
  await u.press('完成');
  assert.deepEqual(state(), OFF);
  await u.press('查找');
  await u.press('阅读'); // 文字换文字：查找条留着
  assert.deepEqual(state(), ON);
  await u.context(); // 又打开一次：同上
  assert.deepEqual(state(), ON);
  await u.press('阅读'); // 回到网页：没有正文，查找条收起
  assert.equal(u.button('查找').getAttribute('aria-pressed'), 'false');
  assert.ok(!visible(u.button('查找')));
  await u.press('源码');
  await u.press('查找');
  delete u.server.files['a.html'];
  await u.context(); // 重读发现没了
  assert.equal(u.button('查找').getAttribute('aria-pressed'), 'true', '查找条还开着');
  assert.equal(visible(u.byClass('fbar')), true);
});

test('正文末尾的说明：只显示前 1 MiB、没上色的原因，用「，」连起来，在正文外面', async t => {
  for (const [name, content, expected] of [
    ['a.js', 'x\n'.repeat(300_000), '不高亮'],
    ['a.js', `${'x'.repeat(20_000)}\n`, '行太长，不高亮'],
    ['a.txt', 'x\n'.repeat(700_000), '只显示前 1.0 MiB'],
    ['a.js', 'x\n'.repeat(700_000), '只显示前 1.0 MiB，不高亮'],
    ['a.txt', 'short\n', null],
  ]) {
    const u = await tab(t, name, content);
    assert.equal(u.note(), expected, `${name} ${content.length}`);
    assert.equal(u.info(), null);
    if (expected) assert.equal(u.byClass('pnote').parent, u.body(), '不在 .code、.md 里面');
  }
});

test('静态预览写在正文末尾，写全；换到源码就没有', async t => {
  installParser(t);
  const u = await tab(t, 'a.html', '<p>x</p>\n');
  assert.equal(u.note(), '静态预览：不运行脚本，样式和布局已简化');
  assert.equal(u.byClass('pnote').parent, u.body());
  await u.press('源码');
  assert.equal(u.note(), null);
});

test('预览出错改显示源码：短提示 5 秒，不写在正文末尾', async t => {
  installParser(t);
  globalThis.DOMParser = class { parseFromString() { throw new Error('解析器坏了'); } };
  const u = await tab(t, 'a.html', '<p>x</p>\n');
  assert.deepEqual(u.lit(), ['源码']);
  assert.equal(hint(u.page), '预览出错，改显示源码');
  assert.equal(u.note(), null);
  t.mock.timers.tick(5000);
  assert.equal(hint(u.page), null);
});

test('更新失败的提示一直留着，短提示来了又走不动它；好了才收', async t => {
  const u = await tab(t, 'a.md', '[x](gone.md)\n');
  const serve = u.server.fetch;
  u.server.status['a.md'] = 403;
  await u.context();
  assert.equal(u.warning(), '更新失败：读取失败（HTTP 403）');
  assert.ok(visible(u.button('重试')));
  u.page.preview.find(n => n.tagName === 'A')[0].dispatch('click');
  await flush();
  assert.match(hint(u.page), /^打不开链接/);
  t.mock.timers.tick(5000);
  assert.equal(hint(u.page), null);
  assert.equal(u.warning(), '更新失败：读取失败（HTTP 403）');
  delete u.server.status['a.md'];
  await u.press('重试');
  assert.equal(u.warning(), null);
});

test('「读取中」：同一行小字，带着晚点才显示的类；文字读完就收掉', async t => {
  const server = fileServer('a.txt', { 'a.txt': 'x\n' });
  const serve = server.fetch, held = [];
  server.fetch = async (...args) => { await new Promise(go => held.push(go)); return serve(...args); };
  const u = await tab(t, 'a.txt', '', { server });
  assert.equal(u.info(), '读取中…');
  assert.ok(u.byClass('pinfo').classList.contains('loading'));
  held.shift()();
  await flush();
  assert.equal(u.info(), null);
});

test('第一次打开就读不到文字文件：小字收掉', async t => {
  const u = await tab(t, 'a.txt', '', { server: Object.assign(fileServer('a.txt', { 'a.txt': 'x' }), { status: { 'a.txt': 403 } }) });
  assert.match(u.body().textContent, /读不到这个文件/);
  assert.equal(u.info(), null);
});

test('3D：「检视」是原生选择框，选了别的就亮；小字只写面数、动画段数和大小，UV 的通道范围不重复', async t => {
  await installDom(t, { path: 'x.txt', files: {} }); // 只为装好假 DOM 的全局
  const models = [];
  const mountModel = options => {
    const model = { options, cancel() {}, dispose() {} };
    models.push(model);
    return model;
  };
  const el = new Element('div');
  const preview = mountPreview(el, {
    read: async () => ({ data: '', size: 0, mtimeMs: 1, kind: 'binary', eof: true }),
    copy() {}, media: async () => ({ token: 'tok', size: 10, mtimeMs: 1 }), mountModel, floating: { say() {} },
  });
  const u = ui(el, {});
  await preview.open('m.glb');
  const { head, onMeta, onFail } = models[0].options;
  assert.equal(u.info(), '10 B');
  // 查看器读完把选择框放进槽里，每次换检视都报一次元信息。
  const select = new Element('select');
  select.setAttribute('aria-label', '检视');
  head.replaceChildren(select);
  head.hidden = false;
  const inspect = (value, meta) => { select.value = value; onMeta(['12 面', '1 段动画', ...(meta ? [meta] : [])]); };
  inspect('material');
  assert.deepEqual(u.labels(), ['检视']);
  assert.equal(select.title, '检视');
  assert.ok(!head.classList.contains('on'));
  assert.equal(u.info(), '10 B · 12 面 · 1 段动画');
  inspect('uv:uv', 'uv U[0, 1] V[0, 1]');
  assert.ok(head.classList.contains('on'));
  assert.equal(u.info(), '10 B · 12 面 · 1 段动画');
  inspect('material');
  assert.ok(!head.classList.contains('on'));
  assert.equal(head.children.length, 2, '图标只放一个，选择框还在');
  head.replaceChildren(); // 查看器出错
  head.hidden = true;
  onFail();
  assert.deepEqual(u.labels(), []);
  assert.equal(u.info(), null, '说明页没有小字');
});

test('不传 floating：照旧是头部，没有浮着的几样', async t => {
  await installDom(t, { path: 'x.txt', files: {} });
  const el = new Element('div');
  mountPreview(el, { read: async () => ({ data: '', size: 0, mtimeMs: 1, kind: 'text', eof: true }), copy() {}, findButton: true });
  const u = ui(el, {});
  assert.ok(u.byClass('phead'));
  for (const cls of ['pdock', 'pinfo', 'pfloat', 'palert']) assert.equal(u.byClass(cls), undefined, cls);
});
