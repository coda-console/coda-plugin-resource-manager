// 根目录名的两处显示（docs/design/phase-8.md 第 2 节）：「⋯」菜单最上面一行、系统返回的路径。
// 真实的 app.mjs 配假 DOM；页面收到 root 消息（带 project）后渲染。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { loadApp } from './support/dom.mjs';
import { deferred, fakeCoda, flush, tempDir, waitFor, workspaceOf } from './support/fake.mjs';
import { whereOf } from './support/more.mjs';
import { openTree } from './support/treehost.mjs';

const UUID = 'c0377d40-2fa7-42a0-94ab-49a31b2215c3';
const WT = `/work/${UUID}`, FULL = 'ActaView worktree-c037';
const ICONS = { v: 1, seq: 1, hidden: false, view: 'icons', sessions: {} };
const LISTING = { '': ['dir/', 'a.txt'], dir: ['inner/', 'x.txt'], 'dir/inner': ['deep.txt'] };

async function treePage(t, { platform = 'mac', project = 'ActaView', path = WT, ...options } = {}) {
  const ctx = await openTree(t, { platform, listing: LISTING, ...options });
  ctx.host.session('s1', path, project);
  await flush();
  return ctx;
}

// ---- 「⋯」菜单最上面 ----

test('菜单最上面是根目录名：worktree 写成「项目名 worktree-编号」，完整写法，不省略；两端相同', async t => {
  for (const platform of ['mac', 'ios']) {
    const { page } = await treePage(t, { platform });
    assert.equal(whereOf(page), FULL, platform);
  }
});

test('菜单最上面：非 worktree（反查失败、original）是文件夹名；目录名不是 UUID 时编号取整个目录名；project 单独变了也跟着变', async t => {
  assert.equal(whereOf((await treePage(t, { project: null })).page), UUID, '反查失败：和现在一样是目录名');
  assert.equal(whereOf((await treePage(t, { project: null, path: '/work/ActaView' })).page), 'ActaView');
  const { page, host } = await treePage(t, { path: '/work/feature-login' });
  assert.equal(whereOf(page), 'ActaView worktree-feature-login');
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/work/feature-login', project: 'Other' });
  await flush();
  assert.equal(whereOf(page), 'Other worktree-feature-login', 'project 变了，菜单跟着变');
  page.post({ type: 'root', generation: host.generation, state: 'ready', path: '/work/feature-login' });
  await flush();
  assert.equal(whereOf(page), 'feature-login', '消息里没有 project（旧模块）：当作反查失败');
});

test('菜单最上面：名字很长也整个写上，不省略（长了由菜单折行）', async t => {
  const project = 'a_very_long_project_name_that_cannot_fit_in_a_menu_line_at_all';
  const { page } = await treePage(t, { project });
  assert.equal(whereOf(page), `${project} worktree-c037`);
});

// ---- 系统返回（iPhone） ----

test('系统返回的路径（iPhone 图标视图）：根目录用完整的 worktree 写法，不省略，不看宽度', async t => {
  const { page, host } = await treePage(t, { platform: 'ios', state: ICONS, back: true });
  page.grid.find(node => node.classList.contains('cell') && node.textContent === 'dir')[0].dispatch('click');
  await flush();
  page.grid.find(node => node.classList.contains('cell') && node.textContent === 'inner')[0].dispatch('click');
  await flush();
  assert.deepEqual(host.calls.back.at(-1), ['ActaView worktree-c037', 'dir'], '上层：纯文字的完整写法（空格分隔，不缩写、不分段），后面是路径里的目录');
  assert.ok(host.calls.back.at(-1).every(title => typeof title === 'string'));
  assert.equal(whereOf(page), `${FULL} › dir › inner`, '菜单最上面接上现在在哪');
});

test('系统返回的路径：反查失败时仍是目录名（同现在）', async t => {
  const { page, host } = await treePage(t, { platform: 'ios', state: ICONS, back: true, project: null });
  page.grid.find(node => node.classList.contains('cell') && node.textContent === 'dir')[0].dispatch('click');
  await flush();
  page.grid.find(node => node.classList.contains('cell') && node.textContent === 'inner')[0].dispatch('click');
  await flush();
  assert.deepEqual(host.calls.back.at(-1), [UUID, 'dir']);
});

test('根目录没就绪（gone）：系统返回的路径空，那一行被说明区盖住', async t => {
  const phone = await treePage(t, { platform: 'ios', state: ICONS, back: true });
  phone.page.grid.find(node => node.classList.contains('cell') && node.textContent === 'dir')[0].dispatch('click');
  await flush();
  assert.deepEqual(phone.host.calls.back.at(-1), [FULL], '进了 dir：上层是根目录名');
  phone.page.post({ type: 'root', generation: phone.host.generation, state: 'gone', path: WT, project: null });
  await flush();
  assert.equal(phone.page.browse.inert, true);
  assert.deepEqual(phone.host.calls.back.at(-1), [], '没就绪：页面是说明区，路径为空');
});

// ---- 真实入口：真实模块（queryRoot 从 Coda 的项目列表取项目名）+ 真实页面 ----

test('真实入口：真实 activate 的 queryRoot 从 workspace 查询取项目名，root 消息送到页面，写在菜单最上面', async t => {
  const base = await tempDir(t), work = join(base, UUID);
  await mkdir(work);
  const fake = fakeCoda({ A: workspaceOf(work, 'ready', { id: 'p1', name: 'coda_plugins_resource_manager' }) });
  activate(fake.coda);
  const view = fake.open('A'), ready = deferred();
  let page;
  view.listen(message => ready.promise.then(() => queueMicrotask(() => page.post(message))));
  page = await loadApp(t, { platform: 'mac', postMessage: message => view.send(message), on: () => {}, copy: () => {}, getState: () => undefined, setState: () => {} });
  ready.resolve();
  await waitFor(() => page.tree.find(node => node.classList.contains('row')).length > 0, '目录树');
  await flush();
  const full = 'coda_plugins_resource_manager worktree-c037';
  assert.equal(whereOf(page), full);
  assert.equal(view.lastRoot().project, 'coda_plugins_resource_manager', 'root 消息里的字段');
});
