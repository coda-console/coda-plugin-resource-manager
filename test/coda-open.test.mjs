// 点开文件交给谁（设计 docs/design/phase-6.md 第 2～4 节）：交给 coda.open 还是页内、「用 Coda 打开」、菜单、打开得慢和打不开的提示、单在途防竞态与越界外链拦截。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { parseState } from '../view/model.mjs';
import { fileUrl } from '../view/protocol.mjs';
import { loadApp, loadFileApp, visible } from './support/dom.mjs';
import { checkoutOf, deferred, fakeCoda, flush, refusingFiles, tempDir, waitFor } from './support/fake.mjs';
import { start as openFilePage } from './support/filepage.mjs';
import { installParser } from './support/htmlparser.mjs';
import { hitRows, selectedHits, type } from './support/searchhost.mjs';
import { rowNamed } from './support/treehost.mjs';

const LIMIT = 16 * 1024 * 1024; // 认不出的超过它就不自动交

const timersOn = new WeakSet();

// 文件的大小：写了 size 按它（null 是模块没给），没写就是正文的字节数。
const sizeOf = file => (file.size === null ? undefined : file.size ?? Buffer.byteLength(file.text));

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
        kinds.set(head, rest === undefined ? files[name].entry ?? 'file' : 'dir');
      }
      return page.post({ type: 'listed', ...base, entries: [...kinds].map(([name, kind]) => ({ name, kind })), nextCursor: null });
    }
    if (request.type === 'search') {
      const q = String(request.query ?? '').toLowerCase();
      const results = Object.keys(files).filter(name => name.toLowerCase().includes(q)).map(path => ({ path, kind: files[path].entry ?? 'file' }));
      return page.post({ type: 'searched', ...base, results, stop: 'done', scanned: results.length, unreadable: 0 });
    }
    if (request.type === 'media') {
      const file = files[request.path];
      return page.post({ type: 'media_granted', ...base, token: 'tok', size: sizeOf(file), mtimeMs: file.mtimeMs ?? 100 });
    }
    if (request.type === 'address') {
      if (host.holdAddress) return heldAddresses.push(request);
      if (host.failAddress) return page.post({ type: 'addressed', ...base, error: host.failAddress });
      if (!files[request.path]) return page.post({ type: 'addressed', ...base, error: { code: 'not_found', message: '没有这个文件' } });
      return page.post({ type: 'addressed', ...base, path: `${host.root.path}/${request.path}`, size: sizeOf(files[request.path]) });
    }
    const file = files[request.path];
    if (!file) return page.post({ type: 'chunk', ...base, error: { code: 'not_found', message: '没有这个文件' } });
    const data = Buffer.from(file.text);
    page.post({ type: 'chunk', ...base, data: data.toString('base64'), offset: 0, size: sizeOf(file) ?? data.length, mtimeMs: file.mtimeMs ?? 100, kind: file.kind ?? 'text', eof: true });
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
    answerAddress(request, path, size = 1) {
      page.post({ type: 'addressed', generation: request.generation, requestId: request.requestId, path, size });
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
const labels = page => menuButtons(page).map(node => node.textContent);
const cellNamed = (page, name) => page.grid.find(node => node.classList.contains('gi') && node.textContent.includes(name))[0];
// 根目录 /A 下的文件交给 coda.open 时应有的地址。
const inA = (...names) => names.map(name => `file:///A/${name}`);
const back = async page => { page.preview.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '返回')[0].dispatch('click'); await flush(); };
const BUTTON = '用 Coda 打开', SENTENCE = 'Coda 要读完整个文件才知道能不能打开。';
const buttonsIn = (page, part) => page.preview.find(node => node.classList.contains(part))[0].find(node => node.tagName === 'BUTTON' && node.textContent === BUTTON);
const press = async button => { button.dispatch('click'); await flush(); };
const previewName = page => page.preview.find(node => node.classList.contains('pname'))[0].textContent;
const filesOf = (names, file = { text: 'x' }) => Object.fromEntries(names.map(name => [name, { ...file }]));

// ---- 点开：交给 Coda 还是页内 ----

test('点开逐类（16 MiB 以内）：都交给文件自己的地址，白板、rtf、认不出的也一样，没有任何插件的视图；只有 mkv、avi 停在页内', async t => {
  installParser(t);
  // 分几个目录是因为目录树只画得下几行。
  for (const names of [
    ['m.md', 'x.mdx', 'app.js', 'note.txt', 'm.ts', 'p.plist'],
    ['s.mp3', 'f.mp4', 'g.glb', 't.3mf', 'h.html', 'y.xhtml'],
    ['a.png', 'b.JPG', 'c.heic', 'v.svg', 'r.pdf', 'w.docx'],
    ['k.key', 'LICENSE', 'Makefile', '.env', 'a.board.json', 'n.rtf'],
    ['main.tf', 'x.bin', 'z.zip', 'q.xyz', 'noext'],
  ]) {
    const { page, host } = await open(t, { roots: { '/A': filesOf(names) } });
    host.session('s1');
    await flush();
    for (const name of names) {
      await dbl(page, name);
      assert.equal(visible(page.preview), false, name);
    }
    assert.deepEqual(host.opened, inA(...names));
  }

  const { page, host } = await open(t, { roots: { '/A': { ...filesOf(['v.mkv', 'o.avi']), 'big.mkv': { text: 'x', size: LIMIT + 1 } } } });
  host.session('s1');
  await flush();
  for (const name of ['v.mkv', 'o.avi', 'big.mkv']) {
    await dbl(page, name);
    assert.equal(visible(page.preview), true, name);
    await back(page);
  }
  assert.deepEqual(host.opened, []);
});

test('认不出的按大小：正好 16 MiB 的交、多一个字节的停在页内、模块没给大小的交', async t => {
  for (const [size, handed] of [[LIMIT, true], [LIMIT + 1, false], [null, true]]) {
    for (const name of ['z.zip', 'main.tf', 'n.rtf', 'LICENSE', 'noext']) {
      const { page, host } = await open(t, { roots: { '/A': filesOf([name], { text: 'x', size }) } });
      host.session('s1');
      await flush();
      await dbl(page, name);
      assert.deepEqual(host.opened, handed ? inA(name) : [], `${name} ${size}`);
      assert.equal(visible(page.preview), !handed, `${name} ${size}`);
    }
  }
});

test('认得的不看大小：登记表里的后缀、图片、音视频、3D、网页、PDF、Office 超过 16 MiB 照交', async t => {
  for (const names of [['a.txt', 'b.log', 'm.md', 'h.html', 'a.png', 'v.svg'], ['r.pdf', 'w.docx', 'f.mp4', 'g.glb']]) {
    const { page, host } = await open(t, { roots: { '/A': filesOf(names, { text: 'x', size: 100 * LIMIT }) } });
    host.session('s1');
    await flush();
    for (const name of names) await dbl(page, name);
    assert.deepEqual(host.opened, inA(...names));
  }
});

test('iPhone：轻点走 coda.open，不进页内预览、不记入 setState.opened', async t => {
  const roots = { '/A': { 'a.pdf': { text: '%PDF' }, 'b.md': { text: '# md' } } };
  const { page, host, tick } = await open(t, { roots, platform: 'ios' });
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

test('文件地址逐段编码：空格、中文、#、?、%', () => {
  assert.equal(fileUrl('/Users/a b/中文 #1?100%.txt'), 'file:///Users/a%20b/%E4%B8%AD%E6%96%87%20%231%3F100%25.txt');
});

test('白板和别的文件一样交文件自己的地址：中文、空格、#、? 逐段编码，成功后没有提示也不进页内预览', async t => {
  const name = '中文 白板 #1?.board.json';
  const { page, host, tick } = await open(t, { roots: { '/work/my repo': { [name]: { text: '{}' } } } });
  host.session('s1', { state: 'ready', path: '/work/my repo' });
  await flush();
  await dbl(page, name);
  assert.deepEqual(host.opened, [fileUrl(`/work/my repo/${name}`)]);
  tick(400);
  assert.equal(visible(page.preview), false);
  assert.equal(visible(page.hint), false);
});

test('以前存的 openWith 不起作用，也不再存回去；别的字段照常恢复', async t => {
  const stored = { v: 1, seq: 1, hidden: true, sort: 'date', view: 'icons', openWith: { image: 'inline', text: 'inline', markdown: 'inline' }, sessions: {} };
  assert.equal('openWith' in parseState(stored), false);
  const names = ['a.png', 'm.md'];
  const { page, host, tick } = await open(t, { roots: { '/A': filesOf(names) }, state: stored });
  host.session('s1');
  await flush();
  for (const name of names) { cellNamed(page, name).dispatch('dblclick'); await flush(); }
  assert.deepEqual(host.opened, inA(...names));
  tick(300);
  const { openWith, hidden, sort, view } = host.state.at(-1);
  assert.deepEqual({ openWith, hidden, sort, view }, { openWith: undefined, hidden: true, sort: 'date', view: 'icons' });
});

test('自动交过去的打不开：静默退回页内', async t => {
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

test('coda.open 抛错（异步 reject 或同步 throw）与模块不给地址时静默回退到页内预览', async t => {
  // 异步 reject（如旧版 Coda、超过 20 MiB、不支持类型）
  {
    const roots = { '/A': { 'README.md': { text: '# fallback\n' } } };
    const { page, host } = await open(t, {
      roots,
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

test('HTML 在 coda.open 失败时静默退回页内预览', async t => {
  installParser(t);
  const roots = { '/A': { 'a.html': { text: '<p>退路</p>' } } };
  const { page, host, tick } = await open(t, { roots, coda: { open: () => Promise.reject(new Error('旧版')) } });
  host.session('s1'); await flush();
  await dbl(page, 'a.html'); tick(300); await flush();
  assert.equal(visible(page.preview), true);
  assert.equal(text(page), '退路');
  assert.equal(page.hint.textContent, '');
});

// ---- 页内文档里的链接 ----

test('页内文档里的链接和点文件同一条规则：逐类交文件地址；mkv 和认不出的大文件停在页内', async t => {
  const handed = ['example.js', 'v.svg', 'a.png', 'r.pdf', 'w.docx', 'k.key', 'h.html', 'a.board.json', 'n.rtf', 'LICENSE', 'x.bin'], kept = ['v.mkv', 'big.zip'];
  const files = filesOf([...handed, ...kept]);
  files['big.zip'].size = LIMIT + 1;
  const links = [...handed, ...kept].map(name => `[${name}](${name})`).join('\n\n');
  const opened = [];
  const { page, host } = await open(t, {
    roots: { '/A': { 'm.md': { text: links }, ...files } }, // m.md 放最前：目录树只画得下几行
    coda: { open: target => (target.endsWith('/m.md') ? Promise.reject(new Error('留在页内')) : (opened.push(target), Promise.resolve())) },
  });
  host.session('s1');
  await flush();
  for (const [at, name] of [...handed, ...kept].entries()) {
    await dbl(page, 'm.md');
    const before = opened.length;
    page.preview.find(node => node.tagName === 'A')[at].dispatch('click');
    await flush();
    if (kept.includes(name)) assert.equal(previewName(page), name);
    else assert.equal(opened[before], `file:///A/${name}`, name);
    await back(page);
  }
});

// ---- 「用 Coda 打开」 ----

// 页内看一个文件：认不出的大文件自己停在页内，别的靠 coda.open 拒绝第一次（和真实的打不开一样）。
async function inPage(t, name, file, { platform = 'mac', reply = () => Promise.resolve() } = {}) {
  const opened = [];
  let taking = false;
  const ctx = await open(t, { roots: { '/A': { [name]: file } }, platform, coda: { open: target => (taking ? (opened.push(target), reply()) : Promise.reject(new Error('打不开'))) } });
  ctx.host.session('s1');
  await flush();
  row(ctx.page, name).dispatch('click');
  if (platform === 'mac') row(ctx.page, name).dispatch('dblclick');
  await flush();
  assert.equal(visible(ctx.page.preview), true, name);
  taking = true;
  return { ...ctx, opened };
}

test('「不预览」的页面上所有类型都有按钮（.bin、.zip、认不出的、mkv 也有）；认不出的超过 16 MiB 多一句；点了交给 Coda', async t => {
  for (const [name, size, sentence, title] of [
    ['x.bin', 3, false, '二进制文件，不预览。'],
    ['z.zip', LIMIT, false, '二进制文件，不预览。'],
    ['q.xyz', LIMIT + 1, true, '二进制文件，不预览。'],
    ['r.pdf', LIMIT + 1, false, '二进制文件，不预览。'],
    ['v.mkv', 3, false, '这种格式不能预览'],
    ['o.mkv', LIMIT + 1, true, '这种格式不能预览'],
  ]) {
    const { page, opened } = await inPage(t, name, { text: 'x', size, kind: 'binary' });
    assert.match(page.preview.textContent, new RegExp(title), name);
    assert.equal(page.preview.textContent.includes(SENTENCE), sentence, `${name} ${size}`);
    assert.deepEqual(buttonsIn(page, 'phead'), [], `${name}：头部没有`);
    const [button] = buttonsIn(page, 'pbody');
    await press(button);
    assert.deepEqual(opened, inA(name), name);
  }
});

test('因为太大停在页内的文字：头部有按钮（样式同「重试」），两端一样；别的情形头部没有', async t => {
  for (const platform of ['mac', 'ios']) {
    const big = await inPage(t, 'main.tf', { text: 'a = 1', size: LIMIT + 1 }, { platform });
    const [button] = buttonsIn(big.page, 'phead');
    assert.ok(button, platform);
    assert.equal(button.className, 'link');
    assert.deepEqual(buttonsIn(big.page, 'pbody'), []);
    await press(button);
    assert.deepEqual(big.opened, inA('main.tf'));
  }
  for (const [name, size] of [['main.tf', LIMIT], ['a.txt', LIMIT + 1], ['LICENSE', 3]]) {
    const { page } = await inPage(t, name, { text: 'x', size });
    assert.deepEqual(buttonsIn(page, 'phead'), [], `${name} ${size}`);
  }
});

test('点按钮打不开：退回页内说原因；从搜索结果打开的，不改目录树的选中', async t => {
  const big = await inPage(t, 'main.tf', { text: 'a = 1', size: LIMIT + 1 }, { reply: () => Promise.reject(new Error('太大')) });
  await press(buttonsIn(big.page, 'phead')[0]);
  assert.equal(visible(big.page.preview), true);
  assert.equal(text(big.page), 'a = 1');
  assert.equal(big.page.hint.textContent, 'Coda 打不开：太大');

  const { page, host, tick } = await open(t, { roots: { '/A': { 'big.zip': { text: 'x', size: LIMIT + 1, kind: 'binary' }, 'a.txt': { text: 'a' } } }, coda: { open: () => Promise.reject(new Error('太大')) } });
  host.session('s1');
  await flush();
  row(page, 'a.txt').dispatch('pointerdown', { button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse', clientX: 5, clientY: 6 });
  type(page, 'zip');
  tick(300);
  await flush();
  hitRows(page)[0].dispatch('dblclick');
  await flush();
  assert.equal(visible(page.preview), true);
  assert.deepEqual(selectedHits(page), ['big.zip']);
  await press(buttonsIn(page, 'pbody')[0]);
  tick(300);
  assert.equal(page.hint.textContent, 'Coda 打不开：太大');
  assert.equal(host.state.at(-1).sessions.s1.selected, 'a.txt');
});

test('宿主没有 coda.open：一律页内，没有按钮', async t => {
  const { page, host } = await open(t, { roots: { '/A': { 'a.board.json': { text: '{}' }, 'x.bin': { text: 'x', kind: 'binary', size: LIMIT + 1 }, 'main.tf': { text: 'a', size: LIMIT + 1 } } }, coda: { open: undefined } });
  host.session('s1');
  await flush();
  await dbl(page, 'a.board.json');
  assert.equal(text(page), '{}');
  for (const name of ['x.bin', 'main.tf']) {
    await back(page);
    await dbl(page, name);
    assert.equal(visible(page.preview), true, name);
    assert.deepEqual(page.preview.find(node => node.tagName === 'BUTTON' && node.textContent === BUTTON), [], name);
    assert.equal(page.preview.textContent.includes(SENTENCE), false, name);
  }
});

test('独立窗口里一样：太大的文字头部有按钮，二进制的提示里有按钮和那一句', async t => {
  for (const [name, file, part, sentence] of [
    ['main.tf', { text: 'a = 1', size: LIMIT + 1 }, 'phead', false],
    ['z.zip', { text: 'x', size: LIMIT + 1, kind: 'binary' }, 'pbody', true],
  ]) {
    const opened = [];
    const { page } = await openFilePage(t, { path: name, files: { [name]: file }, coda: { open: url => { opened.push(url); return Promise.resolve(); } } });
    assert.equal(page.preview.textContent.includes(SENTENCE), sentence, name);
    await press(buttonsIn(page, part)[0]);
    assert.deepEqual(opened, inA(name));
  }
});

// ---- 菜单 ----

test('行菜单两端逐项（目录树、图标视图、搜索结果）：没有「打开方式」，白板也一样；iPhone 的菜单不以分隔线开头', async t => {
  const rest = ['添加到聊天', '拷贝相对路径', '拷贝绝对路径', '属性'], dead = ['拷贝相对路径', '拷贝绝对路径', '属性'];
  const found = [...rest.slice(0, -1), '在目录中显示', '属性'], deadFound = [...dead.slice(0, -1), '在目录中显示', '属性'];
  const roots = { '/A': { 'dir/x.txt': { text: 'x' }, 'a.board.json': { text: '{}' }, 'out.txt': { text: '', entry: 'link' } } };
  const check = (page, node, expected, label) => {
    node.dispatch('contextmenu', { clientX: 5, clientY: 6 });
    assert.deepEqual(labels(page), expected, label);
    assert.equal(page.menu.children.find(child => child.tagName !== 'P').tagName, 'BUTTON', label);
  };
  for (const platform of ['mac', 'ios']) {
    const mac = platform === 'mac', opening = first => (mac ? [first] : []);
    for (const view of ['list', 'icons']) {
      const { page, host } = await open(t, { roots, platform, state: { v: 1, view, sessions: {} } });
      Object.assign(page.grid.find(node => node.classList.contains('gbody'))[0], { clientHeight: 240, clientWidth: 300 });
      host.session('s1');
      await flush();
      const at = name => (view === 'icons' ? cellNamed(page, name) : row(page, name));
      check(page, at('a.board.json'), [...opening('打开'), ...rest], `${platform} ${view} 文件`);
      check(page, at('dir'), [...opening(view === 'icons' ? '打开' : '展开'), '导入到这里…', ...rest], `${platform} ${view} 文件夹`);
      check(page, at('out.txt'), dead, `${platform} ${view} 失效的链接`);
    }
    const { page, host, tick } = await open(t, { roots, platform });
    host.session('s1');
    await flush();
    type(page, 'o');
    tick(300);
    await flush();
    const hitOf = path => hitRows(page).find(node => node.dataset.path === path);
    check(page, hitOf('a.board.json'), [...opening('打开'), ...found], `${platform} 搜索结果`);
    check(page, hitOf('out.txt'), deadFound, `${platform} 搜索结果里失效的链接`);
  }
});

// ---- 打不开 ----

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
    coda: {
      open: target => {
        calls.push(target);
        return target.endsWith('a.pdf') ? first.promise : Promise.reject(new Error('打不开'));
      },
    },
  });
  host.session('s1');
  await flush();

  await dbl(page, 'a.pdf');
  assert.deepEqual(calls, ['file:///A/a.pdf']);
  await dbl(page, 'b.txt'); // 排在 a.pdf 后面；轮到它时打不开，停在页内

  first.reject(new Error('unsupported'));
  await flush();
  assert.equal(text(page), 'txt-b', '前一个回退不能盖掉 b.txt');
  assert.equal(host.sent.some(message => message.type === 'read' && message.path === 'a.pdf'), false, '作废的那次失败不退回页内');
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

// ---- 等大小的时候 ----

test('等大小的途中换会话、点别的文件、关预览：旧请求什么都不做，不把页内预览弹出来', async t => {
  const big = { text: 'x', size: LIMIT + 1, kind: 'binary' };
  {
    const { page, host } = await open(t, { roots: { '/A': { 'big.zip': big }, '/B': {} }, holdAddress: true });
    host.session('s1');
    await flush();
    await dbl(page, 'big.zip');
    host.session('s2', { state: 'ready', path: '/B' });
    await flush();
    host.answerAddress(host.heldAddresses[0], '/A/big.zip', LIMIT + 1);
    await flush();
    assert.equal(visible(page.preview), false);
    assert.deepEqual(host.opened, []);
  }
  {
    const { page, host } = await open(t, { roots: { '/A': { 'big.zip': big, 'a.md': { text: 'a' } } }, holdAddress: true });
    host.session('s1');
    await flush();
    await dbl(page, 'big.zip');
    await dbl(page, 'a.md');
    host.answerAddress(host.heldAddresses[0], '/A/big.zip', LIMIT + 1);
    await flush();
    assert.equal(visible(page.preview), false);
    host.answerAddress(host.heldAddresses[1], '/A/a.md');
    await flush();
    assert.deepEqual(host.opened, inA('a.md'));
  }
  {
    const opened = [];
    const { page, host } = await open(t, {
      roots: { '/A': { 'm.md': { text: '[大](big.zip)' }, 'big.zip': big } },
      coda: { open: target => { opened.push(target); return Promise.reject(new Error('打不开')); } },
    });
    host.session('s1');
    await flush();
    await dbl(page, 'm.md');
    host.holdAddress = true;
    page.preview.find(node => node.tagName === 'A')[0].dispatch('click');
    await flush();
    await back(page);
    host.answerAddress(host.heldAddresses[0], '/A/big.zip', LIMIT + 1);
    await flush();
    assert.equal(visible(page.preview), false);
    assert.deepEqual(opened, inA('m.md'));
  }
});

test('慢的提示：等大小超过 400 毫秒、回来后决定停在页内，提示收掉，之后的点击照常', async t => {
  const { page, host, tick } = await open(t, { roots: { '/A': { 'big.zip': { text: 'x', size: LIMIT + 1, kind: 'binary' }, 'a.txt': { text: 'a' } } }, holdAddress: true });
  host.session('s1');
  await flush();
  await dbl(page, 'big.zip');
  tick(400);
  assert.equal(page.hint.textContent, '正在打开 big.zip…');
  host.answerAddress(host.heldAddresses[0], '/A/big.zip', LIMIT + 1);
  await flush();
  assert.equal(visible(page.preview), true);
  assert.equal(visible(page.hint), false);
  await back(page);
  await dbl(page, 'a.txt');
  host.answerAddress(host.heldAddresses[1], '/A/a.txt');
  await flush();
  assert.deepEqual(host.opened, inA('a.txt'));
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
    getState: () => undefined,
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
    getState: () => undefined,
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
  await dbl(page, 'm.md'); // 换点别的：作废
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
  await dbl(page, 'm.md'); // 换点别的：a.png 那次作废
  await back(page);
  await dbl(page, 'a.png');
  gates[0].resolve();
  await flush();
  assert.equal(gates.length, 2);
});

test('独立窗口：打开得慢同样提示；在途时再按不重开、提示留着；失败写「Coda 打不开」', async t => {
  const gates = [];
  const { page } = await openFilePage(t, { path: 'a.bin.pdf', files: { 'a.bin.pdf': { kind: 'binary', text: '%PDF' } }, coda: { open: () => { const gate = deferred(); gates.push(gate); return gate.promise; } } });
  const press = async () => { page.preview.find(node => node.tagName === 'BUTTON' && node.textContent === '用 Coda 打开')[0].dispatch('click'); await flush(); };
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
