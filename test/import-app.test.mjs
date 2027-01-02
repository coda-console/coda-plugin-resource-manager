// 导入接进页面（view/app.mjs，设计见 docs/design/phase-9.md 第 2、3、4.3 节）：菜单目标、选文件框、换会话和换根目录、展开和定位。
// 真实的 app.mjs、importer.mjs、importbar.mjs，配最小的假 DOM 和脚本化的假模块；fetch 由这里回答，时间由假时钟推进。
import assert from 'node:assert/strict';
import test from 'node:test';
import { visible } from './support/dom.mjs';
import { flush, waitFor } from './support/fake.mjs';
import { openMore, pick, shown } from './support/more.mjs';
import { box, found, hit, hitNamed, search } from './support/searchhost.mjs';
import { clickOn } from './support/finder.mjs';
import { openTree, rowNamed } from './support/treehost.mjs';

const LISTING = () => ({ '': ['dir/', 'other/', { name: 'way', kind: 'dir', link: true }, 'a.txt', { name: 'to', kind: 'link' }], dir: ['x.txt', 'inner/'], 'dir/inner': [], other: [], way: [] });

// 起一个会话。ctx.requests：页面发出的字节请求；ctx.answer(请求) 照模块的样子回答（done 时把文件加进假目录）。
async function start(t, { platform = 'mac', view = 'list', coda } = {}) {
  const ctx = await openTree(t, { platform, listing: LISTING(), state: { v: 1, view, sessions: {} }, coda });
  const { page, host } = ctx, requests = [], realFetch = globalThis.fetch;
  globalThis.fetch = (url, { body, signal }) => new Promise((resolve, reject) => {
    const address = new URL(url);
    signal.addEventListener('abort', () => reject(new Error('aborted')));
    requests.push({
      token: address.pathname.split('/').pop(), at: address.searchParams.has('at') ? Number(address.searchParams.get('at')) : null,
      done: address.searchParams.has('done'), body, reply: data => resolve({ status: 200, text: async () => JSON.stringify({ by: 'import', ...data }) }),
    });
  });
  t.after(() => { globalThis.fetch = realFetch; });
  Object.assign(page.grid.find(node => node.classList.contains('gbody'))[0], { clientHeight: 240, clientWidth: 300 });
  host.session('s1', '/A');
  await flush();

  let answered = 0;
  const imports = () => host.sent.filter(m => m.type === 'import');
  const nextRequest = async () => { await waitFor(() => requests.length > 0, '一个字节请求'); return requests.shift(); };
  // 下一个还没回答过的申请：给口令。
  const grant = async () => {
    await waitFor(() => imports().length > answered, '一条 import 消息');
    const message = imports()[answered++];
    host.answer(message, { token: `t${answered}` });
    return message;
  };
  // 一个一片的文件从头到尾：放好以后假目录里多出它。
  const deliver = async () => {
    const message = await grant();
    const chunk = await nextRequest();
    chunk.reply({ at: chunk.body.length });
    const done = await nextRequest();
    assert.ok(done.done);
    (host.listing[message.dir] ??= []).push(message.name);
    done.reply({ name: message.name, path: message.dir ? `${message.dir}/${message.name}` : message.name });
    await flush();
    return message;
  };
  // 在开着的选文件框里选好。
  const choose = async (...names) => {
    page.picker.files = names.map(name => new File(['hello'], name));
    page.picker.dispatch('change');
    await flush();
  };
  return Object.assign(ctx, { requests, imports, grant, deliver, choose, nextRequest });
}

const item = (page, label) => shown(page).find(node => node.textContent === label);
const bar = page => page.importbar;
const barButton = (page, label) => bar(page).find(node => node.tagName === 'BUTTON' && node.textContent === label && visible(node))[0];
const barText = page => bar(page).find(node => node.classList.contains('imtext'))[0].children.filter(node => !node.hidden).map(node => node.textContent).join('|');
const hintText = page => (page.hint.hidden ? null : page.hint.textContent);
const cellNamed = (page, name) => page.grid.find(node => node.classList.contains('cell') && node.textContent === name)[0];
const menuOn = (node, platform, tick) => {
  if (platform === 'mac') return node.dispatch('contextmenu', { clientX: 5, clientY: 6 });
  node.dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 5, clientY: 6 });
  tick(500);
};
// 点「⋯」里的「导入文件…」；回弹框的次数（菜单项的点击里同步弹出，点完马上就该数得到）。
const fromMore = page => { openMore(page); item(page, '导入文件…').dispatch('click'); return page.picker.clicks ?? 0; };
const intoFolder = (page, node, platform = 'mac', tick) => { menuOn(node, platform, tick); item(page, '导入到这里…').dispatch('click'); return page.picker.clicks ?? 0; };

for (const platform of ['mac', 'ios']) {
  test(`${platform}「⋯ › 导入文件…」：在点击里同步弹框；列表视图放最外层，图标视图放正开着的那一层，搜索时照后面的视图算`, async t => {
    const ctx = await start(t, { platform }), { page } = ctx;
    const dirOf = async name => {
      await ctx.choose(name);
      await waitFor(() => ctx.imports().at(-1)?.name === name, 'import');
      const { dir } = ctx.imports().at(-1);
      ctx.tick(400);
      barButton(page, '取消').dispatch('click'); // 口令还没给：直接取消，下一次另起一批
      return dir;
    };
    assert.equal(fromMore(page), 1);
    assert.equal(await dirOf('a'), '');

    openMore(page);
    pick(page, '图标');
    await flush();
    cellNamed(page, 'dir').dispatch('click');
    if (platform === 'mac') cellNamed(page, 'dir').dispatch('dblclick');
    await flush();
    assert.equal(fromMore(page), 2);
    assert.equal(await dirOf('b'), 'dir');

    await search(ctx, 'x', [hit('dir/x.txt')]);
    assert.equal(fromMore(page), 3);
    assert.equal(await dirOf('c'), 'dir', '搜索框后面是图标视图的 dir');
  });

  test(`${platform} 文件夹的「导入到这里…」：目录树、图标视图、搜索结果和指向文件夹的链接，目标是那个文件夹；「添加到聊天」前面`, async t => {
    const ctx = await start(t, { platform }), { page, tick } = ctx;
    const dirOf = async name => {
      await ctx.choose(name);
      await waitFor(() => ctx.imports().at(-1)?.name === name, 'import');
      const { dir } = ctx.imports().at(-1);
      tick(400);
      barButton(page, '取消').dispatch('click');
      return dir;
    };
    menuOn(rowNamed(page, 'dir'), platform, tick);
    const labels = shown(page).map(node => node.textContent);
    assert.equal(labels.indexOf('导入到这里…') + 1, labels.indexOf('添加到聊天'));
    item(page, '导入到这里…').dispatch('click');
    assert.equal(page.picker.clicks, 1);
    assert.equal(await dirOf('a'), 'dir');
    assert.equal(intoFolder(page, rowNamed(page, 'way'), platform, tick), 2);
    assert.equal(await dirOf('b'), 'way');
    for (const name of ['a.txt', 'to']) {
      menuOn(rowNamed(page, name), platform, tick);
      assert.equal(item(page, '导入到这里…'), undefined, name);
    }

    await search(ctx, 'inner', [hit('dir/inner', 'dir')]);
    assert.equal(intoFolder(page, hitNamed(page, 'dir/inner'), platform, tick), 3);
    assert.equal(await dirOf('c'), 'dir/inner');
    box(page).value = '';
    box(page).dispatch('input');

    openMore(page);
    pick(page, '图标');
    await flush();
    assert.equal(intoFolder(page, cellNamed(page, 'other'), platform, tick), 4);
    assert.equal(await dirOf('d'), 'other');
  });
}

test('每次打开前清空选文件框的值；一个都没选什么都不发生', async t => {
  const ctx = await start(t), { page } = ctx;
  const values = [];
  page.picker.click = () => values.push(page.picker.value);
  page.picker.value = 'C:\\fakepath\\a';
  openMore(page);
  item(page, '导入文件…').dispatch('click');
  assert.deepEqual(values, ['']);
  await ctx.choose();
  assert.equal(ctx.imports().length, 0);
  assert.equal(hintText(page), null);
  assert.equal(bar(page).hidden, true);
});

test('root 带 import: false：不弹框，提示这个版本不能导入；不带了又能用', async t => {
  const ctx = await start(t), { page, host } = ctx;
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/A', import: false });
  await flush();
  assert.equal(fromMore(page), 0);
  assert.equal(hintText(page), '这个版本的 Coda 不能导入');
  assert.equal(intoFolder(page, rowNamed(page, 'dir')), 0);
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/A' });
  await flush();
  assert.equal(fromMore(page), 1);
});

for (const [name, change] of [
  ['换了会话', ({ host }) => host.session('s2', '/A')],
  ['换了根目录', ({ host, page }) => page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/B' })],
]) test(`选文件框开着时${name}：选回来的不要`, async t => {
  const ctx = await start(t), { page } = ctx;
  fromMore(page);
  change(ctx);
  await flush();
  await ctx.choose('a');
  assert.equal(hintText(page), '会话已经换了，没有导入');
  assert.equal(ctx.imports().length, 0);
});

test('选文件框开着时根目录只是暂时用不了、又回来了：照样导入', async t => {
  const ctx = await start(t), { page, host } = ctx;
  fromMore(page);
  for (const state of ['preparing', 'ready']) page.post({ type: 'root', generation: host.generation, state, path: '/A' });
  await flush();
  await ctx.choose('a');
  assert.equal(ctx.imports().length, 1);
});

for (const [name, change] of [
  ['换会话', ({ host }) => host.session('s2', '/A')],
  ['换根目录', ({ host, page }) => page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/B' })],
]) test(`传到一半${name}：整队丢掉，进度收掉，提示导入停了；晚到的回答不再改画面`, async t => {
  const ctx = await start(t), { page, tick } = ctx;
  fromMore(page);
  await ctx.choose('a', 'b');
  await ctx.grant();
  const chunk = await ctx.nextRequest();
  tick(400);
  assert.equal(barText(page), '正在导入 a（1/2）|到工作目录最外层 · 0%');
  change(ctx);
  await flush();
  assert.equal(bar(page).hidden, true);
  assert.equal(hintText(page), '会话已经换了，导入停了');
  chunk.reply({ at: chunk.body.length });
  await flush();
  assert.equal(bar(page).hidden, true);
  assert.equal(ctx.imports().length, 1, '排队的那个不再开始');
});

test('传完以后换会话：留着的结果收掉，不提示「导入停了」', async t => {
  const ctx = await start(t), { page, host } = ctx;
  fromMore(page);
  page.picker.files = [new File(['x'], 'big')];
  Object.defineProperty(page.picker.files[0], 'size', { value: 256 * 1024 * 1024 + 1 });
  page.picker.dispatch('change');
  assert.equal(bar(page).hidden, false);
  assert.equal(barText(page), 'big 超过 256 MiB，没有导入');
  host.session('s2', '/A');
  await flush();
  assert.equal(bar(page).hidden, true);
  assert.equal(hintText(page), null);
});

test('根目录暂时用不了：队伍不丢', async t => {
  const ctx = await start(t), { page, host, tick } = ctx;
  fromMore(page);
  await ctx.choose('a');
  await ctx.grant();
  await ctx.nextRequest();
  tick(400);
  page.post({ type: 'root', generation: host.generation, state: 'preparing', path: '/A' });
  await flush();
  assert.equal(bar(page).hidden, false);
  assert.equal(hintText(page), null);
});

test('进度条上的按钮接到队列：停住时「重试」从断点接着，「取消」发 import_cancel 并照回答说', async t => {
  const ctx = await start(t), { page, host, tick } = ctx;
  fromMore(page);
  await ctx.choose('a');
  await ctx.grant();
  (await ctx.nextRequest()).reply({ error: { code: 'no_space' } });
  await flush();
  assert.equal(barText(page), 'a 传到 0%，磁盘满了');
  barButton(page, '重试').dispatch('click');
  assert.equal((await ctx.nextRequest()).token, 't1');
  tick(400);
  barButton(page, '取消').dispatch('click');
  assert.equal(barText(page), '正在取消…');
  await waitFor(() => host.sent.some(m => m.type === 'import_cancel'), '取消');
  const cancel = host.sent.find(m => m.type === 'import_cancel');
  assert.equal(cancel.token, 't1');
  host.answer(cancel, { placed: null });
  await flush();
  assert.equal(bar(page).hidden, true);
  assert.equal(hintText(page), '已取消');
});

test('申请口令时工作目录用不了：停住、可以重试；随后换了根目录，整队丢掉', async t => {
  const ctx = await start(t), { page, host } = ctx;
  fromMore(page);
  await ctx.choose('a', 'b');
  await waitFor(() => ctx.imports().length === 1, 'import');
  host.answer(ctx.imports()[0], { error: { code: 'no_root', message: '没有可浏览的工作目录' } });
  await flush();
  assert.equal(barText(page), 'a 传到 0%，工作目录现在用不了');
  assert.ok(barButton(page, '重试'));
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/B' });
  await flush();
  assert.equal(bar(page).hidden, true);
  assert.equal(hintText(page), '会话已经换了，导入停了');
});

const expandedRow = (page, name) => rowNamed(page, name).classList.contains('open');

test('放好一个就刷新目标那一层；收起的目标一批只展开一次，自己收起以后不再展开', async t => {
  const ctx = await start(t), { page, host } = ctx;
  intoFolder(page, rowNamed(page, 'dir'));
  await ctx.choose('one', 'two');
  await ctx.deliver();
  assert.equal(expandedRow(page, 'dir'), true);
  assert.ok(rowNamed(page, 'one'), '列表里出现');
  clickOn(rowNamed(page, 'dir').find(node => node.classList.contains('chev'))[0]);
  await flush();
  assert.equal(expandedRow(page, 'dir'), false);
  const lists = host.lists().filter(m => m.path === 'dir').length;
  await ctx.deliver();
  assert.equal(expandedRow(page, 'dir'), false);
  assert.equal(host.lists().filter(m => m.path === 'dir').length, lists, '没显示也没读过的那一层不取');
});

test('上层没展开的目标不在这里展开；传完没动过界面就定位过去', async t => {
  const ctx = await start(t), { page } = ctx;
  await search(ctx, 'inner', [hit('dir/inner', 'dir')]);
  intoFolder(page, hitNamed(page, 'dir/inner'));
  box(page).value = '';
  box(page).dispatch('input');
  await ctx.choose('new.txt');
  await ctx.deliver();
  await waitFor(() => rowNamed(page, 'new.txt')?.classList.contains('sel'), '定位');
  assert.equal(expandedRow(page, 'dir'), true);
  assert.equal(hintText(page), '已导入 new.txt');
});

test('整批传完、没动过界面：定位到第一个导入的', async t => {
  const ctx = await start(t), { page } = ctx;
  fromMore(page);
  await ctx.choose('one', 'two');
  await ctx.deliver();
  assert.equal(rowNamed(page, 'one').classList.contains('sel'), false, '还没传完不定位');
  await ctx.deliver();
  await waitFor(() => rowNamed(page, 'one').classList.contains('sel'), '定位');
  assert.equal(rowNamed(page, 'two').classList.contains('sel'), false);
});

for (const [name, disturb] of [
  ['点过列表', ({ page }) => rowNamed(page, 'a.txt').dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 5, clientY: 5 })],
  ['滚过列表', ({ page }) => page.tree.dispatch('wheel')],
  ['正在搜索', async ctx => { await search(ctx, 'x', [hit('dir/x.txt')]); }],
  ['开着预览', async ({ page }) => { rowNamed(page, 'a.txt').dispatch('dblclick'); await flush(); }],
]) test(`传的途中${name}：只刷新，不定位`, async t => {
  const ctx = await start(t), { page } = ctx;
  fromMore(page);
  await ctx.choose('one');
  await disturb(ctx);
  await ctx.deliver();
  await flush();
  assert.equal(rowNamed(page, 'one').classList.contains('sel'), false);
});

test('取消的不定位', async t => {
  const ctx = await start(t), { page, host, tick } = ctx;
  fromMore(page);
  await ctx.choose('one', 'two');
  await ctx.deliver();
  await ctx.grant();
  tick(400);
  barButton(page, '取消').dispatch('click');
  await waitFor(() => host.sent.some(m => m.type === 'import_cancel'), '取消');
  host.answer(host.sent.find(m => m.type === 'import_cancel'), { placed: null });
  await flush();
  assert.equal(hintText(page), '已取消，前 1 个已经导入');
  assert.equal(rowNamed(page, 'one').classList.contains('sel'), false);
});
