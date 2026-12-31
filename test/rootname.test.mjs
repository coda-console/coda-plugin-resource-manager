// 根目录名的写法：纯函数。
import assert from 'node:assert/strict';
import test from 'node:test';
import { rootLabel, tagOf } from '../view/rootname.mjs';

const UUID = 'c0377d40-2fa7-42a0-94ab-49a31b2215c3';
const root = (project = 'ActaView', path = `/work/${UUID}`) => ({ state: 'ready', path, project });

test('写法：worktree 是「项目名 worktree-编号」，中间是空格，UUID 目录名取前 4 位，不是 UUID 取整个目录名；没有项目名是文件夹名', () => {
  assert.equal(rootLabel(root()), 'ActaView worktree-c037');
  assert.equal(rootLabel(root('ActaView', '/work/feature-login')), 'ActaView worktree-feature-login');
  assert.equal(rootLabel(root('ActaView', `/work/${UUID.toUpperCase()}`)), 'ActaView worktree-C037', 'UUID 大小写不限');
  assert.equal(rootLabel(root(null)), UUID, '反查失败：同现在');
  assert.equal(rootLabel({ state: 'ready', path: '/work/project', project: null }), 'project');
  assert.equal(rootLabel({ state: 'ready', path: '/', project: null }), '/', '根就是 /');
  assert.equal(tagOf('c0377d40-2fa7-42a0-94ab-49a31b2215c'), 'c0377d40-2fa7-42a0-94ab-49a31b2215c', '少一位不是 UUID');
});
