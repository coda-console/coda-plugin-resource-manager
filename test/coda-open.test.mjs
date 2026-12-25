// coda.open 按类别记忆打开方式、「打开方式」菜单、白板进 Artifacts、打开得慢和打不开的提示、单在途防竞态与越界外链拦截。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { parseState } from '../view/model.mjs';
import { fileUrl, isBoard } from '../view/protocol.mjs';
import { loadApp, loadFileApp, visible } from './support/dom.mjs';
import { checkoutOf, deferred, fakeCoda, flush, tempDir, waitFor } from './support/fake.mjs';
import { start as openFilePage } from './support/filepage.mjs';
import { installParser } from './support/htmlparser.mjs';
import { hitRows, selectedHits, type } from './support/searchhost.mjs';
import { rowNamed } from './support/treehost.mjs';

const timersOn = new WeakSet();

async function open(t, { roots = {}, coda = {}, state: initialState = undefined, holdAddress = false, failAddress = null, platform = 'mac' } = {}) {
  if (!timersOn.has(t)) { timersOn.add(t); t.mock.timers.enable({ apis: ['setTimeout'] }); }
  const sent = [], opened = [], heldAddresses = [], state = [];
  const host = { sent, opened, heldAddresses, state, generation: 0, root: null, roots, holdAddress, failAddress };
  const page = await loadApp(t, {
    platform,
    postMessage: message => {
      sent.push(message);
      if (['list', 'read', 'media', 'address', 'search'].includes(message.type)) {
        queueMicrotask(() => answer(message));
      }
    },
    on: () => {},
    copy: () => {},
    getState: () => initialState,
    setState: value => state.push(JSON.parse(JSON.stringify(value))),
    open: target => { opened.push(target); return Promise.resolve(); },
    close: () => {},
    ...coda,
  });
  function answer(request) {
    if (request.generation !== host.generation) return;
    const files = host.roots[host.root?.path] ?? {};
    const base = { generation: request.generation, requestId: request.requestId };
    if (request.type === 'list') {
      const dir = request.path ? `${request.path}/` : '', kinds = new Map();
      for (const name of Object.keys(files)) if (name.startsWith(dir)) {
        const [head, rest] = name.slice(dir.length).split('/');
        kinds.set(head, rest === undefined ? 'file' : 'dir');
      }
      return page.post({ type: 'listed', ...base, entries: [...kinds].map(([name, kind]) => ({ name, kind })), nextCursor: null });
    }
    if (request.type === 'search') {
      const q = String(request.query ?? '').toLowerCase();
      const results = Object.keys(files).filter(name => name.toLowerCase().includes(q)).map(path => ({ path, kind: 'file' }));
      return page.post({ type: 'searched', ...base, results, stop: 'done', scanned: results.length, unreadable: 0 });
    }
    if (request.type === 'media') {
      const file = files[request.path];
      return page.post({ type: 'media_granted', ...base, token: 'tok', size: Buffer.byteLength(file.text), mtimeMs: file.mtimeMs ?? 100 });
    }
    if (request.type === 'address') {
      if (host.holdAddress) return heldAddresses.push(request);
      if (host.failAddress) return page.post({ type: 'addressed', ...base, error: host.failAddress });
      if (!files[request.path]) return page.post({ type: 'addressed', ...base, error: { code: 'not_found', message: '没有这个文件' } });
      return page.post({ type: 'addressed', ...base, path: `${host.root.path}/${request.path}` });
    }
    const file = files[request.path];
    if (!file) return page.post({ type: 'chunk', ...base, error: { code: 'not_found', message: '没有这个文件' } });
    const data = Buffer.from(file.text);
    page.post({ type: 'chunk', ...base, data: data.toString('base64'), offset: 0, size: data.length, mtimeMs: file.mtimeMs ?? 100, kind: file.kind ?? 'text', eof: true });
  }
  Object.assign(host, {
    session(id, root = { state: 'ready', path: '/A' }) {
      host.generation++;
      host.root = root;
      page.post({ type: 'session', generation: host.generation, session: id });
      page.post({ type: 'root', generation: host.generation, ...root });
    },
    setRoot(state, path = host.root?.path) {
      host.root = { state, path };
      page.post({ type: 'root', generation: host.generation, state, path });
    },
    answerAddress(request, path) {
      page.post({ type: 'addressed', generation: request.generation, requestId: request.requestId, path });
    },
  });
  return { page, host, tick: ms => t.mock.timers.tick(ms) };
}

const row = (page, name) => page.tree.find(node => node.classList.contains('row') && node.textContent.includes(name))[0];
const dbl = async (page, name) => { row(page, name).dispatch('click'); row(page, name).dispatch('dblclick'); await flush(); };
const text = page => (page.preview.find(node => node.classList.contains('text'))[0] ?? page.preview.find(node => node.classList.contains('md'))[0])?.textContent;
const menuButtons = page => page.menu.find(node => node.tagName === 'BUTTON');
const rightClick = (page, name) => row(page, name).dispatch('contextmenu', { clientX: 5, clientY: 6 });
const choose = async (page, label) => { menuButtons(page).find(node => node.textContent === label).dispatch('click'); await flush(); };
const escape = page => page.menu.dispatch('keydown', { key: 'Escape' });
// 开着的行菜单里点进「打开方式」（假 DOM 里侧面板放不下，和 iPhone 一样切到下一层），返回里面的项，打勾的后面带 *；没有这一项返回 null。
const enterWays = page => {
  const item = menuButtons(page).find(node => node.textContent === '打开方式');
  if (!item) return null;
  item.dispatch('click');
  return menuButtons(page).filter(node => node.getAttribute('role') === 'menuitemradio')
    .map(node => node.textContent + (node.getAttribute('aria-checked') === 'true' ? '*' : ''));
};
const ways = (page, name) => { rightClick(page, name); const found = enterWays(page); escape(page); return found; };
const pickWay = async (page, name, way) => { rightClick(page, name); enterWays(page); await choose(page, way); };

const savedCoda = (...categories) => ({
  v: 1, seq: 1, hidden: false, sort: 'name', view: 'list',
  openWith: Object.fromEntries(categories.map(c => [c, 'coda'])),
  sessions: {},
});

const savedInline = (...categories) => ({ ...savedCoda(), openWith: Object.fromEntries(categories.map(c => [c, 'inline'])) });
// 根目录 /A 下的文件交给 coda.open 时应有的地址。
const inA = (...names) => names.map(name => `file:///A/${name}`);
const back = async page => { page.preview.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '返回')[0].dispatch('click'); await flush(); };
const BY_CODA = ['Coda*', '资源管理器'], BY_INLINE = ['Coda', '资源管理器*'];

test('初始默认逐类：登记表里的后缀、图片（SVG 也算）、PDF、Office、iWork、按文件名认得的文本进标签；rtf、二进制、认不出的在页内；白板进 Artifacts', async t => {
  installParser(t);
  // 分几个目录是因为目录树只画得下几行。名字 → 没选过时是否进标签
  for (const cases of [
    { 'm.md': true, 'app.js': true, 'note.txt': true, 'm.ts': true, 'p.plist': true },
    { 'h.html': true, 'x.xhtml': true, 's.mp3': true, 'f.mp4': true, 'g.glb': true, 't.3mf': true },
    { 'a.png': true, 'b.JPG': true, 'c.heic': true, 'v.svg': true, 'U.SVG': true, 'r.pdf': true },
    { 'w.docx': true, 'k.key': true, 'LICENSE': true, 'Makefile': true, '.env': true, '.env.local': true },
    { 'n.rtf': false, 'x.bin': false, 'z.zip': false, 'q.xyz': false, 'noext': false, 'v.mkv': false },
  ]) {
    const roots = { '/A': Object.fromEntries(Object.keys(cases).map(name => [name, { text: 'x' }])) };
    const { page, host, tick } = await open(t, { roots });
    host.session('s1');
    await flush();
    for (const [name, tab] of Object.entries(cases)) {
      await dbl(page, name);
      assert.equal(visible(page.preview), !tab, name);
      if (!tab) await back(page);
    }
    assert.deepEqual(host.opened, inA(...Object.keys(cases).filter(name => cases[name])));
    tick(300);
    assert.deepEqual(host.state.at(-1)?.openWith, {}, '默认值不写进保存状态，只有用户切过才记');
  }

  const { page, host } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{}' } } } });
  host.session('s1');
  await flush();
  await dbl(page, 'a.board.json');
  assert.deepEqual(host.opened, [{ plugin: 'coda-artifacts', view: 'board', args: { path: '/A/a.board.json' } }]);
});

test('没选过、默认进标签的打不开：静默退回页内', async t => {
  const { page, host, tick } = await open(t, { roots: { '/A': { 'm.md': { text: '# 退路' } } }, coda: { open: () => Promise.reject(new Error('旧版')) } });
  host.session('s1');
  await flush();
  await dbl(page, 'm.md');
  tick(300);
  await flush();
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), '退路');
  assert.equal(page.hint.textContent, '');
});

test('SVG 单独记：给 SVG 换方式不影响别的图片，单独选过的 SVG 也不随图片变', async t => {
  const roots = { '/A': { 'a.png': { text: 'png' }, 'v.svg': { text: '<svg/>' } } };
  const first = await open(t, { roots, state: savedInline('image') });
  first.host.session('s1');
  await flush();
  assert.deepEqual(ways(first.page, 'v.svg'), BY_INLINE);
  await pickWay(first.page, 'v.svg', 'Coda');
  first.tick(300);
  assert.deepEqual(first.host.opened, inA('v.svg'));
  assert.deepEqual(first.host.state.at(-1)?.openWith, { image: 'inline', svg: 'coda' });
  assert.deepEqual(ways(first.page, 'a.png'), BY_INLINE, '别的图片仍是记下的页内');

  const second = await open(t, { roots, state: savedCoda('svg') });
  second.host.session('s1');
  await flush();
  assert.deepEqual(ways(second.page, 'a.png'), BY_CODA, '别的图片照默认交给 Coda');
  await pickWay(second.page, 'a.png', '资源管理器');
  second.tick(300);
  assert.deepEqual(second.host.state.at(-1)?.openWith, { image: 'inline', svg: 'coda' });
  await dbl(second.page, 'v.svg');
  assert.deepEqual(second.host.opened, inA('v.svg'), 'SVG 仍照它自己记的走 Coda');
});

test('SVG 没单独选过时跟着给图片选过的走：旧状态只记了 image 的照旧，不搬数据', async t => {
  const roots = { '/A': { 'a.png': { text: 'png' }, 'v.svg': { text: '<svg/>' } } };
  const { page, host, tick } = await open(t, { roots, state: savedCoda('image') });
  host.session('s1');
  await flush();
  assert.deepEqual(ways(page, 'v.svg'), BY_CODA);
  await dbl(page, 'v.svg');
  assert.deepEqual(host.opened, inA('v.svg'));
  tick(300);
  assert.deepEqual(host.state.at(-1)?.openWith, { image: 'coda' }, '读状态时不把 image 复制成 svg');

  await pickWay(page, 'v.svg', '资源管理器');
  tick(300);
  assert.deepEqual(host.state.at(-1)?.openWith, { image: 'coda', svg: 'inline' });
  assert.deepEqual(ways(page, 'a.png'), BY_CODA);
  assert.deepEqual(ways(page, 'v.svg'), BY_INLINE);
});

test('记过的照用：记了页内的图片在页内，记了 Coda 的 SVG、音频、代码交给 Coda', async t => {
  const roots = { '/A': { 'a.png': { text: 'png' }, 'v.svg': { text: '<svg/>' }, 's.mp3': { text: 'x' }, 'app.js': { text: 'x' } } };
  const state = { ...savedCoda(), openWith: { image: 'inline', svg: 'coda', audio: 'coda', text: 'coda' } };
  const { page, host } = await open(t, { roots, state });
  host.session('s1');
  await flush();
  await dbl(page, 'a.png');
  assert.equal(visible(page.preview), true);
  await back(page);
  for (const name of ['v.svg', 's.mp3', 'app.js']) await dbl(page, name);
  assert.deepEqual(host.opened, inA('v.svg', 's.mp3', 'app.js'));
});

// 页内打开 m.md（Markdown 选的是「资源管理器」），依次点里面的链接，返回每个链接交给 coda.open 的东西和留在页内时预览的文件名。
async function followLinks(t, names, state) {
  const files = Object.fromEntries(names.map(name => [name, { text: 'x' }]));
  const links = names.map(name => `[${name}](${name})`).join('\n\n');
  const { page, host } = await open(t, { roots: { '/A': { ...files, 'm.md': { text: links } } }, state });
  host.session('s1');
  await flush();
  const followed = {};
  for (const [at, name] of names.entries()) {
    await dbl(page, 'm.md');
    const before = host.opened.length;
    page.preview.find(node => node.tagName === 'A')[at].dispatch('click');
    await flush();
    followed[name] = host.opened[before] ?? page.preview.find(node => node.classList.contains('pname'))[0].textContent;
    if (visible(page.preview)) await back(page);
  }
  return followed;
}

test('页内文档里的链接：没选过方式的代码、SVG、按文件名认得的文本留在页内', async t => {
  const names = ['example.js', 'v.svg', 'LICENSE'];
  assert.deepEqual(await followLinks(t, names, savedInline('markdown')), { 'example.js': 'example.js', 'v.svg': 'v.svg', LICENSE: 'LICENSE' });
});

test('页内文档里的链接：图片、PDF、Office、iWork 交给 Coda，白板进 Artifacts', async t => {
  const names = ['a.png', 'r.pdf', 'w.docx', 'k.key', 'a.board.json'];
  assert.deepEqual(await followLinks(t, names, savedInline('markdown')), {
    ...Object.fromEntries(names.slice(0, -1).map(name => [name, `file:///A/${name}`])),
    'a.board.json': { plugin: 'coda-artifacts', view: 'board', args: { path: '/A/a.board.json' } },
  });
});

test('页内文档里的链接：选过方式的照选过的，SVG 没单独选过跟着图片走', async t => {
  const state = { ...savedCoda(), openWith: { markdown: 'inline', text: 'coda', image: 'coda' } };
  assert.deepEqual(await followLinks(t, ['example.js', 'v.svg'], state), { 'example.js': 'file:///A/example.js', 'v.svg': 'file:///A/v.svg' });
});

test('文件地址逐段编码：空格、中文、#、?、%', () => {
  assert.equal(fileUrl('/Users/a b/中文 #1?100%.txt'), 'file:///Users/a%20b/%E4%B8%AD%E6%96%87%20%231%3F100%25.txt');
});

test('用户在行菜单选过「资源管理器」的文档类，仍按记下的走页内预览', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'report.pdf': { text: '%PDF', kind: 'binary' } } }, state: savedInline('document') });
  host.session('s1');
  await flush();
  await dbl(page, 'report.pdf');
  assert.deepEqual(host.opened, []);
  assert.equal(visible(page.preview), true);
});

test('rtf 跟 text 类的记忆走：document 类记了 Coda 不影响 rtf，text 类记了就影响', async t => {
  const roots = { '/A': { 'note.rtf': { text: '{\\rtf1 hi}' } } };
  const viaDocument = await open(t, { roots, state: savedCoda('document') });
  viaDocument.host.session('s1');
  await flush();
  await dbl(viaDocument.page, 'note.rtf');
  assert.deepEqual(viaDocument.host.opened, [], 'document 类记了 coda，rtf 仍走页内预览');
  assert.equal(visible(viaDocument.page.preview), true);
  assert.equal(text(viaDocument.page), '{\\rtf1 hi}', '按纯文本显示');

  const viaText = await open(t, { roots, state: savedCoda('text') });
  viaText.host.session('s1');
  await flush();
  await dbl(viaText.page, 'note.rtf');
  assert.deepEqual(viaText.host.opened, inA('note.rtf'), 'text 类记了 coda，rtf 走 Coda');
  assert.equal(visible(viaText.page.preview), false);
});

test('text 类记了 Coda：未知扩展名、mkv 不能交给 Coda，仍在页内打开、不发 coda.open；.ts 能交了；html 是自己的类别，换它不动 text 的记忆', async t => {
  installParser(t);
  const roots = { '/A': { 'a.xyz': { text: 'abc' }, 'v.mkv': { text: 'x', kind: 'binary' }, 'm.ts': { text: 'let a;' }, 'page.html': { text: '<p>网页</p>' } } };
  const { page, host, tick } = await open(t, { roots, state: savedCoda('text') });
  host.session('s1');
  await flush();

  for (const name of ['a.xyz', 'v.mkv']) {
    await dbl(page, name);
    assert.deepEqual(host.opened, [], name);
    assert.equal(visible(page.preview), true, name);
    await back(page);
    assert.equal(ways(page, name), null, `${name} 行菜单没有「打开方式」`);
  }

  await dbl(page, 'm.ts');
  assert.deepEqual(host.opened, inA('m.ts'));
  await pickWay(page, 'page.html', '资源管理器');
  tick(300);
  assert.deepEqual(host.opened, inA('m.ts'));
  assert.equal(text(page), '网页');
  assert.equal(host.state.at(-1)?.openWith?.html, 'inline', '按 html 类别记住');
  assert.equal(host.state.at(-1)?.openWith?.text, 'coda', 'text 类的记忆没动');
});

test('「打开方式」选 Coda 立即用 Coda 打开并按类别记住，反向选「资源管理器」可切回', async t => {
  const roots = {
    '/work/my repo': {
      'report #1.pdf': { text: '%PDF', kind: 'binary' },
      'spec 中文.docx': { text: 'PK', kind: 'binary' },
      'deck.key': { text: 'PK', kind: 'binary' },
      'README.md': { text: '# hi\n' },
    },
  };
  const { page, host, tick } = await open(t, { roots, state: savedInline('document', 'markdown') });
  host.session('s1', { state: 'ready', path: '/work/my repo' });
  await flush();

  // 用户记下的是页内预览：「资源管理器」打勾
  assert.deepEqual(ways(page, 'report #1.pdf'), BY_INLINE);
  await pickWay(page, 'report #1.pdf', 'Coda');
  tick(300);

  assert.deepEqual(host.opened, ['file:///work/my%20repo/report%20%231.pdf']);
  assert.equal(visible(page.preview), false, '不切到页内预览');
  assert.equal(host.state.at(-1)?.openWith?.document, 'coda', '按类别记住 document=coda');
  assert.equal(host.state.at(-1)?.sessions?.s1?.opened ?? null, null, '不记入 setState.opened');

  // 同类别（document）的 .docx 和 .key 双击自动跟随走 Coda
  await dbl(page, 'spec 中文.docx');
  await dbl(page, 'deck.key');
  assert.deepEqual(host.opened, [
    'file:///work/my%20repo/report%20%231.pdf',
    'file:///work/my%20repo/spec%20%E4%B8%AD%E6%96%87.docx',
    'file:///work/my%20repo/deck.key',
  ]);
  for (const url of host.opened) assert.equal(url.includes('?'), false, '地址不能带查询参数');

  // 不同类别（markdown）不受影响，仍默认走资源管理器页内预览
  await dbl(page, 'README.md');
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), 'hi');
  page.preview.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '返回')[0].dispatch('click');
  await flush();

  // 反向切换：此时 .docx 勾的是 Coda
  assert.deepEqual(ways(page, 'spec 中文.docx'), BY_CODA);
  await pickWay(page, 'spec 中文.docx', '资源管理器');
  tick(300);
  assert.equal(visible(page.preview), true);
  assert.equal(host.state.at(-1)?.openWith?.document, 'inline', '按类别切回 document=inline');
});

test('同类别连续打开回归：README、Dockerfile、Makefile、.gitignore 跟随 text 偏好，article.mdx 跟随 markdown 偏好且均有「打开方式」', async t => {
  const roots = {
    '/A': {
      'example.txt': { text: 'ex' },
      'README': { text: 'readme' },
      'Dockerfile': { text: 'FROM node' },
      'Makefile': { text: 'all:' },
      '.gitignore': { text: 'node_modules' },
      'README.md': { text: '# md' },
      'article.mdx': { text: '# mdx' },
    },
  };
  const { page, host } = await open(t, { roots });
  host.session('s1');
  await flush();

  // 对 example.txt 选 Coda → 同属 text 的无后缀/点文件均自动跟随且勾着 Coda
  await pickWay(page, 'example.txt', 'Coda');
  for (const name of ['README', 'Dockerfile', 'Makefile', '.gitignore']) {
    assert.deepEqual(ways(page, name), BY_CODA, name);
    await dbl(page, name);
  }
  assert.deepEqual(host.opened, inA('example.txt', 'README', 'Dockerfile', 'Makefile', '.gitignore'));

  // 对 README.md 选 Coda → 同属 markdown 的 article.mdx 自动跟随
  await pickWay(page, 'README.md', 'Coda');
  assert.deepEqual(ways(page, 'article.mdx'), BY_CODA, 'article.mdx 应归为 markdown');
  await dbl(page, 'article.mdx');
  assert.equal(host.opened.at(-1), 'file:///A/article.mdx');
});

test('跨会话与重建页面连贯回归：会话 A 经菜单设定偏好后，用实际 setState 保存值重建页面，会话 B 首次打开同类别文件沿用该偏好', async t => {
  const roots = {
    '/A': { 'report.pdf': { text: '%PDF', kind: 'binary' } },
    '/B': { 'slides.pptx': { text: 'PK', kind: 'binary' }, 'notes.md': { text: '# b' } },
  };
  const first = await open(t, { roots, state: savedInline('document', 'markdown') });
  first.host.session('sA', { state: 'ready', path: '/A' });
  await flush();
  await pickWay(first.page, 'report.pdf', 'Coda');
  first.tick(300);
  const persisted = first.host.state.at(-1);
  assert.ok(persisted, '会话 A 应写出持久化状态');

  // 用会话 A 实际 setState 的值重建页面，在会话 B 首次双击同类别（document）文件
  const second = await open(t, { roots, state: persisted });
  second.host.session('sB', { state: 'ready', path: '/B' });
  await flush();
  await dbl(second.page, 'slides.pptx');
  assert.deepEqual(second.host.opened, ['file:///B/slides.pptx'], '会话 B 应沿用会话 A 存下的 document=coda 偏好');
  assert.equal(visible(second.page.preview), false);

  // markdown 记的是页内预览，没被 document 的选择带着变
  await dbl(second.page, 'notes.md');
  assert.equal(visible(second.page.preview), true);
  assert.equal(text(second.page), 'b');
});

test('parseState 校验 openWith：只保留合法类别与 coda/inline，坏值被忽略', () => {
  const parsed = parseState({
    v: 1,
    openWith: {
      markdown: 'coda',
      document: 'inline',
      text: 'coda',
      unknown: 'coda',
      image: 'invalid',
    },
    sessions: {},
  });
  assert.deepEqual(parsed.openWith, { markdown: 'coda', document: 'inline', text: 'coda' });
});

test('coda.open 抛错（异步 reject 或同步 throw）与模块不给地址时静默回退到页内预览', async t => {
  // 异步 reject（如旧版 Coda、超过 20 MiB、不支持类型）
  {
    const roots = { '/A': { 'README.md': { text: '# fallback\n' } } };
    const { page, host } = await open(t, {
      roots,
      state: savedCoda('markdown'),
      coda: { open: () => Promise.reject(new Error('文件超过 20 MiB')) },
    });
    host.session('s1');
    await flush();
    await dbl(page, 'README.md');
    assert.equal(visible(page.preview), true);
    assert.equal(text(page), 'fallback');
    assert.equal(page.hint.textContent, '', '静默回退，不弹错误提示');
  }
  // 同步 throw
  {
    const roots = { '/A': { 'doc.pdf': { text: '%PDF' } } };
    const { page, host } = await open(t, {
      roots,
      state: savedCoda('document'),
      coda: { open: () => { throw new Error('打不开'); } },
    });
    host.session('s1');
    await flush();
    await dbl(page, 'doc.pdf');
    assert.equal(visible(page.preview), true);
    assert.equal(page.hint.textContent, '');
  }
  // 模块不给地址（如点的那一刻已经不是工作目录里的普通文件）
  {
    const roots = { '/A': { 'README.md': { text: '# no-address\n' } } };
    const calls = [];
    const { page, host } = await open(t, {
      roots,
      state: savedCoda('markdown'),
      failAddress: { code: 'outside_root', message: '链接指向工作目录之外' },
      coda: { open: target => { calls.push(target); return Promise.resolve(); } },
    });
    host.session('s1');
    await flush();
    await dbl(page, 'README.md');
    assert.deepEqual(calls, [], '没有地址就不调 coda.open');
    assert.equal(visible(page.preview), true);
    assert.equal(text(page), 'no-address');
    assert.equal(page.hint.textContent, '');
  }
});

test('防竞态：连续点两个文件时，前一个 coda.open 晚到失败不覆盖后一个', async t => {
  const first = deferred();
  const calls = [];
  const roots = {
    '/A': {
      'a.pdf': { text: 'pdf-a' },
      'b.txt': { text: 'txt-b' },
    },
  };
  const { page, host } = await open(t, {
    roots,
    state: { ...savedCoda(), openWith: { document: 'coda', text: 'inline' } },
    coda: {
      open: target => {
        calls.push(target);
        return first.promise;
      },
    },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.pdf');
  assert.deepEqual(calls, ['file:///A/a.pdf']);
  await dbl(page, 'b.txt');
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), 'txt-b');

  first.reject(new Error('unsupported'));
  await flush();
  assert.equal(text(page), 'txt-b', '前一个回退不能盖掉 b.txt');
});

test('防竞态：同一页面只允许一个 coda.open 在途，在途期间的新打开意图合并，首次请求晚成功时最终展示最后点击的文件', async t => {
  const first = deferred(), last = deferred();
  const calls = [], shown = [];
  const roots = {
    '/A': {
      'a.pdf': { text: 'pdf-a' },
      'b.pdf': { text: 'pdf-b' },
      'c.pdf': { text: 'pdf-c' },
    },
  };
  const { page, host } = await open(t, {
    roots,
    state: savedCoda('document'),
    coda: {
      open: target => {
        calls.push(target);
        const gate = calls.length === 1 ? first.promise : last.promise;
        return gate.then(() => { shown.push(target); });
      },
    },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.pdf');
  await dbl(page, 'b.pdf');
  await dbl(page, 'c.pdf');
  assert.deepEqual(calls, ['file:///A/a.pdf'], 'a.pdf 在途期间不并发调 b.pdf / c.pdf');

  first.resolve();
  await flush();
  assert.deepEqual(calls, [
    'file:///A/a.pdf',
    'file:///A/c.pdf',
  ]);
  last.resolve();
  await flush();
  assert.deepEqual(shown, [
    'file:///A/a.pdf',
    'file:///A/c.pdf',
  ], '最终展示最后打开的 c.pdf，不会被晚到的 a.pdf 覆盖');
  assert.equal(visible(page.preview), false);
});

test('防竞态：前一个 PDF 在途失败时，不回退页内预览并继续打开排队的下一个 PDF', async t => {
  const first = deferred(), second = deferred();
  const calls = [];
  const roots = {
    '/A': {
      'a.pdf': { text: 'pdf-a' },
      'b.pdf': { text: 'pdf-b' },
    },
  };
  const { page, host } = await open(t, {
    roots,
    state: savedCoda('document'),
    coda: {
      open: target => {
        calls.push(target);
        return calls.length === 1 ? first.promise : second.promise;
      },
    },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.pdf');
  await dbl(page, 'b.pdf');
  assert.deepEqual(calls, ['file:///A/a.pdf']);

  first.reject(new Error('too big'));
  await flush();
  assert.equal(visible(page.preview), false, 'a.pdf 已被 b.pdf 取代，失败不回退页内预览');
  assert.deepEqual(calls, [
    'file:///A/a.pdf',
    'file:///A/b.pdf',
  ]);
  second.resolve();
  await flush();
  assert.equal(visible(page.preview), false);
});

test('防竞态：等地址期间换会话，旧回答回来不再调 coda.open', async t => {
  const calls = [];
  const roots = {
    '/A': { 'a.md': { text: '# a' }, 'b.txt': { text: 'b' } },
    '/B': { 'b.txt': { text: 'other' } },
  };
  const { page, host } = await open(t, {
    roots,
    state: savedCoda('markdown'),
    holdAddress: true,
    coda: { open: target => { calls.push(target); return Promise.resolve(); } },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.md');
  assert.equal(host.heldAddresses.length, 1);
  host.session('s2', { state: 'ready', path: '/B' });
  await flush();

  host.answerAddress(host.heldAddresses[0], '/A/a.md');
  await flush();
  assert.deepEqual(calls, [], '换会话后旧回答回来不调 coda.open');
  assert.equal(visible(page.preview), false);
});

test('防竞态：coda.open 期间根目录变更，晚到失败不回退到页内预览', async t => {
  const first = deferred();
  const roots = {
    '/A': { 'a.pdf': { text: 'pdf-a' } },
    '/B': { 'a.pdf': { text: 'pdf-b' } },
  };
  const { page, host } = await open(t, {
    roots,
    state: savedCoda('document'),
    coda: { open: () => first.promise },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.pdf');
  host.setRoot('ready', '/B');
  await flush();
  first.reject(new Error('failed'));
  await flush();
  assert.equal(visible(page.preview), false, '根目录切换后旧失败不回退');
});

test('iPhone 长按「打开方式」选 Coda 立即打开并记住偏好，后续轻点同类别文件自动跟随', async t => {
  const roots = { '/A': { 'a.pdf': { text: '%PDF' }, 'b.docx': { text: 'PK' }, 'c.md': { text: '# md' } } };
  const { page, host, tick } = await open(t, { roots, platform: 'ios', state: savedInline('document', 'markdown') });
  host.session('s1');
  await flush();

  row(page, 'a.pdf').dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 5, clientY: 6 });
  tick(500);
  row(page, 'a.pdf').dispatch('pointerup', { pointerId: 1, isPrimary: true, clientX: 5, clientY: 6 });
  row(page, 'a.pdf').dispatch('click');
  assert.equal(menuButtons(page)[0].textContent, '打开方式', 'iPhone 在最前面');
  assert.deepEqual(enterWays(page), BY_INLINE);
  await choose(page, 'Coda');
  tick(300);

  // 同类别 b.docx 轻点自动走 Coda，不同类别 c.md 仍走页内预览
  row(page, 'b.docx').dispatch('click');
  await flush();
  assert.deepEqual(host.opened, [
    'file:///A/a.pdf',
    'file:///A/b.docx',
  ]);
  assert.equal(visible(page.preview), false);
  assert.equal(host.state.at(-1)?.openWith?.document, 'coda');
  assert.equal(host.state.at(-1)?.sessions?.s1?.opened ?? null, null);

  row(page, 'c.md').dispatch('click');
  await flush();
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), 'md');
});

test('iPhone：恢复偏好后轻点 PDF / Markdown 走 coda.open，不进页内预览、不记入 setState.opened', async t => {
  const roots = { '/A': { 'a.pdf': { text: '%PDF' }, 'b.md': { text: '# md' } } };
  const { page, host, tick } = await open(t, { roots, state: savedCoda('document', 'markdown'), platform: 'ios' });
  host.session('s1');
  await flush();

  row(page, 'a.pdf').dispatch('click');
  await flush();
  row(page, 'b.md').dispatch('click');
  await flush();
  tick(300);

  assert.deepEqual(host.opened, [
    'file:///A/a.pdf',
    'file:///A/b.md',
  ]);
  assert.equal(visible(page.preview), false);
  assert.equal(host.state.at(-1)?.sessions?.s1?.opened ?? null, null);
});

test('真实链路回归：旧条目在点击前被替换为指向目录外的符号链接时，拒绝 coda.open 且流式服务返回 403', async t => {
  const base = await tempDir(t), root = join(base, 'repo');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'ok.pdf'), '%PDF-ok');
  await writeFile(join(root, 'report.pdf'), '%PDF-inner');
  await writeFile(join(base, 'secret.pdf'), '%PDF-OUTSIDE-SECRET');
  await writeFile(join(root, 'pic.png'), 'PNG-inner');
  await writeFile(join(base, 'secret.png'), 'PNG-OUTSIDE-SECRET');

  const fake = fakeCoda({ A: checkoutOf(root) });
  activate(fake.coda);
  const view = fake.open('A');
  const loaded = deferred();
  view.listen(message => loaded.promise.then(() => queueMicrotask(() => page.post(message))));
  const opened = [];
  const page = await loadApp(t, {
    platform: 'mac',
    postMessage: message => view.send(message),
    on: () => {},
    copy: () => {},
    getState: () => savedCoda('document'),
    setState: () => {},
    open: target => { opened.push(target); return Promise.resolve(); },
    close: () => {},
  });
  loaded.resolve();
  await waitFor(() => rowNamed(page, 'report.pdf'), '目录树列出旧条目');

  rowNamed(page, 'ok.pdf').dispatch('click');
  rowNamed(page, 'ok.pdf').dispatch('dblclick');
  await waitFor(() => opened.length === 1, '目录内 PDF 按文件地址打开');
  assert.equal(opened[0], fileUrl(await realpath(join(root, 'ok.pdf'))));
  // 页内图片用的流式服务口令，下面核对换成外链之后服务也不给
  view.send({ type: 'media', generation: 1, requestId: 'pic', path: 'pic.png' });
  const { token } = await view.answer('pic');

  await unlink(join(root, 'report.pdf'));
  await symlink(join(base, 'secret.pdf'), join(root, 'report.pdf'));

  rowNamed(page, 'report.pdf').dispatch('click');
  rowNamed(page, 'report.pdf').dispatch('dblclick');
  await waitFor(() => visible(page.preview) && page.preview.textContent.includes('读不到这个文件'), '外链被拒绝，页面显示读不到');
  assert.equal(opened.length, 1, '绝不把外链交给 coda.open');
  assert.equal(page.preview.textContent.includes('OUTSIDE-SECRET'), false, '绝不泄露外部内容');

  const server = createServer(fake.services.get('media'));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  await unlink(join(root, 'pic.png'));
  await symlink(join(base, 'secret.png'), join(root, 'pic.png'));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/${token}/pic.png`);
  const body = await res.text();
  assert.equal(res.status, 403);
  assert.equal(body.includes('OUTSIDE-SECRET'), false);
});

test('独立 file 视图不调 coda.open，打开 Markdown/PDF 仍走页内预览', async t => {
  const calls = [];
  const page = await loadFileApp(t, {
    platform: 'mac',
    args: { session: 's1', path: 'README.md' },
    postMessage: message => {
      if (message.type === 'read') {
        const data = Buffer.from('# standalone\n');
        queueMicrotask(() => page.post({
          type: 'chunk', generation: message.generation, requestId: message.requestId,
          data: data.toString('base64'), offset: 0, size: data.length, mtimeMs: 100, kind: 'text', eof: true,
        }));
      }
    },
    on: () => {},
    copy: () => {},
    getState: () => savedCoda('markdown'),
    setState: () => {},
    open: target => { calls.push(target); return Promise.resolve(); },
  });
  page.post({ type: 'session', generation: 1, session: 's1' });
  page.post({ type: 'root', generation: 1, state: 'ready', path: '/A' });
  await flush();

  assert.deepEqual(calls, [], '独立 file 视图不能再调 coda.open');
  assert.equal(visible(page.preview), true);
  assert.equal(page.preview.find(node => node.classList.contains('md'))[0]?.textContent, 'standalone');
});

// ---- HTML ----

test('HTML 默认进标签（.html、.htm、.xhtml），「打开方式」勾着 Coda', async t => {
  const names = ['a.html', 'b.htm', 'c.xhtml', 'D.HTML'];
  const { page, host } = await open(t, { roots: { '/A': Object.fromEntries(names.map(name => [name, { text: '<p>x</p>' }])) } });
  host.session('s1');
  await flush();
  for (const name of names) {
    assert.deepEqual(ways(page, name), BY_CODA, name);
    await dbl(page, name);
    assert.equal(visible(page.preview), false, name);
  }
  assert.deepEqual(host.opened, inA(...names));
});

test('已存的 html 偏好照旧：inline 仍页内，coda 连 .xhtml 一起走 Coda（偏好按类别）', async t => {
  installParser(t);
  const roots = { '/A': { 'a.html': { text: '<p>甲</p>' }, 'c.xhtml': { text: '<p>丙</p>' } } };
  const inline = await open(t, { roots, state: savedInline('html') });
  inline.host.session('s1'); await flush();
  await dbl(inline.page, 'a.html');
  assert.deepEqual(inline.host.opened, []);
  assert.equal(text(inline.page), '甲');

  const coda = await open(t, { roots, state: savedCoda('html') });
  coda.host.session('s1'); await flush();
  await dbl(coda.page, 'c.xhtml'); coda.tick(300);
  assert.deepEqual(coda.host.opened, inA('c.xhtml'));
  assert.equal(visible(coda.page.preview), false);
});

test('记了 Coda 的 html 在 coda.open 失败时静默退回页内预览', async t => {
  installParser(t);
  const roots = { '/A': { 'a.html': { text: '<p>退路</p>' } } };
  const { page, host, tick } = await open(t, { roots, state: savedCoda('html'), coda: { open: () => Promise.reject(new Error('旧版')) } });
  host.session('s1'); await flush();
  await dbl(page, 'a.html'); tick(300); await flush();
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), '退路');
  assert.equal(page.hint.textContent, '');
});

// ---- 「打开方式」菜单 ----

const cellNamed = (page, name) => page.grid.find(node => node.classList.contains('gi') && node.textContent.includes(name))[0];
const BOARD_WAYS = ['Artifacts*', 'Coda', '资源管理器'];
const labels = page => menuButtons(page).map(node => node.textContent);

test('「打开方式」：PNG、PDF、SVG、HTML、Markdown、代码、.ts、白板各有哪几项、勾哪项；.zip、.mkv、文件夹没有', async t => {
  for (const cases of [
    { 'a.png': BY_CODA, 'r.pdf': BY_CODA, 'v.svg': BY_CODA, 'h.html': BY_CODA, 'm.md': BY_CODA, 'app.js': BY_CODA },
    { '草图.board.json': BOARD_WAYS, 'm.ts': BY_CODA, 'z.zip': null, 'v.mkv': null, 'dir/x.txt': null },
  ]) {
    const roots = { '/A': Object.fromEntries(Object.keys(cases).map(name => [name, { text: 'x' }])) };
    const { page, host } = await open(t, { roots });
    host.session('s1');
    await flush();
    for (const [name, expected] of Object.entries(cases)) assert.deepEqual(ways(page, name.split('/')[0]), expected, name);
  }
});

test('「打开方式」：宿主没有 coda.open 时没有这一项，点白板在页内当文本看', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'a.png': { text: 'png' }, 'a.board.json': { text: '{}' } } }, coda: { open: undefined } });
  host.session('s1');
  await flush();
  for (const name of ['a.png', 'a.board.json']) assert.equal(ways(page, name), null, name);
  await dbl(page, 'a.board.json');
  assert.equal(text(page), '{}');
});

test('「打开方式」在目录树、图标视图、搜索结果和 iPhone 上都有：Mac 在「打开」后面，iPhone 在最前面', async t => {
  const roots = { '/A': { 'a.png': { text: 'png' }, 'a.board.json': { text: '{}' } } };
  for (const platform of ['mac', 'ios']) {
    const at = platform === 'mac' ? 1 : 0;
    for (const view of ['list', 'icons']) {
      const { page, host } = await open(t, { roots, platform, state: { ...savedCoda(), view } });
      host.session('s1');
      await flush();
      (view === 'icons' ? cellNamed(page, 'a.png') : row(page, 'a.png')).dispatch('contextmenu', { clientX: 5, clientY: 6 });
      assert.equal(labels(page)[at], '打开方式', `${platform} ${view}`);
      assert.deepEqual(enterWays(page), BY_CODA, `${platform} ${view}`);
      escape(page);
    }
    const { page, host, tick } = await open(t, { roots, platform });
    host.session('s1');
    await flush();
    type(page, 'board');
    tick(300);
    await flush();
    const [found] = hitRows(page);
    found.dispatch('contextmenu', { clientX: 5, clientY: 6 });
    assert.equal(labels(page)[at], '打开方式', `${platform} 搜索结果`);
    assert.deepEqual(enterWays(page), BOARD_WAYS, `${platform} 搜索结果`);
    await choose(page, 'Coda');
    assert.deepEqual(host.opened, inA('a.board.json'));
    assert.deepEqual(selectedHits(page), ['a.board.json'], '选中那一行');
  }
});

test('Mac 放得下时「打开方式」的单选项在侧面板里弹出', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{}' } } } });
  host.session('s1');
  await flush();
  page.menu.getBoundingClientRect = () => ({ left: 200, top: 4, right: 300, bottom: 124, width: 100, height: 120 });
  rightClick(page, 'a.board.json');
  menuButtons(page).find(node => node.textContent === '打开方式').dispatch('click');
  assert.equal(visible(page.submenu), true);
  assert.deepEqual(page.submenu.find(node => node.tagName === 'BUTTON').map(node => [node.textContent, node.getAttribute('role'), node.getAttribute('aria-checked')]),
    [['Artifacts', 'menuitemradio', 'true'], ['Coda', 'menuitemradio', 'false'], ['资源管理器', 'menuitemradio', 'false']]);
});

// ---- 白板 ----

test('白板认法：名字以 .board.json 结尾且前面有字，区分大小写', async t => {
  for (const [path, board] of [['a.board.json', true], ['dir/中 文.board.json', true], ['.board.json', false], ['dir/.board.json', false], ['board.json', false], ['x.BOARD.json', false], ['a.board.jsonc', false]]) {
    assert.equal(isBoard(path), board, path);
  }
  const names = ['.board.json', 'board.json', 'x.BOARD.json'];
  const { page, host } = await open(t, { roots: { '/A': Object.fromEntries(names.map(name => [name, { text: '{}' }])) }, state: savedInline('text') });
  host.session('s1');
  await flush();
  for (const name of names) {
    assert.deepEqual(ways(page, name), BY_INLINE, name);
    await dbl(page, name);
    assert.equal(visible(page.preview), true, name);
    await back(page);
  }
  assert.deepEqual(host.opened, []);
});

test('点白板交给 Artifacts：绝对路径原样给（中文、空格不编码），成功后没有提示也不进页内预览', async t => {
  const { page, host, tick } = await open(t, { roots: { '/work/my repo': { '中文 白板 #1.board.json': { text: '{}' } } }, state: savedCoda('text') });
  host.session('s1', { state: 'ready', path: '/work/my repo' });
  await flush();
  assert.deepEqual(ways(page, '中文 白板 #1.board.json'), BOARD_WAYS, '「文本」类记了 Coda，白板仍勾 Artifacts');
  await dbl(page, '中文 白板 #1.board.json');
  assert.deepEqual(host.opened, [{ plugin: 'coda-artifacts', view: 'board', args: { path: '/work/my repo/中文 白板 #1.board.json' } }]);
  tick(400);
  assert.equal(visible(page.preview), false);
  assert.equal(visible(page.hint), false);
});

test('白板不看「文本」类记了什么：记了页内也进 Artifacts', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{}' } } }, state: savedInline('text') });
  host.session('s1');
  await flush();
  await dbl(page, 'a.board.json');
  assert.deepEqual(host.opened, [{ plugin: 'coda-artifacts', view: 'board', args: { path: '/A/a.board.json' } }]);
});

test('白板在菜单里选了别的只管这一次：保存的方式不变，再点还是 Artifacts', async t => {
  const board = { plugin: 'coda-artifacts', view: 'board', args: { path: '/A/a.board.json' } };
  const { page, host, tick } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{}' }, 'b.txt': { text: 'b' } } }, state: savedInline('image') });
  host.session('s1');
  await flush();
  tick(300);
  const before = host.state.at(-1);
  assert.ok(before, '已经存过一次');
  await pickWay(page, 'a.board.json', 'Coda');
  tick(300);
  assert.deepEqual(host.opened, inA('a.board.json'));
  assert.deepEqual(host.state.at(-1), before, '保存的状态一个字没变');
  await dbl(page, 'a.board.json');
  assert.deepEqual(host.opened.at(-1), board);

  await pickWay(page, 'a.board.json', '资源管理器');
  assert.equal(text(page), '{}');
  tick(300);
  assert.deepEqual(host.state.at(-1).openWith, { image: 'inline' });
  assert.deepEqual(ways(page, 'b.txt'), BY_CODA, '没有写进「文本」那一类');
  await back(page);
  await dbl(page, 'a.board.json');
  assert.deepEqual(host.opened.at(-1), board);
  await pickWay(page, 'a.board.json', 'Artifacts');
  assert.deepEqual(host.opened.at(-1), board);
});

test('内容是二进制的白板按「用 Coda 预览」：同样不写进「文本」那一类', async t => {
  const { page, host, tick } = await open(t, { roots: { '/A': { 'a.board.json': { text: 'x', kind: 'binary' } } } });
  host.session('s1');
  await flush();
  await pickWay(page, 'a.board.json', '资源管理器');
  page.preview.find(node => node.tagName === 'BUTTON' && node.textContent === '用 Coda 预览')[0].dispatch('click');
  await flush();
  tick(300);
  assert.deepEqual(host.opened, inA('a.board.json'));
  assert.deepEqual(host.state.at(-1).openWith, {});
});

test('Artifacts 打不开（异步拒绝和同步抛出）：退回页内当文本看，提示原因', async t => {
  for (const fail of [() => Promise.reject(new Error('没有这个插件')), () => { throw new Error('没有这个插件'); }]) {
    const { page, host } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{"a":1}' } } }, coda: { open: fail } });
    host.session('s1');
    await flush();
    await dbl(page, 'a.board.json');
    assert.equal(text(page), '{"a":1}');
    assert.equal(visible(page.hint), true);
    assert.equal(page.hint.textContent, '没能用 Artifacts 打开：没有这个插件');
  }
});

// ---- 打不开 ----

test('菜单里刚选的 Coda 打不开：退回页内并提示原因', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'm.md': { text: '# 正文' } } }, coda: { open: () => Promise.reject(new Error('太大')) } });
  host.session('s1');
  await flush();
  await pickWay(page, 'm.md', 'Coda');
  assert.equal(text(page), '正文');
  assert.equal(visible(page.hint), true);
  assert.equal(page.hint.textContent, 'Coda 打不开：太大');
});

test('默认方式在途时又在菜单里选了同一种：不重开，失败时按刚选的提示', async t => {
  const first = deferred(), calls = [];
  const { page, host } = await open(t, { roots: { '/A': { 'a.png': { text: 'png' } } }, coda: { open: target => { calls.push(target); return first.promise; } } });
  host.session('s1');
  await flush();
  await dbl(page, 'a.png');
  await pickWay(page, 'a.png', 'Coda');
  first.reject(new Error('太大'));
  await flush();
  assert.deepEqual(calls, inA('a.png'));
  assert.equal(page.hint.textContent, 'Coda 打不开：太大');
});

// ---- 打开得慢 ----

async function slow(t, { platform = 'mac' } = {}) {
  const gates = [];
  const roots = { '/A': { 'a.png': { text: 'a' }, 'b.pdf': { text: 'b' }, 'm.md': { text: '# m' } }, '/B': {} };
  const ctx = await open(t, { roots, platform, coda: { open: () => { const gate = deferred(); gates.push(gate); return gate.promise; } } });
  ctx.host.session('s1');
  await flush();
  return { ...ctx, gates };
}
const tap = async (page, name) => { row(page, name).dispatch('click'); await flush(); };
const shownHint = page => (visible(page.hint) ? page.hint.textContent : null);

test('满 400 毫秒还没打开才提示「正在打开 <文件名>…」（普通样式），成功、失败后收起', async t => {
  const { page, gates, tick } = await slow(t);
  await dbl(page, 'a.png');
  tick(399);
  assert.equal(shownHint(page), null);
  tick(1);
  assert.equal(shownHint(page), '正在打开 a.png…');
  assert.equal(page.hint.classList.contains('warn'), false);
  tick(60_000);
  assert.equal(shownHint(page), '正在打开 a.png…', '一直留到有结果');
  gates[0].resolve();
  await flush();
  assert.equal(shownHint(page), null);

  await dbl(page, 'b.pdf');
  tick(400);
  assert.equal(shownHint(page), '正在打开 b.pdf…');
  gates[1].reject(new Error('太大'));
  await flush();
  assert.equal(shownHint(page), null, '默认方式失败静默：只收掉自己这条');

  await dbl(page, 'a.png');
  gates[2].resolve();
  await flush();
  tick(400);
  assert.equal(shownHint(page), null, '快的不提示');
});

test('慢的提示：被新的盖掉、作废后收起；排队的时间算在内', async t => {
  const { page, host, gates, tick } = await slow(t);
  await dbl(page, 'a.png');
  tick(400);
  await dbl(page, 'b.pdf'); // 盖掉：b 排在 a 后面
  assert.equal(shownHint(page), null);
  tick(399);
  assert.equal(shownHint(page), null);
  tick(1);
  assert.equal(shownHint(page), '正在打开 b.pdf…', '从点的那一下算起，还在排队也提示');
  assert.equal(gates.length, 1, 'b 还没轮到');
  await dbl(page, 'm.md'); // 页内打开：作废
  assert.equal(shownHint(page), null);

  await dbl(page, 'a.png');
  tick(400);
  host.setRoot('ready', '/B'); // 换根目录：作废
  await flush();
  assert.equal(shownHint(page), null);
});

test('慢的提示只收自己这一条：中途换成别的提示时不动它', async t => {
  const { page, host, gates, tick } = await slow(t);
  await dbl(page, 'a.png');
  tick(400);
  rightClick(page, 'm.md');
  await choose(page, '添加到聊天');
  const request = host.sent.find(message => message.type === 'add_text');
  page.post({ type: 'added', generation: request.generation, requestId: request.requestId });
  await flush();
  assert.equal(shownHint(page), '已添加到输入框');
  gates[0].resolve();
  await flush();
  assert.equal(shownHint(page), '已添加到输入框');
});

// ---- 在途时再点同一个 ----

test('在途时再点同一个文件不重开（两端），慢的提示从第一下算起', async t => {
  for (const platform of ['mac', 'ios']) {
    const { page, gates, tick } = await slow(t, { platform });
    const click = platform === 'ios' ? tap : dbl;
    await click(page, 'a.png');
    tick(300);
    await click(page, 'a.png');
    tick(100);
    assert.equal(shownHint(page), '正在打开 a.png…', platform);
    gates[0].resolve();
    await flush();
    assert.equal(gates.length, 1, platform);
    await click(page, 'a.png');
    assert.equal(gates.length, 2, `${platform}：有结果之后再点照常打开`);
  }
});

test('在途的那次作废之后再点同一个文件，照常当新的', async t => {
  const { page, gates } = await slow(t);
  await dbl(page, 'a.png');
  await dbl(page, 'm.md'); // 页内打开：a.png 那次作废
  await back(page);
  await dbl(page, 'a.png');
  gates[0].resolve();
  await flush();
  assert.equal(gates.length, 2);
});

test('独立窗口：打开得慢同样提示；在途时再按不重开、提示留着；失败写「Coda 打不开」', async t => {
  const gates = [];
  const { page } = await openFilePage(t, { path: 'a.bin.pdf', files: { 'a.bin.pdf': { kind: 'binary', text: '%PDF' } }, coda: { open: () => { const gate = deferred(); gates.push(gate); return gate.promise; } } });
  const press = async () => { page.preview.find(node => node.tagName === 'BUTTON' && node.textContent === '用 Coda 预览')[0].dispatch('click'); await flush(); };
  await press();
  t.mock.timers.tick(399);
  assert.equal(shownHint(page), null);
  t.mock.timers.tick(1);
  assert.equal(shownHint(page), '正在打开 a.bin.pdf…');
  await press();
  assert.equal(shownHint(page), '正在打开 a.bin.pdf…');
  gates[0].reject(new Error('太大'));
  await flush();
  assert.equal(gates.length, 1);
  assert.equal(shownHint(page), 'Coda 打不开：太大');
  await press();
  assert.equal(shownHint(page), null, '重按时收掉上一次的失败提示');
  t.mock.timers.tick(400);
  gates[1].resolve();
  await flush();
  assert.equal(shownHint(page), null);
});
