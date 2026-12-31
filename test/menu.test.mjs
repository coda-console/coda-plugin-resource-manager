// 树页搜索框那一行的「⋯」菜单（两端同一个按钮），真实的 app.mjs，配假 DOM 和脚本化的假模块。
import assert from 'node:assert/strict';
import test from 'node:test';
import { visible } from './support/dom.mjs';
import { flush } from './support/fake.mjs';
import { moreButton, rowBack, whereOf } from './support/more.mjs';
import { openTree, rowNamed, rowsOf } from './support/treehost.mjs';

const listing = { '': ['a.txt', '.git/', 'b.txt'], '.git': ['HEAD'] };
async function start(t, options) {
  const ctx = await openTree(t, { listing, ...options });
  ctx.host.session('s1', '/work/demo');
  await flush();
  return ctx;
}
const items = page => page.menu.find(node => node.tagName === 'BUTTON');
const item = (page, label) => items(page).find(node => node.textContent === label);
const pointerClick = node => { node.dispatch('pointerdown', { pointerId: 1, isPrimary: true }); node.dispatch('pointerup'); node.dispatch('click'); };
// ⋯ 菜单根层的项：刷新、显示隐藏文件、「显示」›；视图和排序在「显示」里（test/sort-ui.test.mjs）。
const MORE_ITEMS = ['刷新', '显示隐藏文件', '显示'];
const MORE_ROLES = ['menuitem', 'menuitemcheckbox', 'menuitem'];
const names = page => rowsOf(page).filter(node => node.classList.contains('entry')).map(node => node.find(part => part.classList.contains('name'))[0].textContent);

test('iPhone 那一行：返回（仅横屏）、搜索框、⋯；⋯ 是图标按钮，有可访问名称和菜单属性；看目录时顶上没有单独那一条', async t => {
  const { page } = await start(t);
  const more = moreButton(page);
  assert.ok(rowBack(page).classList.contains('land-only'), '返回由 CSS 的横屏媒体查询决定显示');
  assert.equal(more.textContent, '');
  assert.equal(more.tagName, 'BUTTON', '键盘能到');
  assert.equal(more.getAttribute('aria-haspopup'), 'menu');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(page.searchbar.children.map(node => node.getAttribute('aria-label') ?? node.className), ['返回', 'sfield', '更多'], '返回、搜索框、⋯；没有「刷新」「显示隐藏文件」「排序」的按钮，它们在菜单里');
  assert.equal(visible(page.bar), false);
});

test('根目录名随会话变，菜单最上面跟着变；那一行的两个按钮一直是同一个节点', async t => {
  const { page, host } = await start(t);
  const [back, more] = [rowBack(page), moreButton(page)];
  host.changed();
  await flush();
  host.session('s2', '/other/place');
  await flush();
  assert.equal(whereOf(page), 'place');
  host.session('s3', '/');
  await flush();
  assert.equal(whereOf(page), '/');
  assert.equal(rowBack(page), back);
  assert.equal(moreButton(page), more);
});

test('根目录不可用时说明区盖住了那一行：说明下面的「刷新」照样发出协议刷新', async t => {
  const { page, host } = await start(t);
  host.generation++;
  page.post({ type: 'session', generation: host.generation, session: 's2' });
  page.post({ type: 'root', generation: host.generation, state: 'gone', path: '/x' });
  await flush();
  const before = host.lists().length;
  page.notice.find(node => node.tagName === 'BUTTON' && node.textContent === '刷新')[0].dispatch('click');
  await flush();
  assert.equal(host.sent.filter(m => m.type === 'refresh').length, 1, '说明区下刷新照样发出');
  assert.equal(host.lists().length, before);
});

test('⋯ 菜单：刷新、显示隐藏文件，后者是带对勾的开关，再加「显示」；选完关闭；刷新发出协议刷新并重新读目录', async t => {
  const { page, host } = await start(t);
  const more = moreButton(page);
  more.dispatch('click');
  assert.ok(visible(page.menu));
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(items(page).map(node => node.textContent), MORE_ITEMS);
  assert.deepEqual(items(page).map(node => node.getAttribute('role')), MORE_ROLES);
  assert.equal(item(page, '显示隐藏文件').getAttribute('aria-checked'), 'false');
  assert.equal(item(page, '显示隐藏文件').find(node => node.tagName === 'SVG').length, 0, '没开时没有对勾');
  assert.deepEqual(names(page), ['a.txt', 'b.txt'], '.git 被藏起来');

  item(page, '显示隐藏文件').dispatch('click');
  assert.equal(visible(page.menu), false, '选完关闭');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  await flush();
  assert.deepEqual(names(page), ['a.txt', '.git', 'b.txt']);

  more.dispatch('click');
  assert.equal(item(page, '显示隐藏文件').getAttribute('aria-checked'), 'true');
  assert.equal(item(page, '显示隐藏文件').find(node => node.tagName === 'SVG').length, 1, '开着有对勾');

  const lists = host.lists().length;
  item(page, '刷新').dispatch('click');
  await flush();
  assert.equal(visible(page.menu), false);
  assert.equal(host.sent.filter(m => m.type === 'refresh').length, 1);
  assert.ok(host.lists().length > lists, '刷新重新读目录');

  more.dispatch('click');
  item(page, '显示隐藏文件').dispatch('click');
  await flush();
  assert.deepEqual(names(page), ['a.txt', 'b.txt'], '再点一次关掉');
});

test('再次激活 ⋯：键盘（只有 click，没有 pointerdown）只关闭，不会又打开；关了之后还能再打开', async t => {
  const { page } = await start(t);
  const more = moreButton(page);
  more.dispatch('click');
  assert.ok(visible(page.menu));
  more.dispatch('click'); // Enter、空格
  assert.equal(visible(page.menu), false);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  more.dispatch('click');
  assert.ok(visible(page.menu), '关闭后再激活是打开');
});

test('再次激活 ⋯：点按（pointerdown 加 click）只关闭，那次点击被吞，不会又打开', async t => {
  const { page } = await start(t);
  const more = moreButton(page);
  pointerClick(more);
  assert.ok(visible(page.menu));
  pointerClick(more);
  assert.equal(visible(page.menu), false);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  pointerClick(more);
  assert.ok(visible(page.menu));
});

test('菜单开着点菜单外：只关菜单，那次点击不交给树；Esc 也关', async t => {
  const { page, host } = await start(t);
  const more = moreButton(page);
  more.dispatch('click');
  pointerClick(rowNamed(page, 'a.txt'));
  assert.equal(visible(page.menu), false);
  assert.equal(host.calls.open.length, 0, '没有打开文件');
  more.dispatch('click');
  globalThis.document.emit({ type: 'keydown', key: 'Escape' });
  assert.equal(visible(page.menu), false);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
});

test('切会话时清掉 ⋯ 菜单；长按的路径菜单和 ⋯ 共用同一个菜单，互相替换', async t => {
  const { page, host, tick } = await start(t);
  const more = moreButton(page);
  more.dispatch('click');
  host.session('s2', '/B');
  await flush();
  assert.equal(visible(page.menu), false);

  const row = rowNamed(page, 'a.txt');
  row.dispatch('pointerdown', { pointerId: 1, isPrimary: true, clientX: 50, clientY: 60 });
  tick(500);
  assert.ok(visible(page.menu));
  assert.deepEqual(items(page).map(node => node.textContent), ['添加到聊天', '拷贝相对路径', '拷贝绝对路径', '属性']);
  assert.ok(items(page).every(node => node.getAttribute('role') === 'menuitem'));
  assert.equal(more.getAttribute('aria-expanded'), 'false', '点位置打开的菜单不属于 ⋯');
  pointerClick(more);
  assert.equal(visible(page.menu), false);
  more.dispatch('click');
  assert.deepEqual(items(page).map(node => node.textContent), MORE_ITEMS);
  assert.equal(page.menu.find(node => node.classList.contains('menu-path'))[0].textContent, 'B', '⋯ 菜单最上面是现在的根目录名');
});

test('⋯ 菜单贴在按钮下面、右对齐，并按安全区夹住', async t => {
  const { page } = await start(t);
  moreButton(page).dispatch('click');
  assert.match(page.menu.style.left, /^max\(var\(--safe-left\), min\(0px,/, '右边缘 100 减去菜单宽 100');
  assert.match(page.menu.style.top, /min\(28px,/, '按钮底边 24 加 4');
  assert.doesNotMatch(page.menu.style.left + page.menu.style.top, /NaN|undefined/);
});

// ---- 原生工具栏 ----

for (const platform of ['mac', 'ios']) {
  test(`${platform}：页面不声明原生工具栏按钮，也不监听工具栏事件；开着预览、属性页也一样`, async t => {
    let declared = 0;
    const events = [];
    const { page } = await start(t, { platform, coda: { toolbar: () => { declared++; }, on: name => events.push(name) } });
    rowNamed(page, 'a.txt').dispatch('click');
    rowNamed(page, 'a.txt').dispatch('dblclick');
    await flush();
    assert.equal(declared, 0);
    assert.equal(events.includes('toolbar'), false);
    assert.ok(events.length > 0, '别的事件照常监听');
  });
}

const tapRow = page => rowNamed(page, 'a.txt').dispatch('click');

test('Mac 那一行的「返回」在根目录藏着；看目录和预览时都没有页内工具条', async t => {
  const { page } = await start(t, { platform: 'mac' });
  assert.equal(rowBack(page).hidden, true);
  assert.equal(visible(page.bar), false);
  tapRow(page);
  await flush();
  assert.equal(visible(page.bar), false);
});

test('Mac 按下「⋯」：页面弹出菜单，项和 iPhone 相同，隐藏文件的对勾不在，贴按钮下面', async t => {
  const { page } = await start(t, { platform: 'mac' });
  moreButton(page).dispatch('click');
  assert.ok(visible(page.menu));
  assert.deepEqual(items(page).map(node => node.textContent), MORE_ITEMS);
  assert.equal(item(page, '显示隐藏文件').getAttribute('role'), 'menuitemcheckbox');
  assert.equal(item(page, '显示隐藏文件').getAttribute('aria-checked'), 'false');
  assert.match(page.menu.style.left, /^max\(var\(--safe-left\), min\(0px,/, '右边缘 100 减去菜单宽 100');
  assert.match(page.menu.style.top, /min\(28px,/, '按钮底边 24 加 4');
});

test('Mac 的「⋯」菜单：刷新重新列目录并关菜单；显示隐藏文件切换、关菜单，再打开对勾在', async t => {
  const { page, host } = await start(t, { platform: 'mac' });
  const press = async () => { moreButton(page).dispatch('click'); await flush(); };
  assert.deepEqual(names(page), ['a.txt', 'b.txt']);
  const lists = host.lists().length;
  await press();
  item(page, '刷新').dispatch('click');
  await flush();
  assert.ok(host.lists().length > lists, '刷新重新列了目录');
  assert.equal(visible(page.menu), false);
  await press();
  item(page, '显示隐藏文件').dispatch('click');
  await flush();
  assert.deepEqual(names(page), ['a.txt', '.git', 'b.txt']);
  assert.equal(visible(page.menu), false);
  await press();
  assert.equal(item(page, '显示隐藏文件').getAttribute('aria-checked'), 'true');
  assert.ok(item(page, '显示隐藏文件').find(node => node.tagName === 'SVG').length > 0, '对勾图标在');
  item(page, '显示隐藏文件').dispatch('click');
  await flush();
  assert.deepEqual(names(page), ['a.txt', 'b.txt']);
});

test('Mac 菜单开着时再按「⋯」是关闭，再按一次又打开；点菜单外只关菜单；Esc 关', async t => {
  const { page } = await start(t, { platform: 'mac' });
  const press = () => moreButton(page).dispatch('click');
  press();
  assert.ok(visible(page.menu));
  press();
  assert.equal(visible(page.menu), false);
  press();
  assert.ok(visible(page.menu));
  page.tree.dispatch('pointerdown', { pointerId: 1, isPrimary: true });
  assert.equal(visible(page.menu), false);
  page.tree.dispatch('pointerup');
  page.tree.dispatch('click');
  press();
  globalThis.document.emit({ type: 'keydown', key: 'Escape' });
  assert.equal(visible(page.menu), false);
});

test('Mac 的「⋯」菜单开着时切会话：菜单关闭，再按是打开', async t => {
  const { page, host } = await start(t, { platform: 'mac' });
  moreButton(page).dispatch('click');
  host.session('s2', '/other');
  await flush();
  assert.equal(visible(page.menu), false);
  moreButton(page).dispatch('click');
  assert.ok(visible(page.menu));
});

test('菜单开着时根目录从不可用变成 ready：菜单关闭，再按是打开', async t => {
  const { page, host } = await start(t);
  host.generation++;
  page.post({ type: 'session', generation: host.generation, session: 's2' });
  page.post({ type: 'root', generation: host.generation, state: 'preparing', path: '/x' });
  await flush();
  const more = moreButton(page);
  more.dispatch('click');
  assert.ok(visible(page.menu));
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/work/ready' });
  await flush();
  assert.equal(visible(page.menu), false);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(whereOf(page), 'ready');
  more.dispatch('click');
  assert.ok(visible(page.menu));
  more.dispatch('click');
  assert.equal(visible(page.menu), false);
});
