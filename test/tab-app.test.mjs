// 标签里那一页（view/tab-app.mjs）：真实的页面入口和预览，配假 DOM、假的 window.coda 和假的文件地址。
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTabApp, visible } from './support/dom.mjs';
import { flush } from './support/fake.mjs';
import { installParser } from './support/htmlparser.mjs';
import { OWN, addressOf, fileServer } from './support/tabfiles.mjs';

const SAVE_MS = 300;
const lines = n => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

// state：上次记下的；open(address)：coda.open 的行为。reload() 收掉再开一页，记录带过去。
async function tab(t, { name = 'a.txt', files, platform = 'ios', state, line, open = async () => {}, server = fileServer(name, files), embed }) {
  if (!tab.timers.has(t)) { tab.timers.add(t); t.mock.timers.enable({ apis: ['setTimeout'] }); }
  t.mock.method(globalThis, 'fetch', (...args) => server.fetch(...args));
  const events = {}, saved = [], opened = [], copied = [];
  const coda = {
    platform, session: null, args: { file: { name, url: OWN, ...(line === undefined ? {} : { line }) } },
    getState: () => state, setState: value => { state = structuredClone(value); saved.push(state); },
    on: (event, fn) => { events[event] = fn; },
    open: address => { opened.push(address); return open(address); },
    copy: async text => { copied.push(text); },
    ...(embed ? { embed } : {}),
  };
  const page = await loadTabApp(t, coda);
  await flush();
  const byClass = cls => page.preview.find(el => el.classList.contains(cls));
  const ui = {
    server, events, saved, opened, copied, page,
    body: () => byClass('pbody')[0],
    // 左下角的小字、图标上面的提示、正文末尾的说明：看不见算没有。
    meta: () => (visible(byClass('pinfo')[0]) ? byClass('pinfo')[0].textContent : ''),
    warning: () => (visible(byClass('palert')[0]) ? byClass('palert')[0].children[0].textContent : null),
    note: () => byClass('pnote')[0]?.textContent ?? null,
    lit: () => page.preview.find(el => el.getAttribute('aria-pressed') === 'true' && visible(el)),
    text: () => byClass('pbody')[0].textContent,
    button: label => page.preview.find(el => el.tagName === 'BUTTON' && (el.textContent === label || el.getAttribute('aria-label') === label))[0],
    mark: () => (byClass('lmarks')[0] ? byClass('lmarks')[0].textContent.length + 1 : null), // 标着第几行：前面垫了几个换行
    all: tag => page.preview.find(el => el.tagName === tag),
    state: () => state,
    hint: () => (page.hint.hidden ? null : page.hint.textContent),
    async save() { t.mock.timers.tick(SAVE_MS); await flush(); return state; },
    async scroll(top) { ui.body().scrollTop = top; ui.body().dispatch('scroll'); return ui.save(); },
    async context(args = {}) { await events.context({ args: { file: { name, url: OWN, ...args } } }); await flush(); },
    reload: (options = {}) => tab(t, { name, platform, open, server, state, line, embed, ...options }),
  };
  return ui;
}
tab.timers = new WeakSet();

test('记住看到哪：滚动位置、显示方式边看边记；收掉再开一页回到原处', async t => {
  const first = await tab(t, { name: 'a.md', files: { 'a.md': '# T\n\nbody\n' } });
  assert.equal(first.all('H1').length, 1);
  first.button('源码').dispatch('click');
  await flush();
  await first.scroll(80);
  assert.deepEqual(first.state(), { v: 1, top: 80, left: 0, mode: 'source', time: 0, line: null });
  const second = await first.reload();
  assert.equal(second.all('H1').length, 0);
  assert.equal(second.body().scrollTop, 80);
  assert.equal(second.button('源码').getAttribute('aria-pressed'), 'true');
});

test('回到原处之后图片才加载完：重新摆回去；用户动过、换过显示方式、开过查找、跳过行号就不动了', async t => {
  const state = { v: 1, top: 300, left: 0, mode: null, time: 0, line: null };
  for (const [what, move] of [
    [null, () => {}],
    ['滚轮', ui => ui.body().dispatch('wheel')],
    ['切到源码', async ui => { ui.button('源码').dispatch('click'); await flush(); }],
    ['查找', ui => ui.button('查找').dispatch('click')],
    ['带行号又打开', ui => ui.context({ line: 2 })],
  ]) {
    const ui = await tab(t, { name: 'a.md', files: { 'a.md': '![x](x.png)\n\ntext\n' }, state });
    const image = ui.all('IMG')[0];
    assert.equal(image.loading, 'eager');
    await move(ui);
    ui.body().scrollTop = 480; // 图片撑开后浏览器把位置挪走了，或者用户已经在别处
    image.dispatch('load');
    assert.equal(ui.body().scrollTop, what ? 480 : 300, what ?? '什么都没做');
  }
});

test('图片没到齐时：记的仍是要回到的位置；到齐或加载失败、用户动过以后记当前位置', async t => {
  const state = { v: 1, top: 300, left: 0, mode: null, time: 0, line: null };
  for (const settle of [
    async ui => {
      const [x, y] = ui.all('IMG');
      x.dispatch('load');
      assert.equal((await ui.scroll(120)).top, 300); // 还有一张没到
      y.dispatch('error');
    },
    ui => ui.body().dispatch('wheel'),
  ]) {
    const ui = await tab(t, { name: 'a.md', files: { 'a.md': '![x](x.png)\n\n![y](y.png)\n' }, state });
    assert.equal((await ui.scroll(120)).top, 300); // 浏览器把摆不到的位置夹短了
    await settle(ui);
    assert.equal((await ui.scroll(120)).top, 120);
  }
});

test('行号只认正整数，别的当没有，文件照常显示', async t => {
  for (const line of [0, -3, 1.5, '7', null]) {
    const ui = await tab(t, { files: { 'a.txt': 'one\ntwo\n' }, line });
    assert.match(ui.text(), /two/);
    assert.equal(ui.mark(), null);
    await ui.context({ line });
    await ui.events.context({ args: {} });
    assert.equal(ui.mark(), null);
    assert.equal((await ui.save()).line, null);
  }
});

test('页面看不见时马上记，不等间隔；内容还没到时不记，免得盖掉上次的', async t => {
  const state = { v: 1, top: 50, left: 0, mode: null, time: 0, line: null };
  const server = fileServer('a.txt', { 'a.txt': lines(100) });
  const serve = server.fetch;
  let release;
  server.fetch = async (...args) => { await new Promise(go => { release = go; }); return serve(...args); };
  const ui = await tab(t, { server, state });
  ui.events.visibility(false);
  assert.equal(ui.saved.length, 0);
  release();
  await flush();
  assert.equal(ui.body().scrollTop, 50);
  ui.body().scrollTop = 70;
  ui.events.visibility(false);
  assert.equal(ui.state().top, 70);
});

test('坏的和旧版本的记录当没有', async t => {
  for (const state of [undefined, 'x', { v: 0, top: 30 }, { v: 1, top: -5, left: 'a', mode: 7, time: null }]) {
    const ui = await tab(t, { name: 'a.md', files: { 'a.md': '# T\n' }, state });
    assert.equal(ui.body().scrollTop, 0);
    assert.equal(ui.all('H1').length, 1);
  }
});

test('行号：第一次和换了一行时跳过去并标出来，和记录里一样时回到上次的位置', async t => {
  const first = await tab(t, { files: { 'a.txt': lines(100) }, line: 20 });
  assert.equal(first.mark(), 20);
  await first.save();
  assert.equal(first.state().line, 20);
  await first.scroll(400);
  const same = await first.reload();
  assert.equal(same.body().scrollTop, 400);
  assert.equal(same.mark(), 20);
  await same.scroll(400);
  const other = await same.reload({ line: 500 }); // 超过行数：停在最后一行
  assert.equal(other.body().scrollTop, 0); // 假 DOM 里每个元素的 offsetTop 都是 0：位置是按标记算的，不是记录里的 400
  assert.equal(other.mark(), 100);
  assert.equal((await other.save()).line, 500);
});

test('行号：Markdown 从头开始、仍是预览；HTML 直接看源码的那一行', async t => {
  const state = { v: 1, top: 200, left: 0, mode: 'source', time: 0, line: 2 };
  const md = await tab(t, { name: 'a.md', files: { 'a.md': '# T\n\nb\n' }, state, line: 3 });
  assert.equal(md.all('H1').length, 1);
  assert.equal(md.body().scrollTop, 0);
  installParser(t);
  const html = await tab(t, { name: 'a.html', files: { 'a.html': '<p>one</p>\n<p>two</p>\n' }, line: 2 });
  assert.equal(html.button('源码').getAttribute('aria-pressed'), 'true');
  assert.equal(html.mark(), 2);
});

test('又打开一次：没变什么都不动，变了换内容、位置不变，带行号就到那一行', async t => {
  const ui = await tab(t, { files: { 'a.txt': lines(100) } });
  const drawn = ui.body().children[0];
  await ui.scroll(120);
  await ui.context();
  assert.equal(ui.body().children[0], drawn);
  assert.equal(ui.body().scrollTop, 120);
  ui.server.files['a.txt'] = lines(101);
  await ui.context();
  assert.match(ui.text(), /line 101/);
  assert.equal(ui.body().scrollTop, 120);
  for (let n = 0; n < 2; n++) { // 同一行再点一次也跳
    ui.body().scrollTop = 120;
    await ui.context({ line: 40 });
    assert.equal(ui.mark(), 40);
    assert.equal(ui.body().scrollTop, 0);
  }
  assert.equal((await ui.save()).line, 40);
});

test('又打开一次带行号：HTML 从预览换到源码的那一行，Markdown 回到开头', async t => {
  installParser(t);
  const html = await tab(t, { name: 'a.html', files: { 'a.html': '<p>one</p>\n<p>two</p>\n' } });
  assert.deepEqual(html.lit(), []);
  await html.context({ line: 2 });
  assert.equal(html.button('源码').getAttribute('aria-pressed'), 'true');
  assert.equal(html.mark(), 2);
  const md = await tab(t, { name: 'a.md', files: { 'a.md': '# T\n' } });
  await md.scroll(90);
  await md.context({ line: 1 });
  assert.equal(md.body().scrollTop, 0);
});

// 正文提示里的「重试」（头部那个平时藏着，走的不是同一条路）。
async function retry(ui) {
  ui.body().find(el => el.tagName === 'BUTTON')[0].dispatch('click');
  await flush();
}
// 放着 a.txt、滚到 120 记下，然后文件没了、又打开一次。假 DOM 里清掉正文不会让位置归零，这里照浏览器归零。
async function lost(t, args, options = {}) {
  const content = lines(100);
  const ui = await tab(t, { files: { 'a.txt': content }, ...options });
  await ui.scroll(120);
  delete ui.server.files['a.txt'];
  await ui.context(args);
  assert.match(ui.text(), /文件已不存在/);
  ui.back = () => { ui.server.files['a.txt'] = content; };
  return ui;
}
const AT_120 = { v: 1, top: 120, left: 0, mode: null, time: 0, line: null };

test('又打开一次没读到：刚滚到的位置留着、什么都不记；重试读到了才到那一行、才记', async t => {
  const content = lines(100);
  const ui = await tab(t, { files: { 'a.txt': content } });
  ui.body().scrollTop = 120;
  ui.body().dispatch('scroll'); // 还没到记的时候
  delete ui.server.files['a.txt'];
  await ui.context({ line: 40 });
  assert.match(ui.text(), /文件已不存在/);
  assert.deepEqual(await ui.scroll(0), AT_120);
  ui.server.files['a.txt'] = content;
  await retry(ui);
  assert.equal(ui.mark(), 40);
  assert.equal((await ui.save()).line, 40);
});

test('又打开一次没读到、重新加载后带着同一个行号进来：跳到那一行', async t => {
  const server = fileServer('a.txt', {});
  const ui = await lost(t, { line: 40 }, { server: Object.assign(server, { files: { 'a.txt': lines(100) } }) });
  assert.deepEqual(await ui.scroll(0), AT_120);
  ui.back();
  const serve = server.fetch;
  let release;
  server.fetch = async (...args) => { await new Promise(go => { release = go; }); return serve(...args); };
  const next = await ui.reload({ line: 40 });
  next.body().clientHeight = -300; // 假 DOM 里 offsetTop 都是 0：让跳到那一行停在 100，和回到记下的位置分得开
  release();
  await flush();
  assert.equal(next.body().scrollTop, 100);
  assert.equal(next.mark(), 40);
});

test('又打开一次不带行号、没读到：重试后回到原来的位置', async t => {
  const ui = await lost(t, {});
  await ui.scroll(0);
  ui.back();
  await retry(ui);
  assert.equal(ui.body().scrollTop, 120);
  assert.equal((await ui.save()).top, 120);
});

test('又打开一次没读到：HTML 重试后在源码的那一行', async t => {
  installParser(t);
  const content = '<p>one</p>\n<p>two</p>\n';
  const ui = await tab(t, { name: 'a.html', files: { 'a.html': content } });
  const before = await ui.save();
  delete ui.server.files['a.html'];
  await ui.context({ line: 2 });
  assert.deepEqual(await ui.save(), before);
  ui.server.files['a.html'] = content;
  await retry(ui);
  assert.equal(ui.button('源码').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.mark(), 2);
  assert.equal((await ui.save()).line, 2);
});

test('又打开一次没读到：Markdown 重试后从头开始', async t => {
  const ui = await tab(t, { name: 'a.md', files: { 'a.md': '# T\n' } });
  const before = await ui.scroll(90);
  delete ui.server.files['a.md'];
  await ui.context({ line: 1 });
  assert.deepEqual(await ui.scroll(0), before);
  ui.server.files['a.md'] = '# T\n';
  await retry(ui);
  assert.equal(ui.body().scrollTop, 0);
  assert.equal((await ui.save()).line, 1);
});

test('没读到时又打开一次，以后来的为准：换了行号到新的那一行', async t => {
  const ui = await lost(t, { line: 40 });
  assert.deepEqual(await ui.scroll(0), AT_120);
  ui.back();
  await ui.context({ line: 60 });
  assert.equal(ui.mark(), 60);
  assert.equal((await ui.save()).line, 60);
});

test('没读到时又打开一次，以后来的为准：不带行号回到原来的位置', async t => {
  const ui = await lost(t, { line: 40 });
  await ui.scroll(0);
  ui.back();
  await ui.context();
  assert.equal(ui.body().scrollTop, 120);
  assert.equal(ui.mark(), null);
  assert.deepEqual(await ui.save(), AT_120);
});

test('又打开一次更新失败、旧正文还在：照样到那一行并记下', async t => {
  const ui = await tab(t, { files: { 'a.txt': lines(100) } });
  ui.server.status['a.txt'] = 403;
  await ui.context({ line: 40 });
  assert.match(ui.warning(), /更新失败/);
  assert.equal(ui.mark(), 40);
  assert.equal((await ui.save()).line, 40);
});

test('第一次打开还没读完又打开一次：读到以后仍回到上次的位置', async t => {
  const server = fileServer('a.txt', { 'a.txt': lines(100) });
  const serve = server.fetch, held = [];
  server.fetch = async (...args) => { await new Promise(go => held.push(go)); return serve(...args); };
  const ui = await tab(t, { server, state: AT_120 });
  ui.events.context({ args: { file: { name: 'a.txt', url: OWN } } });
  while (held.length) { held.shift()(); await flush(); }
  assert.equal(ui.body().scrollTop, 120);
  assert.deepEqual(await ui.save(), AT_120);
});

// 从这里起请求发出去就没有回音（连不上文件所在的电脑时就是这样）。返回的函数恢复正常并放行。
function stall(server, matches = () => true) {
  const serve = server.fetch, held = [];
  server.fetch = async (url, init = {}) => {
    if (matches(init)) await new Promise(go => held.push(go));
    return serve(url, init);
  };
  return () => { server.fetch = serve; held.forEach(go => go()); };
}

test('重读还没回来：旧正文上的滚动照常记，行号还是到过的那一行；重新加载再带新行号进来照样跳过去', async t => {
  for (const args of [{}, { line: 40 }]) {
    const ui = await tab(t, { files: { 'a.txt': lines(100) }, line: 20 });
    await ui.save();
    const release = stall(ui.server);
    await ui.context(args);
    ui.body().scrollTop = 240;
    ui.body().dispatch('scroll');
    ui.events.visibility(false);
    assert.deepEqual(ui.state(), { v: 1, top: 240, left: 0, mode: null, time: 0, line: 20 });
    release();
    if (args.line === undefined) continue;
    const next = await ui.reload({ line: 40 });
    assert.equal(next.mark(), 40);
    assert.equal(next.body().scrollTop, 0); // 假 DOM 里跳到某一行停在 0，回到记下的位置是 240
  }
});

test('重读还没回来，视频接着放：进度照常记', async t => {
  const { server, ui, player } = await media(t, MiB, { platform: 'ios' });
  const release = stall(server, init => init.method === 'HEAD');
  await ui.context();
  player().readyState = 1;
  player().currentTime = 33;
  player().dispatch('timeupdate');
  assert.equal((await ui.save()).time, 33);
  release();
});

test('「更新失败」以后点头部的「重试」，文件没了：记录不变', async t => {
  const ui = await tab(t, { files: { 'a.txt': lines(100) } });
  await ui.scroll(120);
  ui.server.status['a.txt'] = 403;
  await ui.context();
  assert.match(ui.warning(), /更新失败/);
  delete ui.server.status['a.txt'];
  delete ui.server.files['a.txt'];
  ui.button('重试').dispatch('click');
  await flush();
  assert.match(ui.text(), /文件已不存在/);
  assert.deepEqual(await ui.scroll(0), AT_120);
});

test('切「文本」换到「3D」时文件没了：记录不变', async t => {
  const state = { v: 1, top: 0, left: 0, mode: 'text', time: 0, line: null };
  const ui = await tab(t, { name: 'm.obj', files: { 'm.obj': 'v 0 0 0\n' }, state });
  const before = await ui.scroll(120);
  delete ui.server.files['m.obj'];
  ui.button('文本').dispatch('click'); // 亮着的再点一次回到 3D
  await flush();
  assert.match(ui.text(), /文件已不存在/);
  assert.deepEqual(await ui.scroll(0), before);
});

test('切显示方式要重读、读得慢：读到以后就记，不等滚动或切走', async t => {
  const state = { v: 1, top: 0, left: 0, mode: 'text', time: 0, line: null };
  const ui = await tab(t, { name: 'm.obj', files: { 'm.obj': 'v 0 0 0\n' }, state });
  await ui.save();
  const release = stall(ui.server);
  ui.button('文本').dispatch('click'); // 亮着的再点一次回到 3D
  await ui.save(); // 过了记的间隔，还没读到
  release();
  await flush();
  assert.equal((await ui.save()).mode, '3d');
});

test('没有头部：没有文件名、路径和拷贝路径，文字读完以后没有小字；「查找」只在有可查找的文字时有，⌘F 打开', async t => {
  const ui = await tab(t, { platform: 'mac', files: { 'a.txt': 'one\ntwo\n' } });
  assert.equal(ui.meta(), '');
  assert.equal(ui.page.preview.find(el => el.classList.contains('phead')).length, 0);
  assert.equal(ui.button('拷贝路径'), undefined);
  assert.equal(ui.page.preview.find(el => el.classList.contains('pname')).length, 0);
  assert.ok(visible(ui.button('查找')));
  let prevented = false;
  globalThis.document.emit({ type: 'keydown', key: 'f', metaKey: true, preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.ok(visible(ui.page.preview.find(el => el.classList.contains('fbar'))[0]));
  const binary = await tab(t, { name: 'a.log', files: { 'a.log': 'a\0b' } });
  assert.ok(!visible(binary.button('查找')));
  assert.match(binary.text(), /二进制文件，不预览。.*「⋯」里换成「内置预览」/);
  assert.equal(binary.button('用 Coda 打开'), undefined);
});

test('文件不在了、读不出来：原地说明原因，能重试', async t => {
  const ui = await tab(t, { files: {} });
  assert.match(ui.text(), /文件已不存在/);
  ui.server.files['a.txt'] = 'back';
  ui.button('重试').dispatch('click');
  await flush();
  assert.match(ui.text(), /back/);
  const broken = fileServer('a.txt', { 'a.txt': 'x' });
  broken.status['a.txt'] = 403;
  const second = await tab(t, { server: broken });
  assert.match(second.text(), /读不到这个文件读取失败（HTTP 403）/);
  broken.status['a.txt'] = undefined;
  second.button('重试').dispatch('click');
  await flush();
  assert.match(second.text(), /x/);
});

test('请求直接失败：原地说「没连上文件所在的电脑」，不露浏览器的英文，能重试', async t => {
  const server = fileServer('a.txt', { 'a.txt': 'back' });
  const serve = server.fetch;
  server.fetch = async () => { throw new TypeError('Load failed'); };
  const ui = await tab(t, { server });
  assert.equal(ui.text(), '读不到这个文件没连上文件所在的电脑重试');
  server.fetch = serve;
  ui.body().find(el => el.tagName === 'BUTTON')[0].dispatch('click');
  await flush();
  assert.match(ui.text(), /back/);
});

test('回答读到一半断掉：同样说「没连上文件所在的电脑」，能重试', async t => {
  const server = fileServer('a.txt', { 'a.txt': 'back' });
  const serve = server.fetch;
  server.fetch = async () => new Response(new ReadableStream({
    start: stream => stream.enqueue(new Uint8Array(1)),
    pull: stream => stream.error(new TypeError('network error')),
  }), { status: 206, headers: { 'content-range': 'bytes 0-3/4' } });
  const ui = await tab(t, { server });
  assert.equal(ui.text(), '读不到这个文件没连上文件所在的电脑重试');
  server.fetch = serve;
  ui.body().find(el => el.tagName === 'BUTTON')[0].dispatch('click');
  await flush();
  assert.match(ui.text(), /back/);
});

test('3D：上次看的是文本就回到文本，还能切回 3D', async t => {
  const files = { 'm.obj': 'v 0 0 0\n' };
  const text = await tab(t, { name: 'm.obj', files, state: { v: 1, top: 0, left: 0, mode: 'text', time: 0, line: null } });
  assert.match(text.text(), /v 0 0 0/);
  assert.equal(text.button('文本').getAttribute('aria-pressed'), 'true');
  text.button('文本').dispatch('click');
  await flush();
  assert.equal((await text.save()).mode, '3d');
});

const LINKS = '![up](../pic.png)\n\n[隔壁](b%20c.md?raw=1#L7) [上级](../d.pdf) [本页](#t) [外部](https://example.com/)\n\n# T\n';

test('链接：隔壁文件交给 Coda 打开，带行号的接 #L；图片用解析出的地址；本页标题留在页内', async t => {
  const ui = await tab(t, { name: 'a.md', files: { 'a.md': LINKS } });
  assert.equal(ui.all('IMG')[0].getAttribute('src'), addressOf('../pic.png'));
  const links = ui.all('A');
  assert.equal(links[0].getAttribute('title'), 'b c.md\n#L7');
  for (const link of links) link.dispatch('click');
  await flush();
  assert.deepEqual(ui.opened, [`${addressOf('b c.md')}#L7`, addressOf('../d.pdf'), 'https://example.com/']);
  assert.equal(ui.hint(), null);
});

test('链接打不开：旧客户端的报错带着我们的地址，提示更新 Coda；别的原因照说', async t => {
  let reason;
  const ui = await tab(t, { name: 'a.md', files: { 'a.md': LINKS, 'b c.md': 'b\n' }, open: async address => { throw new Error(reason(address)); } });
  for (const [say, expected] of [
    [address => `打不开 ${address}`, '更新 Coda 后才能打开这个链接'],
    [address => `打不开 ${address.split('#')[0]}`, '更新 Coda 后才能打开这个链接'],
    [() => '文件不存在', '打不开链接：文件不存在'],
  ]) {
    reason = say;
    ui.all('A')[0].dispatch('click');
    await flush();
    assert.equal(ui.hint(), expected);
  }
  reason = () => '系统拒绝';
  ui.all('A')[2 + 1].dispatch('click'); // 外部链接
  await flush();
  assert.equal(ui.hint(), '打不开链接：系统拒绝');
});

// 报错里带着我们的地址时的三种提示。
async function refusal(t, link) {
  const ui = await tab(t, { name: 'a.md', files: { 'a.md': `${link}\n`, 'ok.md': 'ok\n' }, open: async address => { throw new Error(`打不开 ${address}`); } });
  const before = ui.server.requests.length;
  ui.all('A')[0].dispatch('click');
  await flush();
  return { hint: ui.hint(), requests: ui.server.requests.slice(before) };
}

test('链接打不开：这个文件读得到，才提示更新 Coda', async t => {
  const { hint, requests } = await refusal(t, '[在](ok.md#L2)');
  assert.equal(hint, '更新 Coda 后才能打开这个链接');
  assert.deepEqual(requests.map(r => [r.method, r.url]), [['HEAD', addressOf('ok.md')]]);
});

test('链接打不开：链到文件夹的直接说，不发请求', async t => {
  assert.deepEqual(await refusal(t, '[目录](sub/#L2)'), { hint: '打不开链接：这是文件夹', requests: [] });
});

test('链接打不开：读不到这个文件时说读不到的原因', async t => {
  assert.equal((await refusal(t, '[没有](gone.md)')).hint, '打不开链接：没有这个文件');
});

// ---- 音视频 ----

const MiB = 1024 * 1024;
// 受控的音视频地址：HEAD 报 size；整份 GET 的数据由测试一块一块给。
function mediaServer(t, size) {
  const server = { size, gets: [], aborted: 0, clock: 0 };
  server.fetch = async (url, { method = 'GET', signal } = {}) => {
    if (method === 'HEAD') return new Response(null, { headers: { 'content-length': String(server.size) } });
    let stream;
    const body = new ReadableStream({ start: controller => { stream = controller; } });
    signal.addEventListener('abort', () => { server.aborted++; try { stream.error(new Error('aborted')); } catch { /* 已经结束 */ } });
    server.gets.push({ url, send: async bytes => { stream.enqueue(new Uint8Array(bytes)); await flush(); }, end: async () => { stream.close(); await flush(); } });
    return new Response(body);
  };
  t.mock.method(performance, 'now', () => server.clock);
  server.blobs = [];
  server.revoked = [];
  t.mock.method(URL, 'createObjectURL', blob => { server.blobs.push(blob); return `blob:${server.blobs.length}`; });
  t.mock.method(URL, 'revokeObjectURL', url => server.revoked.push(url));
  return server;
}
const media = async (t, size, options = {}) => {
  const server = mediaServer(t, size);
  const ui = await tab(t, { name: 'a.mp4', server, platform: 'mac', ...options });
  return { server, ui, player: () => ui.all('VIDEO')[0] };
};

test('Mac：4 秒内读得完的读进内存再播，读的时候显示读了多少；进度回到上次、不自动播', async t => {
  const { server, ui, player } = await media(t, 2 * MiB, { state: { v: 1, top: 0, left: 0, mode: null, time: 9, line: null } });
  assert.equal(player().getAttribute('src'), null);
  server.clock = 600;
  await server.gets[0].send(MiB);
  assert.match(ui.text(), /读取中 1\.0 MiB \/ 2\.0 MiB/);
  await server.gets[0].send(MiB);
  await server.gets[0].end();
  assert.equal(player().getAttribute('src'), 'blob:1');
  assert.equal(player().preload, 'auto');
  assert.equal(server.blobs[0].size, 2 * MiB);
  assert.equal(server.blobs[0].type, 'video/mp4');
  assert.doesNotMatch(ui.text(), /读取中|正在准备/);
  assert.equal(player().getAttribute('autoplay'), null);
  player().readyState = 1;
  player().dispatch('loadedmetadata');
  assert.equal(player().currentTime, 9);
  player().currentTime = 21.5;
  player().dispatch('timeupdate');
  assert.equal((await ui.save()).time, 21.5);
  player().readyState = 0; // 元素清空时报的 0 不记
  player().currentTime = 0;
  player().dispatch('timeupdate');
  assert.equal((await ui.save()).time, 21.5);
});

test('Mac：按当前速度 4 秒内读不完的，马上停下改用地址，能播之前说明', async t => {
  const { server, ui, player } = await media(t, 40 * MiB);
  server.clock = 100;
  await server.gets[0].send(64 * 1024); // 刚开始，还不拿它估速度
  assert.equal(player().getAttribute('src'), null);
  server.clock = 600;
  await server.gets[0].send(64 * 1024);
  assert.equal(player().getAttribute('src'), OWN);
  assert.equal(server.aborted, 1);
  assert.match(ui.text(), /正在准备播放…/);
  player().dispatch('canplay');
  assert.doesNotMatch(ui.text(), /正在准备/);
  assert.equal(server.blobs.length, 0);
});

test('Mac：4 秒没读完（一直没有数据）也改用地址', async t => {
  const { server, player } = await media(t, MiB);
  t.mock.timers.tick(3999);
  await flush();
  assert.equal(player().getAttribute('src'), null);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(player().getAttribute('src'), OWN);
  assert.equal(server.aborted, 1);
});

test('超过 64 MiB、iPhone：一律直接用地址，不读进内存', async t => {
  for (const [size, platform] of [[64 * MiB + 1, 'mac'], [MiB, 'ios']]) {
    const { server, player } = await media(t, size, { platform });
    assert.equal(player().getAttribute('src'), OWN);
    assert.equal(server.gets.length, 0);
  }
  const { server } = await media(t, 64 * MiB);
  assert.equal(server.gets.length, 1);
});

test('打开以后才出错：说放不了并给「重试」，重新读这个文件，回到记下的进度', async t => {
  const { ui, player } = await media(t, MiB, { platform: 'ios' });
  const first = player();
  first.readyState = 1;
  first.currentTime = 12;
  first.dispatch('timeupdate');
  first.dispatch('error');
  assert.match(ui.text(), /这台设备放不了这种格式.*重试/);
  assert.equal(player(), undefined);
  ui.body().find(el => el.tagName === 'BUTTON')[0].dispatch('click');
  await flush();
  assert.notEqual(player(), first);
  assert.equal(player().getAttribute('src'), OWN);
  player().dispatch('loadedmetadata');
  assert.equal(player().currentTime, 12);
});

test('又打开一次只比大小，没变不重读；变了直接换上新的，停掉还在读的、旧的内容不会放出来，回到原来那一秒', async t => {
  const { server, ui, player } = await media(t, 2 * MiB);
  const old = server.gets[0], first = player();
  first.readyState = 1;
  first.currentTime = 12;
  first.dispatch('timeupdate');
  await ui.context();
  assert.equal(server.gets.length, 1);
  assert.equal(player(), first);
  first.currentTime = 15; // 没变的那次之后照样记
  first.dispatch('timeupdate');
  assert.equal((await ui.save()).time, 15);
  server.size = 3 * MiB;
  await ui.context();
  assert.doesNotMatch(ui.meta(), /文件已变化/);
  assert.equal(server.aborted, 1);
  assert.equal(server.gets.length, 2);
  await assert.rejects(old.send(1)); // 旧的读取已经停了
  assert.equal(first.getAttribute('src'), null);
  assert.equal(player().getAttribute('src'), null);
  await server.gets[1].send(3 * MiB);
  await server.gets[1].end();
  assert.equal(player().getAttribute('src'), 'blob:1');
  player().dispatch('loadedmetadata');
  assert.equal(player().currentTime, 15);
  assert.equal(player().getAttribute('autoplay'), null);
  server.size = 4 * MiB;
  await ui.context();
  assert.deepEqual(server.revoked, ['blob:1']);
});

test('又打开一次更新失败、点「重试」时大小变了：同样直接换上新的', async t => {
  const { server, ui, player } = await media(t, MiB, { platform: 'ios' });
  const first = player(), serve = server.fetch;
  server.fetch = async () => new Response('', { status: 403 });
  await ui.context();
  assert.match(ui.warning(), /更新失败/);
  server.fetch = serve;
  server.size = 2 * MiB;
  ui.button('重试').dispatch('click');
  await flush();
  assert.notEqual(player(), first);
  assert.equal(ui.warning(), null);
  assert.doesNotMatch(ui.meta(), /更新失败|文件已变化/);
});

test('页面收掉：释放 blob:，停掉还在读的', async t => {
  const done = await media(t, 10);
  await done.server.gets[0].send(10);
  await done.server.gets[0].end();
  globalThis.window.emit({ type: 'pagehide' });
  assert.deepEqual(done.server.revoked, ['blob:1']);
  const reading = await media(t, MiB);
  globalThis.window.emit({ type: 'pagehide' });
  assert.equal(reading.server.aborted, 1);
});

// ---- 网页 ----

const PAGE = '<p>one</p>\n<p>two</p>\n';
// 假的 coda.embed：记下收到的地址，每次回一个新地址；refuse 为真时拒绝。
function embedder() {
  const embed = async url => {
    embed.given.push(url);
    if (embed.refuse) throw new Error('不行');
    return { url: `coda-web://page/${embed.given.length}` };
  };
  embed.given = [];
  return embed;
}
async function web(t, { name = 'a.html', content = PAGE, embed = embedder(), ...options } = {}) {
  installParser(t);
  return withWeb(await tab(t, { name, files: { [name]: content }, embed, ...options }), embed);
}
function withWeb(ui, embed) {
  const reload = ui.reload;
  return Object.assign(ui, {
    embed,
    reload: async options => withWeb(await reload(options), embed),
    frame: () => ui.all('IFRAME')[0],
    pressed: () => ui.lit().map(button => button.getAttribute('aria-label')),
    // 「网页」是平常的样子，没有自己的图标：点亮着的那个回到它。
    async choose(label) { (label === '网页' ? ui.lit()[0] : ui.button(label)).dispatch('click'); await flush(); },
    reads: () => ui.server.requests.filter(request => request.method === 'GET').length,
    findKey() {
      let prevented = false;
      globalThis.document.emit({ type: 'keydown', key: 'f', metaKey: true, preventDefault: () => { prevented = true; } });
      return prevented;
    },
    findBar: () => visible(ui.page.preview.find(el => el.classList.contains('fbar'))[0]),
  });
}

test('网页：默认「网页」，文件地址原样交给 coda.embed、换回的地址进框；只读开头一段；加载出来前写「读取中…」', async t => {
  const ui = await web(t, { platform: 'mac' });
  assert.deepEqual(ui.pressed(), []);
  assert.ok(ui.button('阅读') && ui.button('源码') && !ui.button('预览') && !ui.button('网页'));
  assert.deepEqual(ui.embed.given, [OWN]);
  assert.equal(ui.frame().getAttribute('src'), 'coda-web://page/1');
  assert.ok(['sandbox', 'allow'].every(name => ui.frame().getAttribute(name) === null));
  assert.ok(ui.body().classList.contains('web'));
  assert.deepEqual(ui.server.requests.map(request => [request.method, request.range]), [['GET', 'bytes=0-262143']]);
  assert.equal(ui.meta(), '读取中…');
  ui.frame().dispatch('load');
  ui.frame().dispatch('load'); // 可能不止一次
  assert.equal(ui.meta(), '');
  assert.ok(!visible(ui.button('查找')));
  assert.ok(!ui.findKey());
  assert.equal((await ui.save()).mode, 'web');
});

const scheme = content => `<meta name="color-scheme" content="${content}">\n`;
const backing = ui => ['white', 'auto', 'dark'].filter(name => ui.frame().classList.contains(name));

test('网页：按源码里声明的深浅垫底，又打开一次重新判断；每次只发一个请求', async t => {
  for (const [head, expected] of [['', 'white'], [scheme('light dark'), 'auto'], [scheme('dark'), 'dark']]) {
    const ui = await web(t, { content: head + PAGE });
    assert.deepEqual(backing(ui), [expected], head);
    assert.ok(ui.frame().classList.contains('web'));
  }
  const ui = await web(t);
  for (const [head, expected] of [[scheme('dark'), 'dark'], [scheme('light dark'), 'auto'], ['', 'white']]) {
    const before = ui.server.requests.length;
    ui.server.files['a.html'] = head + PAGE;
    await ui.context();
    assert.deepEqual(backing(ui), [expected], head);
    assert.equal(ui.server.requests.length, before + 1);
  }
});

test('网页：超过 256 KiB 的只看开头一段，加载出来以后没有小字', async t => {
  const content = scheme('dark') + ' '.repeat(300 * 1024) + '<style>:root { color-scheme: light }</style>';
  const ui = await web(t, { content });
  assert.deepEqual(backing(ui), ['dark']);
  assert.equal(ui.server.requests.length, 1);
  ui.frame().dispatch('load');
  assert.equal(ui.meta(), '');
});

test('网页：三种看法来回切，各自记住；从「网页」过来读一次，「阅读」「源码」之间不重读', async t => {
  const ui = await web(t, { platform: 'mac' });
  await ui.choose('阅读');
  assert.equal(ui.all('IFRAME').length, 0);
  assert.ok(!ui.body().classList.contains('web'));
  assert.match(ui.all('P')[0].textContent, /one/);
  const read = ui.reads();
  assert.equal(read, 2); // 「网页」读开头一段一次，换到「阅读」读正文一次
  await ui.choose('源码');
  await ui.choose('阅读');
  await ui.choose('源码');
  assert.equal(ui.reads(), read);
  await ui.scroll(120);
  const again = await ui.reload();
  assert.equal(again.all('IFRAME').length, 0);
  assert.equal(again.body().scrollTop, 120);
  assert.equal(again.button('源码').getAttribute('aria-pressed'), 'true');
  // 换到「网页」：查找条收起、⌘F 不拦、位置不记；换回来从头、能查找
  assert.ok(again.findKey());
  await again.choose('网页');
  assert.equal((await again.save()).mode, 'web');
  assert.ok(!again.findBar());
  assert.ok(!again.findKey());
  assert.equal(again.embed.given.length, 2);
  await again.choose('源码');
  assert.equal(again.body().scrollTop, 0);
  assert.ok(visible(again.button('查找')));
  again.button('查找').dispatch('click');
  assert.ok(again.findBar());
  await again.choose('网页');
  assert.ok(!again.findBar());
});

test('网页：没有 coda.embed、.xhtml 还是「预览／源码」', async t => {
  for (const [name, embed] of [['a.html', null], ['a.xhtml', embedder()]]) {
    const ui = await web(t, { name, embed });
    assert.deepEqual(ui.pressed(), [], name);
    assert.equal(ui.button('网页'), undefined);
    assert.equal(ui.all('IFRAME').length, 0);
    if (embed) assert.deepEqual(embed.given, []);
  }
  const htm = await web(t, { name: 'A.HTM' });
  assert.deepEqual(htm.pressed(), []);
  assert.ok(htm.frame() && htm.button('阅读'));
});

test('网页：coda.embed 拒绝就换到「阅读」并说明，记下的也是「阅读」；又打开时被拒绝一样', async t => {
  const embed = Object.assign(embedder(), { refuse: true });
  const ui = await web(t, { embed });
  assert.deepEqual(ui.pressed(), ['阅读']);
  assert.match(ui.all('P')[0].textContent, /one/);
  assert.equal(ui.hint(), '网页打不开，改看阅读版');
  assert.equal(ui.meta(), '');
  assert.equal((await ui.save()).mode, 'preview');
  t.mock.timers.tick(5000); // 短提示，几秒就收
  assert.equal(ui.hint(), null);
  await ui.choose('源码');
  assert.equal(ui.hint(), null);
  embed.refuse = false;
  await ui.choose('网页');
  assert.ok(ui.frame());
  embed.refuse = true;
  await ui.context();
  assert.deepEqual(ui.pressed(), ['阅读']);
  assert.equal(ui.all('IFRAME').length, 0);
  assert.equal(ui.hint(), '网页打不开，改看阅读版');
});

test('网页：15 秒没加载出来就说明、给「重试」，框留着；迟到的 load 换回平时的文字', async t => {
  const ui = await web(t);
  const first = ui.frame();
  t.mock.timers.tick(14_999);
  assert.equal(ui.meta(), '读取中…');
  assert.ok(!visible(ui.button('重试')));
  t.mock.timers.tick(1);
  assert.equal(ui.warning(), '网页还没加载出来');
  assert.equal(ui.meta(), '读取中…');
  assert.ok(visible(ui.button('重试')));
  assert.equal(ui.frame(), first);
  first.dispatch('load');
  assert.equal(ui.meta(), '');
  assert.equal(ui.warning(), null);
  assert.ok(!visible(ui.button('重试')));
  // 「重试」换一个新框；旧框迟到的 load 不算到新的头上
  await ui.context();
  t.mock.timers.tick(15_000);
  const slow = ui.frame();
  await ui.choose('重试');
  assert.notEqual(ui.frame(), slow);
  assert.equal(ui.meta(), '读取中…');
  slow.dispatch('load');
  assert.equal(ui.meta(), '读取中…');
  t.mock.timers.tick(15_000);
  assert.equal(ui.warning(), '网页还没加载出来');
  // 换了看法，计时器不再管
  await ui.choose('源码');
  await ui.choose('网页');
  await ui.choose('源码'); // 这一页还没出来就走了
  t.mock.timers.tick(15_000);
  assert.equal(ui.warning(), null);
});

test('网页：又打开一次重新要地址、重新加载；读不到时旧画面留着，没了就说没了、能重试', async t => {
  const ui = await web(t);
  ui.frame().dispatch('load');
  const first = ui.frame();
  await ui.context();
  assert.deepEqual(ui.embed.given, [OWN, OWN]);
  assert.notEqual(ui.frame(), first);
  assert.equal(ui.frame().getAttribute('src'), 'coda-web://page/2');
  assert.equal(ui.meta(), '读取中…');
  const second = ui.frame();
  ui.server.status['a.html'] = 403;
  await ui.context();
  assert.equal(ui.frame(), second);
  assert.match(ui.warning(), /更新失败：读取失败（HTTP 403）/);
  second.dispatch('load'); // 旧画面迟到的 load 不盖掉「更新失败」
  assert.match(ui.warning(), /更新失败/);
  delete ui.server.status['a.html'];
  delete ui.server.files['a.html'];
  await ui.context();
  assert.match(ui.text(), /文件已不存在/);
  assert.equal(ui.all('IFRAME').length, 0);
  assert.ok(!ui.body().classList.contains('web'));
  assert.equal(ui.embed.given.length, 2);
  ui.server.files['a.html'] = PAGE;
  await retry(ui);
  assert.ok(ui.frame());
});

test('网页：第一次就读不到，原地说明、不要地址；重试读到了才放框', async t => {
  const server = fileServer('a.html', { 'a.html': PAGE });
  server.status['a.html'] = 403;
  const ui = await web(t, { server });
  assert.match(ui.text(), /读不到这个文件读取失败（HTTP 403）/);
  assert.deepEqual(ui.embed.given, []);
  delete ui.server.status['a.html'];
  await retry(ui);
  assert.ok(ui.frame());
});

test('网页：又打开一次带行号，到源码的那一行，不先重新加载网页', async t => {
  const ui = await web(t, { content: lines(100) });
  await ui.save();
  await ui.context({ line: 40 });
  assert.deepEqual(ui.pressed(), ['源码']);
  assert.equal(ui.embed.given.length, 1);
  assert.equal(ui.mark(), 40);
  assert.deepEqual(await ui.save(), { v: 1, top: 0, left: 0, mode: 'source', time: 0, line: 40 });
  // 回到「网页」再带行号打开一次，一样
  await ui.choose('网页');
  ui.body().clientHeight = -300; // 假 DOM 里 offsetTop 都是 0：跳到那一行停在 100
  await ui.context({ line: 40 });
  assert.equal(ui.embed.given.length, 2);
  assert.equal(ui.body().scrollTop, 100);
  assert.equal(ui.mark(), 40);
});

test('网页：带行号又打开时文件没了，重试读到以后到源码的那一行', async t => {
  const ui = await web(t, { content: lines(100) });
  delete ui.server.files['a.html'];
  await ui.context({ line: 40 });
  assert.match(ui.text(), /文件已不存在/);
  ui.server.files['a.html'] = lines(100);
  await retry(ui);
  assert.equal(ui.mark(), 40);
  assert.equal((await ui.save()).line, 40);
  assert.equal(ui.embed.given.length, 1);
});

test('网页：带行号读正文时人自己换回了「网页」，听后来的', async t => {
  const ui = await web(t, { content: lines(100) });
  const release = stall(ui.server, init => init.method !== 'HEAD'); // 读正文的请求扣着
  await ui.context({ line: 40 });
  await ui.choose('网页');
  release();
  await flush();
  assert.deepEqual(ui.pressed(), []);
  assert.ok(ui.frame());
  assert.equal((await ui.save()).line, 40);
});

test('网页：带着新行号打开直接看源码；行号和记下的一样时回到上次的看法', async t => {
  const first = await web(t, { line: 2 });
  assert.deepEqual(first.pressed(), ['源码']);
  assert.equal(first.mark(), 2);
  assert.deepEqual(first.embed.given, []);
  await first.choose('网页');
  await first.save();
  const again = await first.reload();
  assert.equal(again.all('IFRAME').length, 1);
});
