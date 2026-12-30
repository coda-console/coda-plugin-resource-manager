// 网页自己没写底色时垫哪一种（设计 docs/design/phase-6.md 第 5 节）：white、auto（跟着外观）、dark。
// 框里的东西读不到，只能看源码里给整页的声明：<meta name="color-scheme">、<html> 的 style、<style> 里 :root 和 html 规则的 color-scheme。不碰 DOM。

// 从左到右认，先开始的算：注释、脚本和样式（连内容）、别的标签。只读了开头一段，没收尾的算到末尾。
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(script|style)(?![\w-])((?:"[^"]*"|'[^']*'|[^'"<>])*)>([\s\S]*?)(?:<\/\1\s*>|$)|<([a-z][^\s/<>]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
// 样式切成花括号、分号和它们之间的文字；字符串整个算文字。
const PIECE = /(?:"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?|[^"'{};])+|[{};]/g;
// --color-scheme 这类不算。
const DECLARATION = /^\s*color-scheme\s*:([\s\S]*)/i;
const isRoot = selectors => selectors.split(',').some(selector => /^\s*(?::root|html)\s*$/i.test(selector));

const attributes = text => new Map([...text.matchAll(ATTRIBUTE)].map(([, name, double, single, plain]) => [name.toLowerCase(), double ?? single ?? plain ?? '']));
const uncommented = css => css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');

// 整页规则里直接写的 color-scheme 值。inRoot：眼下这一层是不是整页的规则，null 是还没进任何规则；
// @media、@layer 不算一层，沿用外面的。
function rootValues(css, inRoot = null) {
  const values = [], outer = [];
  let text = '';
  for (const [piece] of `${css};`.matchAll(PIECE)) { // 末尾补分号：没收尾的最后一条也算
    if (piece === '{') {
      outer.push(inRoot);
      if (!text.trim().startsWith('@')) inRoot = inRoot === null && isRoot(text);
    } else if (piece === ';' || piece === '}') {
      const value = inRoot && DECLARATION.exec(text)?.[1];
      if (value) values.push(value);
      if (piece === '}') inRoot = outer.pop() ?? null;
    } else {
      text = piece;
      continue;
    }
    text = '';
  }
  return values;
}

export function backingOf(source) {
  const values = [];
  // rest：去掉注释的源码，在里面找有没有用 prefers-color-scheme。
  const rest = source.replace(TOKEN, (token, raw, rawAttributes, content, tag, tagAttributes) => {
    if (token.startsWith('<!--')) return ' ';
    const own = attributes(raw ? rawAttributes : tagAttributes);
    if (tag?.toLowerCase() === 'html') values.push(...rootValues(uncommented(own.get('style') ?? ''), true));
    if (tag?.toLowerCase() === 'meta' && own.get('name')?.toLowerCase() === 'color-scheme') values.push(own.get('content') ?? '');
    if (raw?.toLowerCase() !== 'style') return token;
    const css = uncommented(content);
    values.push(...rootValues(css));
    return `${rawAttributes} ${css}`;
  });
  const words = new Set(values.join(' ').toLowerCase().split(/[^a-z-]+/));
  if (!words.has('dark')) return 'white';
  return words.has('light') || /prefers-color-scheme/i.test(rest) ? 'auto' : 'dark';
}
