// 查看器登记（设计 docs/design/phase-5.md 第 6 节）：一张表，清单和模块都照它。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { activate } from '../main.mjs';
import { DrawnBy, OpenWith, TAB_TABLE, TAB_VIEWERS, canOpenInCoda, defaultOpenWith, tabViewersOf } from '../view/protocol.mjs';
import { fakeCoda, flush } from './support/fake.mjs';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

// 发布以后后缀不能换视图（换了，选过我们的人会掉回内置预览）：这张对照写死，改动要有意。
const PINNED = {
  'tab-markdown': ['md', 'markdown', 'mdx'],
  'tab-media': ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'aiff', 'aif', 'caf', 'mp4', 'm4v', 'mov', 'webm'],
  'tab-model': ['glb', 'gltf', 'stl', 'obj', 'ply', '3mf'],
  'tab-text-1': ['txt', 'text', 'csv', 'tsv', 'json', 'jsonc', 'json5', 'yaml', 'yml', 'xml', 'plist', 'css', 'scss', 'sass', 'less', 'js', 'mjs', 'cjs', 'jsx'],
  'tab-text-2': ['ts', 'tsx', 'mts', 'cts', 'py', 'pyw', 'pyi', 'go', 'rs', 'swift', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh'],
  'tab-text-3': ['m', 'mm', 'cs', 'php', 'rb', 'erb', 'lua', 'r', 'pl', 'pm', 'dart', 'scala', 'vue', 'sh', 'bash', 'zsh', 'fish', 'mk', 'dockerfile', 'diff'],
  'tab-text-4': ['patch', 'graphql', 'gql', 'sql', 'toml', 'ini', 'cfg', 'mod', 'sum', 'gradle', 'lock', 'log', 'mtl'],
};

test('后缀到视图的对照和写死的一致；一个后缀只在一个视图里；不超过 10 个视图、每个 20 个后缀', () => {
  assert.deepEqual(TAB_VIEWERS, PINNED);
  const all = Object.values(TAB_VIEWERS).flat();
  assert.equal(new Set(all).size, all.length);
  assert.ok(Object.keys(TAB_VIEWERS).length <= 10);
  for (const extensions of Object.values(TAB_VIEWERS)) assert.ok(extensions.length <= 20);
});

test('表里的后缀都能交给 Coda', () => {
  for (const extension of TAB_TABLE.flatMap(row => row.extensions)) assert.ok(canOpenInCoda(`a.${extension}`), extension);
});

test('HTML 不登记（标签里由 Coda 画），默认仍进标签', () => {
  for (const name of ['a.html', 'b.htm', 'c.xhtml']) {
    assert.equal(defaultOpenWith(name), OpenWith.CODA, name);
    assert.ok(!Object.values(TAB_VIEWERS).flat().includes(name.slice(2)), name);
  }
});

// 改表里一行「由谁画」，登记和默认一起跟着变；别的行不动。
for (const [title, drawnBy, registered, way] of [
  ['我们画：登记，默认进标签', DrawnBy.OURS, true, OpenWith.CODA],
  ['Coda 画：不登记，默认仍进标签', DrawnBy.CODA, false, OpenWith.CODA],
  ['退回页内：不登记，默认在页内', DrawnBy.PAGE, false, OpenWith.INLINE],
]) {
  test(title, () => {
    const table = TAB_TABLE.map(row => (row.view === 'tab-html' ? { ...row, drawnBy } : row));
    const viewers = tabViewersOf(table);
    assert.equal('tab-html' in viewers, registered);
    assert.equal(defaultOpenWith('a.HTML', table), way);
    assert.deepEqual(viewers['tab-markdown'], PINNED['tab-markdown']);
    assert.equal(defaultOpenWith('a.md', table), OpenWith.CODA);
  });
}

test('清单里的视图、查看器和那张表一致，engines.coda 够登记查看器', () => {
  assert.deepEqual(Object.fromEntries(manifest.contributes.fileViewers.map(({ view, extensions }) => [view, extensions])), TAB_VIEWERS);
  const views = manifest.contributes.views.filter(view => view.id.startsWith('tab-'));
  assert.deepEqual(views, Object.keys(TAB_VIEWERS).map(id => ({ id, title: '资源管理器', entry: 'view/tab.html', frame: 'canvas' })));
  assert.equal(manifest.engines.coda, 23);
});

test('模块登记全部视图；打开查看器视图什么都不做：不查会话、不监听、不发消息', async () => {
  const fake = fakeCoda({});
  let watched = 0;
  const watch = fake.coda.watch;
  fake.coda.watch = (...args) => { watched++; return watch(...args); };
  activate(fake.coda);
  assert.deepEqual([...fake.views.keys()].filter(id => id.startsWith('tab-')), Object.keys(TAB_VIEWERS));
  for (const id of Object.keys(TAB_VIEWERS)) {
    const view = fake.open('s1', { view: id, args: { file: { name: 'a.md', url: 'x:a' } } });
    await flush();
    assert.deepEqual(view.posted, []);
  }
  assert.equal(fake.queries.length, 0);
  assert.equal(watched, 0);
});
