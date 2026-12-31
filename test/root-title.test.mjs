// 根目录名在系统返回路径里的写法（docs/design/phase-8.md 第 2 节）。
// 真实的 app.mjs 配假 DOM；页面收到 root 消息（带 project）后渲染。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../main.mjs';
import { loadApp } from './support/dom.mjs';
import { deferred, fakeCoda, flush, tempDir, waitFor, workspaceOf } from './support/fake.mjs';
import { openTree } from './support/treehost.mjs';

const UUID = 'c0377d40-2fa7-42a0-94ab-49a31b2215c3';
const WT = `/work/${UUID}`, FULL = 'ActaView worktree-c037';
const ICONS = { v: 1, seq: 1, hidden: false, view: 'icons', sessions: {} };
const LISTING = { '': ['dir/', 'a.txt'], dir: ['inner/', 'x.txt'], 'dir/inner': ['deep.txt'] };

// iPhone 图标视图，根目录下的 dir 已经进去：声明的路径里第一项就是根目录名。
async function inDir(t, { project = 'ActaView', path = WT } = {}) {
  const ctx = await openTree(t, { platform: 'ios', listing: LISTING, state: ICONS, back: true });
  ctx.host.session('s1', path, project);
  await flush();
  await enter(ctx.page, 'dir');
  return ctx;
}
async function enter(page, name) {
  page.grid.find(node => node.classList.contains('cell') && node.textContent === name)[0].dispatch('click');
  await flush();
}
const declared = ({ host }) => host.calls.back.at(-1);

test('系统返回的路径：根目录用完整的 worktree 写法（项目名 worktree-编号），不省略，后面是路径里的目录', async t => {
  const ctx = await inDir(t);
  await enter(ctx.page, 'inner');
  assert.deepEqual(declared(ctx), [FULL, 'dir'], '纯文字的完整写法（空格分隔，不缩写、不分段）');
});

test('系统返回的路径：非 worktree（反查失败、original）是文件夹名；目录名不是 UUID 时编号取整个目录名；project 单独变了也跟着变', async t => {
  assert.deepEqual(declared(await inDir(t, { project: null })), [UUID], '反查失败：是目录名');
  assert.deepEqual(declared(await inDir(t, { project: null, path: '/work/ActaView' })), ['ActaView']);
  const ctx = await inDir(t, { path: '/work/feature-login' });
  assert.deepEqual(declared(ctx), ['ActaView worktree-feature-login']);
  const root = async fields => {
    ctx.page.post({ type: 'root', generation: ctx.host.generation, state: 'ready', path: '/work/feature-login', ...fields });
    await flush();
  };
  await root({ project: 'Other' });
  assert.deepEqual(declared(ctx), ['Other worktree-feature-login'], 'project 变了，重新声明');
  await root({});
  assert.deepEqual(declared(ctx), ['feature-login'], '消息里没有 project（旧模块）：当作反查失败');
});

test('系统返回的路径：名字很长也整个写上，不省略', async t => {
  const project = 'a_very_long_project_name_that_cannot_fit_in_a_menu_line_at_all';
  assert.deepEqual(declared(await inDir(t, { project })), [`${project} worktree-c037`]);
});

test('根目录没就绪（gone）：系统返回的路径空，那一行被说明区盖住', async t => {
  const ctx = await inDir(t);
  assert.deepEqual(declared(ctx), [FULL], '进了 dir：上层是根目录名');
  ctx.page.post({ type: 'root', generation: ctx.host.generation, state: 'gone', path: WT, project: null });
  await flush();
  assert.equal(ctx.page.browse.inert, true);
  assert.deepEqual(declared(ctx), [], '没就绪：页面是说明区，路径为空');
});

// ---- 真实入口：真实模块（queryRoot 从 Coda 的项目列表取项目名）+ 真实页面 ----

test('真实入口：真实 activate 的 queryRoot 从 workspace 查询取项目名，root 消息送到页面，写进系统返回的路径', async t => {
  const base = await tempDir(t), work = join(base, UUID);
  await mkdir(join(work, 'dir'), { recursive: true });
  const fake = fakeCoda({ A: workspaceOf(work, 'ready', { id: 'p1', name: 'coda_plugins_resource_manager' }) });
  activate(fake.coda);
  const view = fake.open('A'), ready = deferred();
  let page;
  const backs = [];
  view.listen(message => ready.promise.then(() => queueMicrotask(() => page.post(message))));
  page = await loadApp(t, { platform: 'ios', postMessage: message => view.send(message), on: () => {}, back: titles => backs.push(titles), copy: () => {}, getState: () => ICONS, setState: () => {} });
  ready.resolve();
  await waitFor(() => page.grid.find(node => node.classList.contains('cell')).length > 0, '根目录的图标');
  await enter(page, 'dir');
  const full = 'coda_plugins_resource_manager worktree-c037';
  assert.deepEqual(backs.at(-1), [full]);
  assert.equal(view.lastRoot().project, 'coda_plugins_resource_manager', 'root 消息里的字段');
});
