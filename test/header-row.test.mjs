// 资源管理器页的那一行（返回、搜索框、⋯）和以前靠另外几行的几件事，设计见 docs/design/phase-8.md 第 2 节。
// 真实的 app.mjs，配假 DOM 和脚本化的假模块。
import assert from 'node:assert/strict';
import test from 'node:test';
import { visible } from './support/dom.mjs';
import { deferred, flush } from './support/fake.mjs';
import { cellNamed, cellNames, doubleClick, GRID_LISTING, iconsState, press } from './support/finder.mjs';
import { moreButton, openMore, pick, rowBack, whereOf } from './support/more.mjs';
import { box, found, hit, hitNamed, search, searchShown, startPhone, startSearch, type } from './support/searchhost.mjs';
import { openTree, previewName } from './support/treehost.mjs';

const ICONS_IN_DIR = { v: 1, seq: 1, hidden: false, view: 'icons', sessions: { s1: { at: 1, expanded: [], selected: null, scroll: { tree: 0, top: 0, left: 0 }, cwd: 'dir', root: '/A' } } };
const SCREENS = { '列表': undefined, '图标视图进了文件夹': ICONS_IN_DIR, '搜索结果': undefined };
const items = page => page.menu.find(node => node.tagName === 'BUTTON').map(node => node.textContent);
const inRow = node => node.getAttribute('aria-label') ?? node.className;
const noticeRefresh = page => page.notice.find(node => node.tagName === 'BUTTON' && node.textContent === '刷新')[0];

async function screen(t, platform, name) {
  const ctx = await (platform === 'mac' ? startSearch : startPhone)(t, { listing: GRID_LISTING, state: SCREENS[name] });
  if (name === '搜索结果') await search(ctx, 'x', [hit('a.txt')]);
  return ctx;
}

for (const platform of ['mac', 'ios']) {
  for (const name of Object.keys(SCREENS)) {
    test(`${platform} ${name}：唯一的一行在浏览区最上面，返回、搜索框、⋯；返回的时机；菜单项相同`, async t => {
      const { page } = await screen(t, platform, name);
      assert.equal(page.browse.children[0], page.searchbar, '在面板前面，不跟内容一起滚');
      assert.deepEqual(page.searchbar.children.map(inRow), ['返回', 'sfield', '更多']);
      assert.equal(searchShown(page), name === '搜索结果');
      assert.equal(visible(page.bar), false, '看目录时没有顶上单独那一条');
      if (platform === 'mac') assert.equal(visible(rowBack(page)), name === '图标视图进了文件夹', 'Mac 只在图标视图进了文件夹有返回');
      else assert.ok(rowBack(page).classList.contains('land-only'), 'iPhone 的返回只在横屏出现');
      openMore(page);
      assert.deepEqual(items(page), ['刷新', '显示隐藏文件', '显示']);
      assert.equal(moreButton(page).getAttribute('aria-expanded'), 'true');
      moreButton(page).dispatch('keydown', { key: 'Escape' });
      assert.equal(visible(page.menu), false);
      assert.equal(moreButton(page).getAttribute('aria-expanded'), 'false');
    });
  }

  test(`${platform} 菜单最上面：进了文件夹接上路径，正在搜索时不接，清空后又接上`, async t => {
    const ctx = await screen(t, platform, '图标视图进了文件夹');
    assert.equal(whereOf(ctx.page), 'A › dir');
    await search(ctx, 'x', [hit('a.txt')]);
    assert.equal(whereOf(ctx.page), 'A');
    type(ctx.page, '');
    await flush();
    assert.equal(whereOf(ctx.page), 'A › dir');
  });
}

test('Mac：图标视图里正在搜索时返回留在原处；有字时点它清空搜索、回到这个文件夹并把焦点交给图标视图；没字时退上一层', async t => {
  const ctx = await screen(t, 'mac', '图标视图进了文件夹');
  const { page } = ctx, back = rowBack(page);
  await search(ctx, 'x', [hit('a.txt')]);
  assert.ok(visible(back));
  box(page).focus();
  back.dispatch('click');
  await flush();
  assert.equal(box(page).value, '');
  assert.equal(searchShown(page), false);
  assert.deepEqual(cellNames(page), ['inner', 'x.txt', 'y.txt'], '还在 dir');
  assert.ok(page.grid.contains(document.activeElement), '焦点交给图标视图');
  assert.equal(rowBack(page), back);
  back.dispatch('click');
  await flush();
  assert.ok(cellNamed(page, 'dir'), '回到根目录');
  assert.equal(visible(back), false);
});

test('Mac：打字、焦点和开着的「⋯」菜单跨过重画：搜索结果到达、目录内容到达', async t => {
  const ctx = await startSearch(t, { listing: GRID_LISTING });
  const { page, host } = ctx, input = box(page);
  input.focus();
  const request = await search(ctx, 'x');
  openMore(page);
  host.answer(request, found([hit('a.txt')]));
  await flush();
  assert.ok(hitNamed(page, 'a.txt'), '结果画出来了');
  assert.ok(visible(page.menu), '菜单还开着');
  assert.equal(moreButton(page).getAttribute('aria-expanded'), 'true');
  assert.equal(box(page), input);
  assert.equal(input.value, 'x');
  assert.equal(document.activeElement, input);
  openMore(page);
  assert.equal(visible(page.menu), false);
});

test('切视图、进出预览：搜索框和两个按钮是同一批节点，打的字还在', async t => {
  const ctx = await startSearch(t, { listing: GRID_LISTING });
  const { page, host } = ctx;
  host.autoRead = true;
  const nodes = () => [box(page), rowBack(page), moreButton(page)], before = nodes();
  await search(ctx, 'x', [hit('a.txt')]);
  openMore(page);
  pick(page, '图标');
  await flush();
  assert.deepEqual(nodes(), before);
  assert.equal(box(page).value, 'x');
  await doubleClick(page.search.find(node => node.classList.contains('shits'))[0], hitNamed(page, 'a.txt'));
  await flush();
  assert.equal(page.preview.classList.contains('off'), false, '预览开着');
  press(page.preview, 'ArrowUp', { metaKey: true });
  await flush();
  assert.ok(searchShown(page), '回到结果');
  assert.deepEqual(nodes(), before);
  assert.equal(box(page).value, 'x');
});

test('换会话、换根目录：那一行不重建；搜索词照旧清空，菜单照旧关（指的是旧根目录）', async t => {
  const ctx = await startSearch(t, { listing: GRID_LISTING });
  const { page, host } = ctx;
  const before = [box(page), rowBack(page), moreButton(page)];
  type(page, 'x');
  openMore(page);
  host.session('s2', '/B');
  await flush();
  assert.deepEqual([box(page), rowBack(page), moreButton(page)], before);
  assert.equal(box(page).value, '');
  assert.equal(visible(page.menu), false);
  assert.equal(whereOf(page), 'B');
  type(page, 'y');
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/C', project: null });
  await flush();
  assert.deepEqual([box(page), rowBack(page), moreButton(page)], before);
  assert.equal(box(page).value, '');
  assert.equal(whereOf(page), 'C');
});

for (const platform of ['mac', 'ios']) {
  test(`${platform} 说明区的「刷新」：只有没有可看的工作目录、目录已不存在而且有会话时放`, async t => {
    const { page, host } = await openTree(t, { platform });
    await flush();
    assert.equal(noticeRefresh(page), undefined, '没有会话');
    host.generation++;
    page.post({ type: 'session', generation: host.generation, session: 's1' });
    await flush();
    assert.equal(noticeRefresh(page), undefined, '正在读取');
    for (const [state, shown] of [['preparing', false], ['none', true], ['gone', true]]) {
      page.post({ type: 'root', generation: host.generation, state, path: state === 'gone' ? '/A' : undefined });
      await flush();
      assert.equal(noticeRefresh(page) !== undefined, shown, state);
    }
    noticeRefresh(page).dispatch('click');
    await flush();
    assert.equal(host.sent.filter(message => message.type === 'refresh').length, 1);
    if (platform === 'ios') {
      assert.ok(visible(page.bar), '说明区盖住了那一行，横屏的返回在顶上单独一条');
      assert.deepEqual(page.bar.find(node => node.tagName === 'BUTTON').map(node => node.textContent), ['返回']);
      assert.ok(page.bar.classList.contains('exit-only'));
    } else assert.equal(visible(page.bar), false);
    page.post({ type: 'session', generation: ++host.generation, session: null });
    page.post({ type: 'root', generation: host.generation, state: 'none' });
    await flush();
    assert.equal(noticeRefresh(page), undefined, '没有打开的会话');
  });
}

test('Mac 页内预览头部：「刷新」在「窗口」前面，做的事同菜单里的「刷新」；iPhone 预览头部没有这个按钮', async t => {
  const labels = page => page.preview.find(node => node.classList.contains('phead'))[0].find(node => node.tagName === 'BUTTON').map(node => node.getAttribute('aria-label'));
  const mac = await openTree(t, { platform: 'mac' });
  mac.host.autoRead = true;
  mac.host.session('s1', '/A');
  await flush();
  const row = mac.page.tree.find(node => node.classList.contains('row'))[0];
  await doubleClick(mac.page.tree, row);
  await flush();
  const names = labels(mac.page);
  assert.equal(names.indexOf('刷新'), names.indexOf('窗口') - 1);
  const before = mac.host.sent.filter(message => message.type === 'refresh').length;
  mac.page.preview.find(node => node.getAttribute('aria-label') === '刷新')[0].dispatch('click');
  await flush();
  assert.equal(mac.host.sent.filter(message => message.type === 'refresh').length, before + 1);
  const phone = await openTree(t, { platform: 'ios' });
  phone.host.autoRead = true;
  phone.host.session('s1', '/A');
  await flush();
  phone.page.tree.find(node => node.classList.contains('row'))[0].dispatch('click');
  await flush();
  assert.ok(!labels(phone.page).includes('刷新'));
});

test('「⋯」菜单开着时外部打开失败、退回页内预览：那一行被盖住，它的菜单跟着关', async t => {
  const { page, host } = await openTree(t, { platform: 'ios' });
  host.autoRead = true;
  host.takeFiles = true;
  const pending = deferred();
  host.openResult = () => pending.promise;
  host.session('s1', '/A');
  await flush();
  page.tree.find(node => node.classList.contains('row'))[0].dispatch('click');
  await flush();
  openMore(page);
  assert.ok(visible(page.menu));
  pending.reject(new Error('打不开'));
  await flush();
  assert.equal(previewName(page), 'a.txt');
  assert.equal(visible(page.menu), false);
  assert.equal(moreButton(page).getAttribute('aria-expanded'), 'false');
});
