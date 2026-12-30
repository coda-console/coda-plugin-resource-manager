// 网页自己没写底色时垫哪一种（设计 docs/design/phase-6.md 第 5 节）：white、auto（跟着外观）、dark。
// 框里的东西读不到，只能看源码里给整页的声明：<meta name="color-scheme">、<html> 的 style、<style> 里 :root 和 html 规则的 color-scheme。
// 照浏览器的办法，浅色、深色外观各算一次整页是浅是深。不碰 DOM。

// 从左到右认，先开始的算：注释、脚本和样式（连内容）、别的标签。只读了开头一段，没收尾的算到末尾。
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(script|style)(?![\w-])((?:"[^"]*"|'[^']*'|[^'"<>])*)>([\s\S]*?)(?:<\/\1\s*>|$)|<([a-z][^\s/<>]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
// 样式切成花括号、分号和它们之间的文字；字符串整个算文字。
const PIECE = /(?:"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?|[^"'{};])+|[{};]/g;
// --color-scheme 这类不算。
const DECLARATION = /^\s*color-scheme\s*:([\s\S]*)/i;
// :root、html 后面跟着的 :not(…) 不算条件。
const NOT = /(:root|html)(?::not\((?:[^()]|\([^()]*\))*\))+/gi;
const isRoot = selectors => selectors.replace(NOT, '$1').split(',').some(selector => /^\s*(?::root|html)\s*$/i.test(selector));
// @media 条件、<style media> 管的是哪种外观；没写外观是 undefined。
const schemeOf = query => /prefers-color-scheme\s*:\s*(dark|light)/i.exec(query)?.[1].toLowerCase();

const attributes = text => new Map([...text.matchAll(ATTRIBUTE)].map(([, name, double, single, plain]) => [name.toLowerCase(), double ?? single ?? plain ?? '']));
const uncommented = css => css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');

// 整页规则里直接写的 color-scheme：value 是值，only 是只管哪种外观（undefined 是两种都管）。
// inRoot：眼下这一层是不是整页的规则，null 是还没进任何规则；@media、@layer 不算一层，沿用外面的。
function rootValues(css, only, inRoot = null) {
  const values = [], outer = [];
  let text = '';
  for (const [piece] of `${css};`.matchAll(PIECE)) { // 末尾补分号：没收尾的最后一条也算
    if (piece === '{') {
      outer.push([inRoot, only]);
      if (text.trim().startsWith('@')) only = schemeOf(text) ?? only;
      else inRoot = inRoot === null && isRoot(text);
    } else if (piece === ';' || piece === '}') {
      const value = inRoot && DECLARATION.exec(text)?.[1];
      if (value) values.push({ value, only });
      if (piece === '}') [inRoot, only] = outer.pop() ?? [null, only];
    } else {
      text = piece;
      continue;
    }
    text = '';
  }
  return values;
}

export function backingOf(source) {
  const sheets = [], inline = [];
  let meta;
  for (const [token, raw, rawAttributes, content, tag, tagAttributes] of source.matchAll(TOKEN)) {
    if (token.startsWith('<!--')) continue;
    const own = attributes(raw ? rawAttributes : tagAttributes);
    if (tag?.toLowerCase() === 'html') inline.push(...rootValues(uncommented(own.get('style') ?? ''), undefined, true));
    if (tag?.toLowerCase() === 'meta' && own.get('name')?.toLowerCase() === 'color-scheme') meta ||= own.get('content');
    if (raw?.toLowerCase() === 'style') sheets.push(...rootValues(uncommented(content), schemeOf(own.get('media') ?? '')));
  }
  const declared = [...sheets, ...inline]; // <html> 的 style 盖过所有 <style>
  const isDark = scheme => {
    const value = declared.findLast(({ only = scheme }) => only === scheme)?.value ?? meta ?? '';
    const words = value.toLowerCase().split(/[^a-z-]+/);
    return words.includes('dark') && (scheme === 'dark' || !words.includes('light'));
  };
  const light = isDark('light'), dark = isDark('dark');
  if (light !== dark) return 'auto';
  return dark ? 'dark' : 'white';
}
