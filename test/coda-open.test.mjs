// coda.open 按类别记忆打开方式、右键/长按切换、异常回退、单在途防竞态与越界外链拦截。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { parseState } from '../view/model.mjs';
import { fileUrl } from '../view/protocol.mjs';
import { loadApp, loadFileApp, visible } from './support/dom.mjs';
import { checkoutOf, deferred, fakeCoda, flush, tempDir, waitFor } from './support/fake.mjs';
import { installParser } from './support/htmlparser.mjs';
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
      const hits = Object.keys(files).filter(name => name.toLowerCase().includes(q)).map(path => ({ path, kind: 'file' }));
      return page.post({ type: 'searched', ...base, hits, truncated: false });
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

const savedCoda = (...categories) => ({
  v: 1, seq: 1, hidden: false, sort: 'name', view: 'list',
  openWith: Object.fromEntries(categories.map(c => [c, 'coda'])),
  sessions: {},
});

const savedInline = (...categories) => ({ ...savedCoda(), openWith: Object.fromEntries(categories.map(c => [c, 'inline'])) });
// 根目录 /A 下的文件交给 coda.open 时应有的地址。
const inA = (...names) => names.map(name => `file:///A/${name}`);
const back = async page => { page.preview.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '返回')[0].dispatch('click'); await flush(); };
// 行菜单里打开方式那一项的文字：反映当前会用哪种方式打开。
const openLabels = (page, name) => {
  rightClick(page, name);
  const found = menuButtons(page).map(button => button.textContent).filter(label => label.startsWith('在'));
  page.menu.dispatch('keydown', { key: 'Escape' });
  return found;
};
const TO_CODA = ['在 Coda 中打开'], TO_INLINE = ['在资源管理器中打开'];

test('初始默认逐类：图片（SVG 除外）和 PDF、Office、iWork 交给 Coda，SVG、HTML、Markdown、代码、音视频、3D 在页内', async t => {
  installParser(t);
  // 分几个目录是因为目录树只画得下几行。名字 → 没选过时是否交给 Coda
  for (const cases of [
    { 'a.png': true, 'b.JPG': true, 'c.heic': true, 'r.pdf': true, 'w.docx': true, 'k.key': true },
    { 'v.svg': false, 'U.SVG': false, 'h.html': false, 'i.htm': false, 'x.xhtml': false },
    { 'm.md': false, 'app.js': false, 'note.txt': false, 's.mp3': false, 'f.mp4': false, 'g.glb': false },
  ]) {
    const roots = { '/A': Object.fromEntries(Object.keys(cases).map(name => [name, { text: 'x' }])) };
    const { page, host } = await open(t, { roots });
    host.session('s1');
    await flush();
    for (const [name, coda] of Object.entries(cases)) assert.deepEqual(openLabels(page, name), coda ? TO_INLINE : TO_CODA, name);
  }

  const roots = { '/A': { 'a.png': { text: 'png' }, 'r.pdf': { text: '%PDF' }, 'v.svg': { text: '<svg/>' }, 'h.html': { text: '<p>x</p>' }, 'm.md': { text: '# m' }, 'app.js': { text: 'x' } } };
  const { page, host, tick } = await open(t, { roots });
  host.session('s1');
  await flush();
  for (const name of ['a.png', 'r.pdf']) await dbl(page, name);
  assert.deepEqual(host.opened, inA('a.png', 'r.pdf'));
  assert.equal(visible(page.preview), false);
  for (const name of ['v.svg', 'h.html', 'm.md', 'app.js']) {
    await dbl(page, name);
    assert.equal(visible(page.preview), true, name);
    await back(page);
  }
  assert.equal(host.opened.length, 2, '页内的类别不发 coda.open');
  tick(300);
  assert.deepEqual(host.state.at(-1)?.openWith, {}, '默认值不写进保存状态，只有用户切过才记');
});

test('SVG 单独记：给 SVG 换方式不影响别的图片，反过来也一样', async t => {
  const roots = { '/A': { 'a.png': { text: 'png' }, 'v.svg': { text: '<svg/>' } } };
  const first = await open(t, { roots, state: savedInline('image') });
  first.host.session('s1');
  await flush();
  assert.deepEqual(openLabels(first.page, 'v.svg'), TO_CODA);
  rightClick(first.page, 'v.svg');
  await choose(first.page, '在 Coda 中打开');
  first.tick(300);
  assert.deepEqual(first.host.opened, inA('v.svg'));
  assert.deepEqual(first.host.state.at(-1)?.openWith, { image: 'inline', svg: 'coda' });
  assert.deepEqual(openLabels(first.page, 'a.png'), TO_CODA, '别的图片仍是记下的页内');

  const second = await open(t, { roots, state: savedCoda('svg') });
  second.host.session('s1');
  await flush();
  assert.deepEqual(openLabels(second.page, 'a.png'), TO_INLINE, '别的图片照默认交给 Coda');
  rightClick(second.page, 'a.png');
  await choose(second.page, '在资源管理器中打开');
  second.tick(300);
  assert.deepEqual(second.host.state.at(-1)?.openWith, { image: 'inline', svg: 'coda' });
  await dbl(second.page, 'v.svg');
  assert.deepEqual(second.host.opened, inA('v.svg'), 'SVG 仍照它自己记的走 Coda');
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

test('文件地址逐段编码：空格、中文、#、?、%', () => {
  assert.equal(fileUrl('/Users/a b/中文 #1?100%.txt'), 'file:///Users/a%20b/%E4%B8%AD%E6%96%87%20%231%3F100%25.txt');
});

test('用户在行菜单选过「在资源管理器中打开」的文档类，仍按记下的走页内预览', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'report.pdf': { text: '%PDF', kind: 'binary' } } }, state: savedInline('document') });
  host.session('s1');
  await flush();
  await dbl(page, 'report.pdf');
  assert.deepEqual(host.opened, []);
  assert.equal(visible(page.preview), true);
});

test('rtf 跟 text 类的记忆走：document 类记了「在 Coda 中打开」不影响 rtf，text 类记了就影响', async t => {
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

test('text 类记了「在 Coda 中打开」：未知扩展名、mkv 和故意排除的 .ts 不能交给 Coda，仍在页内打开、不发 coda.open；html 是自己的类别，不受 text 的记忆影响，右键切换后才走 Coda', async t => {
  installParser(t);
  const roots = { '/A': { 'a.xyz': { text: 'abc' }, 'v.mkv': { text: 'x', kind: 'binary' }, 'm.ts': { text: 'let a;' }, 'page.html': { text: '<p>网页</p>' } } };
  const { page, host, tick } = await open(t, { roots, state: savedCoda('text') });
  host.session('s1');
  await flush();

  for (const name of ['a.xyz', 'v.mkv', 'm.ts']) {
    await dbl(page, name);
    assert.deepEqual(host.opened, [], name);
    assert.equal(visible(page.preview), true, name);
    await back(page);
    assert.deepEqual(openLabels(page, name), [], `${name} 行菜单没有切换项`);
  }

  await dbl(page, 'page.html');
  assert.deepEqual(host.opened, [], 'html 默认页内，和 text 类的记忆无关');
  assert.equal(text(page), '网页');
  await back(page);
  rightClick(page, 'page.html');
  await choose(page, '在 Coda 中打开');
  tick(300);
  assert.deepEqual(host.opened, inA('page.html'));
  assert.equal(host.state.at(-1)?.openWith?.html, 'coda', '按 html 类别记住');
  assert.equal(host.state.at(-1)?.openWith?.text, 'coda', 'text 类的记忆没动');
});

test('右键「在 Coda 中打开」立即用 Coda 打开并按类别记住默认习惯，反向选「在资源管理器中打开」可切回', async t => {
  const roots = {
    '/work/my repo': {
      'report #1.pdf': { text: '%PDF', kind: 'binary' },
      'spec 中文.docx': { text: 'PK', kind: 'binary' },
      'deck.key': { text: 'PK', kind: 'binary' },
      'README.md': { text: '# hi\n' },
    },
  };
  const { page, host, tick } = await open(t, { roots, state: savedInline('document') });
  host.session('s1', { state: 'ready', path: '/work/my repo' });
  await flush();

  // 用户记下的是页内预览：右键菜单显示「在 Coda 中打开」
  rightClick(page, 'report #1.pdf');
  assert.ok(menuButtons(page).some(b => b.textContent === '在 Coda 中打开'));
  await choose(page, '在 Coda 中打开');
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

  // 反向切换：此时右键 .docx 应显示「在资源管理器中打开」
  rightClick(page, 'spec 中文.docx');
  assert.ok(menuButtons(page).some(b => b.textContent === '在资源管理器中打开'));
  await choose(page, '在资源管理器中打开');
  tick(300);
  assert.equal(visible(page.preview), true);
  assert.equal(host.state.at(-1)?.openWith?.document, 'inline', '按类别切回 document=inline');
});

test('同类别连续打开回归：README、Dockerfile、Makefile、.gitignore 跟随 text 偏好，article.mdx 跟随 markdown 偏好且均有切换项', async t => {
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

  // 对 example.txt 选「在 Coda 中打开」→ 同属 text 的无后缀/点文件均自动跟随且菜单有「在资源管理器中打开」
  rightClick(page, 'example.txt');
  await choose(page, '在 Coda 中打开');
  for (const name of ['README', 'Dockerfile', 'Makefile', '.gitignore']) {
    rightClick(page, name);
    assert.ok(menuButtons(page).some(b => b.textContent === '在资源管理器中打开'), `${name} 应有切换项`);
    await dbl(page, name);
  }
  assert.deepEqual(host.opened, inA('example.txt', 'README', 'Dockerfile', 'Makefile', '.gitignore'));

  // 对 README.md 选「在 Coda 中打开」→ 同属 markdown 的 article.mdx 自动跟随且有切换项
  rightClick(page, 'README.md');
  await choose(page, '在 Coda 中打开');
  rightClick(page, 'article.mdx');
  assert.ok(menuButtons(page).some(b => b.textContent === '在资源管理器中打开'), 'article.mdx 应归为 markdown 且有切换项');
  await dbl(page, 'article.mdx');
  assert.equal(host.opened.at(-1), 'file:///A/article.mdx');
});

test('跨会话与重建页面连贯回归：会话 A 经菜单设定偏好后，用实际 setState 保存值重建页面，会话 B 首次打开同类别文件沿用该偏好', async t => {
  const roots = {
    '/A': { 'report.pdf': { text: '%PDF', kind: 'binary' } },
    '/B': { 'slides.pptx': { text: 'PK', kind: 'binary' }, 'notes.md': { text: '# b' } },
  };
  const first = await open(t, { roots, state: savedInline('document') });
  first.host.session('sA', { state: 'ready', path: '/A' });
  await flush();
  rightClick(first.page, 'report.pdf');
  await choose(first.page, '在 Coda 中打开');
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

  // 未设定偏好的 markdown 在会话 B 仍默认走资源管理器页内预览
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
    state: savedCoda('document'),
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

test('iPhone 长按「在 Coda 中打开」立即打开并记住偏好，后续轻点同类别文件自动跟随', async t => {
  const roots = { '/A': { 'a.pdf': { text: '%PDF' }, 'b.docx': { text: 'PK' }, 'c.md': { text: '# md' } } };
  const { page, host, tick } = await open(t, { roots, platform: 'ios', state: savedInline('document') });
  host.session('s1');
  await flush();

  row(page, 'a.pdf').dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 5, clientY: 6 });
  tick(500);
  row(page, 'a.pdf').dispatch('pointerup', { pointerId: 1, isPrimary: true, clientX: 5, clientY: 6 });
  row(page, 'a.pdf').dispatch('click');
  assert.ok(menuButtons(page).some(b => b.textContent === '在 Coda 中打开'));
  await choose(page, '在 Coda 中打开');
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

test('HTML 默认在页内（.html、.htm、.xhtml），行菜单是「在 Coda 中打开」', async t => {
  installParser(t);
  const roots = { '/A': { 'a.html': { text: '<p>甲</p>' }, 'b.htm': { text: '<p>乙</p>' }, 'c.xhtml': { text: '<p>丙</p>' }, 'D.HTML': { text: '<p>丁</p>' } } };
  const { page, host } = await open(t, { roots });
  host.session('s1');
  await flush();
  for (const [name, body] of [['a.html', '甲'], ['b.htm', '乙'], ['c.xhtml', '丙'], ['D.HTML', '丁']]) {
    assert.deepEqual(openLabels(page, name), TO_CODA, name);
    await dbl(page, name);
    assert.equal(text(page), body, name);
    await back(page);
  }
  assert.deepEqual(host.opened, []);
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
