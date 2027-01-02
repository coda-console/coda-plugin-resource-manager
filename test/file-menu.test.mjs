// 文件的行菜单交给 Coda（view/filemenu.mjs，设计见 docs/design/phase-7.md）：真实的 app.mjs，配假 DOM、脚本化的假模块和假的 coda.menu。
// 系统菜单本身弹不出来，只能看真机。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { addressOf } from '../view/filemenu.mjs';
import { visible } from './support/dom.mjs';
import { deferred, flush } from './support/fake.mjs';
import { startMac } from './support/finder.mjs';
import { hitNamed, search } from './support/searchhost.mjs';

const LINK = { name: 'ln.txt', kind: 'file', link: true, real: 'dir/x.txt' };
const LISTING = { '': ['dir/', 'a.txt', 'b.txt', LINK, { name: 'dead', kind: 'link' }, { name: 'dev', kind: 'other' }], dir: ['x.txt'] };
const HITS = [{ path: 'a.txt', kind: 'file' }, { path: 'ln.txt', kind: 'file', link: true, real: 'dir/x.txt' }, { path: 'dir', kind: 'dir' }, { path: 'dead', kind: 'link' }, { path: 'dev', kind: 'other' }];
const VIEWS = ['tree', 'grid', 'search'], PLATFORMS = ['mac', 'ios'];

const CHAT = { id: 'chat', label: '添加到聊天', icon: 'plus.bubble' }, COPY = { id: 'copy', label: '拷贝相对路径', icon: 'doc.on.doc' };
const REVEAL = { id: 'reveal', label: '在目录中显示', icon: 'folder' }, INFO = { id: 'info', label: '属性', icon: 'info.circle' };

// 假的 coda.menu：记下参数，结果由测试自己给。
function fakeCodaMenu() {
  const calls = [];
  return { calls, menu: options => { const answer = deferred(); calls.push({ options, ...answer }); return answer.promise; } };
}

async function start(t, { view = 'tree', platform = 'mac' } = {}) {
  const coda = fakeCodaMenu();
  const ctx = await startMac(t, {
    platform, listing: LISTING, coda: { menu: coda.menu },
    ...(view === 'grid' ? { state: { v: 1, view: 'icons', sessions: {} } } : {}),
  });
  if (view === 'search') await search(ctx, 'd', HITS);
  return { ...ctx, menus: coda.calls, view, platform };
}
const panel = (page, view) => ({ tree: page.tree, grid: page.grid, search: page.search })[view];
const nodes = (page, view) => panel(page, view).find(node => node.dataset.path !== undefined);
const nodeAt = (page, view, path) => (view === 'search' ? hitNamed(page, path) : nodes(page, view).find(node => node.dataset.path === path));
const marked = (page, view) => nodes(page, view).filter(node => node.classList.contains('menued')).map(node => node.dataset.path);
const own = page => (visible(page.menu) ? page.menu.find(node => node.tagName === 'BUTTON').map(node => node.textContent) : null);

// Mac 右键在 (5, 6)，iPhone 长按在 (50, 60)。
function ask(ctx, path) {
  const node = nodeAt(ctx.page, ctx.view, path);
  assert.ok(node, `找得到 ${path}`);
  return askOn(ctx, node);
}
// 在给定的节点上弹菜单；全程同步，排在微任务里的重画插不进来。
function askOn(ctx, node) {
  if (ctx.platform === 'mac') return node.dispatch('contextmenu', { clientX: 5, clientY: 6 });
  globalThis.document.emit({ type: 'keydown', key: 'Escape' }); // 自己的菜单开着时这一下按下只会关它
  node.dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 50, clientY: 60 });
  ctx.tick(500);
}
const choose = async (ctx, id, call = ctx.menus.at(-1)) => { call.resolve(id === null ? null : { id }); await flush(); };
const acted = async ({ host, page }) => ({ chat: (await host.requests('add_text')).map(m => m.text), copy: host.calls.copy, stat: (await host.requests('stat')).map(m => m.path), info: visible(page.info) });
const NOTHING = { chat: [], copy: [], stat: [], info: false };
// 同一个会话里根目录变了：同一代次的 root 消息。post 是同步的，返回时还没重画。
const rootTo = (ctx, state, path, extra = {}) => ctx.page.post({ type: 'root', generation: ctx.host.generation, state, path, ...extra });
const isEntry = node => node.classList.contains('entry') || node.classList.contains('cell');
// 三个画面里现在看得见的条目。
const shownEntries = page => VIEWS.flatMap(view => panel(page, view).find(node => isEntry(node) && visible(node)));

test('地址：根目录加真实路径（没有 real 就是看到的路径），逐段编码；根目录是 / 时不出两个斜杠', () => {
  assert.equal(addressOf('/A', { path: 'ln.txt', real: 'dir/x.txt' }), 'file:///A/dir/x.txt');
  assert.equal(addressOf('/A', { path: 'sub/a b#?%中.txt' }), 'file:///A/sub/a%20b%23%3F%25%E4%B8%AD.txt');
  assert.equal(addressOf('/', { path: 'etc/hosts' }), 'file:///etc/hosts');
});

for (const platform of PLATFORMS) for (const view of VIEWS) {
  test(`${platform} ${view}：文件用 Coda 的菜单，地址、位置、几项和顺序都对，自己的菜单不弹`, async t => {
    const ctx = await start(t, { platform, view });
    // iPhone 给那一行（那一格）的矩形（假 DOM 里每个节点都是 100×24），Mac 给点。
    const at = platform === 'mac' ? { x: 5, y: 6, width: 0, height: 0 } : { x: 0, y: 0, width: 100, height: 24 };
    const items = view === 'search' ? [CHAT, COPY, REVEAL, INFO] : [CHAT, COPY, INFO];
    for (const [path, file] of [['a.txt', 'file:///A/a.txt'], ['ln.txt', 'file:///A/dir/x.txt']]) {
      ask(ctx, path);
      assert.deepEqual(ctx.menus.at(-1).options, { file, at, items });
      assert.equal(own(ctx.page), null);
      assert.deepEqual(marked(ctx.page, view), [path]);
      assert.equal(nodeAt(ctx.page, view, path).classList.contains('pressed'), false, '按下反馈先去掉');
      await choose(ctx, null);
      assert.deepEqual(marked(ctx.page, view), [], '关了记号就没有');
    }
    assert.deepEqual(await acted(ctx), NOTHING, 'null 什么都不做');
  });

  test(`${platform} ${view}：文件夹、失效的链接、打不开的条目还是自己的菜单`, async t => {
    const ctx = await start(t, { platform, view });
    const tail = [...(view === 'search' ? ['在目录中显示'] : []), '属性'];
    const folder = platform === 'ios' ? [] : [view === 'tree' ? '展开' : '打开'];
    const dead = ['拷贝相对路径', '拷贝绝对路径', ...tail];
    for (const [path, labels] of [['dir', [...folder, '导入到这里…', '添加到聊天', ...dead]], ['dead', dead], ['dev', dead]]) {
      ask(ctx, path);
      assert.deepEqual(own(ctx.page), labels, path);
      assert.deepEqual(marked(ctx.page, view), [], '自己的菜单顶上写着路径，不加记号');
    }
    assert.equal(ctx.menus.length, 0);
  });

  test(`${platform} ${view}：没有 coda.menu 时和以前一样`, async t => {
    const ctx = await start(t, { platform, view });
    delete globalThis.window.coda.menu;
    const primary = platform === 'ios' ? [] : ['打开'];
    ask(ctx, 'a.txt');
    assert.deepEqual(own(ctx.page), [...primary, '添加到聊天', '拷贝相对路径', '拷贝绝对路径', ...(view === 'search' ? ['在目录中显示'] : []), '属性']);
    assert.deepEqual(marked(ctx.page, view), []);
  });

  test(`${platform} ${view}：我们的几项各做各的事、对那个文件；不认识的 id 什么都不做`, async t => {
    const ctx = await start(t, { platform, view });
    ask(ctx, 'ln.txt');
    await choose(ctx, 'open');
    assert.deepEqual(await acted(ctx), NOTHING);
    ask(ctx, 'ln.txt');
    await choose(ctx, 'chat');
    assert.deepEqual((await acted(ctx)).chat, ['ln.txt'], '给的是看到的路径');
    ask(ctx, 'ln.txt');
    await choose(ctx, 'copy');
    assert.deepEqual(ctx.host.calls.copy, ['ln.txt']);
    ask(ctx, 'ln.txt');
    await choose(ctx, 'info');
    assert.deepEqual(await acted(ctx), { chat: ['ln.txt'], copy: ['ln.txt'], stat: ['ln.txt'], info: true });
  });

  test(`${platform} ${view}：菜单开着时换了会话、换了根目录（换回来也算），记号马上去掉，选了也不做`, async t => {
    const ctx = await start(t, { platform, view });
    const root = (state, path) => ctx.page.post({ type: 'root', generation: ctx.host.generation, state, path });
    const changes = {
      '换会话': () => ctx.host.session('s2', '/A'),
      'A→B→A': () => { ctx.host.session('s2', '/B'); ctx.host.session('s1', '/A'); },
      '换根目录': () => root('ready', '/B'),
      '根目录没了又回来': () => { root('gone', '/A'); root('ready', '/A'); },
    };
    for (const [name, change] of Object.entries(changes)) {
      ctx.host.session('s1', '/A');
      await flush();
      if (view === 'search') await search(ctx, 'd', HITS);
      ask(ctx, 'a.txt');
      change();
      await flush();
      assert.deepEqual(nodes(ctx.page, view).filter(node => node.classList.contains('menued')), [], `${name}：不等结果就去掉`);
      await choose(ctx, 'chat');
      assert.deepEqual((await ctx.host.requests('add_text')), [], name);
    }
  });
}

test('在目录中显示：从搜索结果里选它，回到目录树并选中那个文件', async t => {
  const ctx = await start(t, { view: 'search' });
  ask(ctx, 'a.txt');
  await choose(ctx, 'reveal');
  assert.equal(ctx.page.search.classList.contains('off'), true);
  assert.equal(nodeAt(ctx.page, 'tree', 'a.txt').classList.contains('sel'), true);
});

test('搜索结果换过、一轮结束都不影响：照弹菜单时的那个路径做', async t => {
  const ctx = await start(t, { view: 'search' });
  ask(ctx, 'a.txt');
  ctx.host.changed();
  await search(ctx, 'z', [{ path: 'z.txt', kind: 'file' }]);
  await choose(ctx, 'chat');
  assert.deepEqual((await ctx.host.requests('add_text')).map(m => m.text), ['a.txt']);
});

for (const platform of PLATFORMS) {
  test(`${platform}：弹不出来（拒绝或同步抛错）在原来的位置弹自己的菜单，各项齐全，不提示原因`, async t => {
    const labels = [...(platform === 'mac' ? ['打开'] : []), '添加到聊天', '拷贝相对路径', '拷贝绝对路径', '属性'];
    const point = platform === 'mac' ? 'min(5px' : 'min(50px';
    const ctx = await start(t, { platform });
    ask(ctx, 'a.txt');
    ctx.menus[0].reject(new Error('unavailable'));
    await flush();
    assert.deepEqual(own(ctx.page), labels);
    assert.ok(ctx.page.menu.style.left.includes(point), ctx.page.menu.style.left);
    assert.deepEqual(marked(ctx.page, 'tree'), []);
    assert.equal(ctx.page.hint.textContent, '');

    globalThis.window.coda.menu = () => { throw new Error('unavailable'); };
    ask(ctx, 'b.txt');
    await flush();
    assert.deepEqual(own(ctx.page), labels);
    assert.equal(ctx.page.menu.find(node => node.classList.contains('menu-path'))[0].textContent, 'b.txt');
  });
}

test('弹不出来但页面已经看不见、会话或根目录换过、后来又弹过新的菜单：不弹', async t => {
  const ctx = await start(t);
  const refuse = async () => { ctx.menus.at(-1).reject(new Error('unavailable')); await flush(); };

  ask(ctx, 'a.txt');
  globalThis.document.hidden = true;
  await refuse();
  assert.equal(own(ctx.page), null, '页面看不见');
  globalThis.document.hidden = false;

  ask(ctx, 'a.txt');
  ctx.host.session('s2', '/A');
  await flush();
  await refuse();
  assert.equal(own(ctx.page), null, '换了会话');

  ask(ctx, 'a.txt');
  ask(ctx, 'b.txt');
  ctx.menus.at(-2).reject(new Error('unavailable'));
  await flush();
  assert.equal(own(ctx.page), null, '后来又弹了一个 Coda 的');
  assert.deepEqual(marked(ctx.page, 'tree'), ['b.txt']);

  ask(ctx, 'a.txt');
  ask(ctx, 'dir');
  await refuse();
  assert.equal(ctx.page.menu.find(node => node.classList.contains('menu-path'))[0].textContent, 'dir', '后来弹了自己的，不顶掉它');
});

test('连着弹两次：前一次晚到的 null 不去掉后一次的记号', async t => {
  const ctx = await start(t);
  ask(ctx, 'a.txt');
  ask(ctx, 'b.txt');
  await choose(ctx, null, ctx.menus[0]);
  assert.deepEqual(marked(ctx.page, 'tree'), ['b.txt']);
  await choose(ctx, null, ctx.menus[1]);
  assert.deepEqual(marked(ctx.page, 'tree'), []);
});

test('弹之前先关掉自己开着的菜单', async t => {
  const ctx = await start(t);
  ask(ctx, 'dir');
  assert.ok(own(ctx.page));
  ask(ctx, 'a.txt');
  assert.equal(own(ctx.page), null);
});

for (const view of VIEWS) {
  test(`${view}：重画、滚动换了节点，记号还在同一个文件上；只在弹菜单的画面里有；右键不改选中`, async t => {
    const ctx = await start(t, { view });
    ask(ctx, 'a.txt');
    const before = nodeAt(ctx.page, view, 'a.txt');
    assert.equal(before.classList.contains('sel'), false);
    const scroller = view === 'tree' ? ctx.page.tree : panel(ctx.page, view).find(node => node.classList.contains(view === 'grid' ? 'gbody' : 'shits'))[0];
    scroller.dispatch('scroll');
    const after = nodeAt(ctx.page, view, 'a.txt');
    assert.notEqual(after, before, '节点换过了');
    assert.deepEqual(marked(ctx.page, view), ['a.txt']);
    ctx.host.changed();
    await flush();
    assert.deepEqual(marked(ctx.page, view), ['a.txt']);
    for (const other of VIEWS.filter(name => name !== view)) assert.deepEqual(marked(ctx.page, other), [], other);
  });
}

test('已经选中的文件：节点上有记号，Mac 的描边规则排除 .sel', async t => {
  const ctx = await start(t);
  nodeAt(ctx.page, 'tree', 'a.txt').dispatch('pointerdown', { button: 0 });
  ask(ctx, 'a.txt');
  const node = nodeAt(ctx.page, 'tree', 'a.txt');
  assert.ok(node.classList.contains('sel') && node.classList.contains('menued'));
  const css = readFileSync(new URL('../view/style.css', import.meta.url), 'utf8');
  const outline = css.split('\n').filter(line => line.includes('.menued') && line.includes('var(--coda-accent'));
  assert.equal(outline.length, 1);
  assert.match(outline[0], /^\.coda-mac \.row\.menued:not\(\.sel\), \.coda-mac \.cell\.menued:not\(\.sel\) \{ box-shadow: inset /);
});

test('iPhone：长按弹出以后紧接着的那次点击不打开文件', async t => {
  const ctx = await start(t, { platform: 'ios' });
  ask(ctx, 'a.txt');
  nodeAt(ctx.page, 'tree', 'a.txt').dispatch('click');
  assert.deepEqual(await ctx.host.requests('address'), []);
});

for (const view of ['tree', 'grid']) {
  test(`iPhone ${view}：长按等待时列表刷新过，菜单给的仍是那一行现在的矩形`, async t => {
    const ctx = await start(t, { platform: 'ios', view });
    nodeAt(ctx.page, view, 'a.txt').dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 50, clientY: 60 });
    ctx.host.changed();
    await flush();
    ctx.tick(500);
    assert.deepEqual(ctx.menus.at(-1).options.at, { x: 0, y: 0, width: 100, height: 24 });
  });
}

// ---- 换根目录：旧根目录的条目马上点不到 ----

for (const platform of PLATFORMS) for (const view of VIEWS) {
  test(`${platform} ${view}：换了根目录、新列表还没回来，旧条目点不到；回来以后给的是新根目录的地址`, async t => {
    const ctx = await start(t, { platform, view });
    const found = ['a.txt', 'ln.txt'].map(path => nodeAt(ctx.page, view, path));
    ctx.host.held.add('');
    rootTo(ctx, 'ready', '/B');
    // 还没重画。结果列表要等重画才撤，原来的节点还在，在它上面试；目录树、图标视图回滚动位置时当场重画，旧条目已经不在画面里。
    if (view === 'search') for (const node of found) {
      assert.ok(panel(ctx.page, view).contains(node), '节点还在');
      askOn(ctx, node);
    }
    else assert.deepEqual(shownEntries(ctx.page), [], '旧条目当场就没了');
    assert.equal(ctx.menus.length, 0);
    assert.equal(own(ctx.page), null);
    await flush();
    assert.deepEqual(shownEntries(ctx.page), [], '旧条目不在画面里');

    ctx.host.held.clear();
    ctx.host.answer(ctx.host.heldLists.at(-1), { entries: [{ name: 'a.txt', kind: 'file' }, LINK], nextCursor: null });
    await flush();
    if (view === 'search') await search(ctx, 'd', HITS);
    for (const [path, file] of [['a.txt', 'file:///B/a.txt'], ['ln.txt', 'file:///B/dir/x.txt']]) {
      ask(ctx, path);
      assert.equal(ctx.menus.at(-1).options.file, file);
    }
    assert.equal(ctx.menus.length, 2);
  });

  test(`${platform} ${view}：根目录没了的消息刚到、还没重画，原来的节点点不到`, async t => {
    const ctx = await start(t, { platform, view });
    const found = ['a.txt', 'ln.txt'].map(path => nodeAt(ctx.page, view, path));
    rootTo(ctx, 'gone', '/A');
    for (const node of found) {
      assert.ok(panel(ctx.page, view).contains(node), '节点还在');
      askOn(ctx, node);
    }
    assert.equal(ctx.menus.length, 0);
    assert.equal(own(ctx.page), null);
  });

  test(`${platform} ${view}：同一个根目录重复就绪、只有项目名变了，条目还在，照常弹`, async t => {
    const ctx = await start(t, { platform, view });
    for (const [round, project] of [null, 'proj'].entries()) {
      const node = nodeAt(ctx.page, view, 'ln.txt');
      if (platform === 'ios') { node.dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 50, clientY: 60 }); ctx.tick(250); }
      rootTo(ctx, 'ready', '/A', { project });
      if (platform === 'mac') askOn(ctx, node); // 还没重画
      await flush();
      if (platform === 'ios') ctx.tick(250);
      assert.equal(ctx.menus.length, round + 1);
      assert.equal(ctx.menus.at(-1).options.file, 'file:///A/dir/x.txt');
      assert.ok(nodeAt(ctx.page, view, 'ln.txt'), '条目还在');
      await choose(ctx, null);
    }
  });

  test(`${platform} ${view}：换会话、换根目录、根目录没了又回来以后，看得见的行都点得动`, async t => {
    const ctx = await start(t, { platform, view });
    // 每一行右键（长按）都有反应：Coda 的菜单或自己的菜单。
    const allAnswer = (name, current) => {
      const found = nodes(ctx.page, current).filter(node => isEntry(node) && visible(node));
      assert.ok(found.length > 0, `${name}：${current} 有条目`);
      for (const node of found) {
        globalThis.document.emit({ type: 'keydown', key: 'Escape' });
        const before = ctx.menus.length;
        askOn({ ...ctx, view: current }, node);
        assert.ok(ctx.menus.length > before || own(ctx.page) !== null, `${name}：${current} ${node.dataset.path}`);
      }
    };
    const changes = {
      '换会话': () => ctx.host.session('s2', '/A'),
      '换根目录': () => rootTo(ctx, 'ready', '/B'),
      '根目录没了又回来': async () => { rootTo(ctx, 'gone', '/B'); await flush(); rootTo(ctx, 'ready', '/B'); },
    };
    const browse = view === 'grid' ? 'grid' : 'tree';
    for (const [name, change] of Object.entries(changes)) {
      await change();
      await flush();
      // 换会话、换根目录清掉搜索；根目录回来时重搜，回答之前没有结果行。
      if (view === 'search' && name === '根目录没了又回来') assert.deepEqual(shownEntries(ctx.page), []);
      else allAnswer(name, browse);
      if (view !== 'search') continue;
      await search(ctx, 'd', HITS);
      allAnswer(name, 'search');
    }
  });
}

for (const view of VIEWS) {
  test(`iPhone ${view}：按住还没到时间换了根目录、根目录没了，时间走完什么都不弹`, async t => {
    const ctx = await start(t, { platform: 'ios', view });
    for (const [state, root] of [['ready', '/B'], ['gone', '/A']]) for (const path of ['a.txt', 'ln.txt']) {
      ctx.host.session('s1', '/A');
      await flush();
      if (view === 'search') await search(ctx, 'd', HITS);
      nodeAt(ctx.page, view, path).dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 50, clientY: 60 });
      ctx.tick(250);
      rootTo(ctx, state, root);
      await flush();
      ctx.tick(500);
      assert.equal(ctx.menus.length, 0, `${state} ${path}`);
      assert.equal(own(ctx.page), null, `${state} ${path}`);
    }
  });
}

for (const view of ['tree', 'grid']) {
  test(`${view}：换了根目录、根目录没了，还没重画时滚动、改尺寸，不抛错，旧条目也不会画回来`, async t => {
    const ctx = await start(t, { view });
    const scroller = view === 'tree' ? ctx.page.tree : ctx.page.grid.find(node => node.classList.contains('gbody'))[0];
    for (const [state, path, width] of [['ready', '/B', 100], ['gone', '/B', 300]]) {
      rootTo(ctx, state, path);
      scroller.clientWidth = width; // 图标视图的列数跟着变
      scroller.scrollTop = 48;
      scroller.dispatch('scroll');
      ctx.page.resize();
      assert.deepEqual(nodes(ctx.page, view).filter(isEntry), [], state);
      await flush(); // 重画：/B 的条目回来，下一轮在它上面换
    }
  });
}
