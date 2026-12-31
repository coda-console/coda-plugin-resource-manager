// 界面上的动作一律叫「拷贝」（和 Coda、macOS 一致）：view/ 里去掉注释以后不能再有「复制」两个字。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const view = join(dirname(fileURLToPath(import.meta.url)), '..', 'view');

// 去掉块注释和行注释（行注释只认行首或空白后的 //，不误伤字符串里的 https://）。
const stripComments = source => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').map(line => line.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');

test('view/ 的界面文字不用「复制」（只看代码，去掉注释）', () => {
  const files = readdirSync(view, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .map(entry => entry.name);
  assert.ok(files.length > 0);
  for (const name of files) {
    const code = stripComments(readFileSync(join(view, name), 'utf8'));
    assert.ok(!code.includes('复制'), `${name} 的界面文字还有「复制」`);
  }
});
