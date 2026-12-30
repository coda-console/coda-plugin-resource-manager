// 网页垫哪一种底（view/backing.mjs，设计 docs/design/phase-6.md 第 5 节）：white、auto（跟着外观）、dark。
import assert from 'node:assert/strict';
import test from 'node:test';
import { backingOf } from '../view/backing.mjs';

const meta = content => `<!doctype html>\n<meta charset="utf-8">\n<meta name="color-scheme" content="${content}">\n<p>x</p>`;
const style = css => `<!doctype html>\n<style>\n${css}\n</style>\n<p>x</p>`;
const each = (cases, expected) => { for (const source of cases) assert.equal(backingOf(source), expected, source); };

test('垫底：没声明、空文件、声明里没有 dark 的是白的', () => {
  each(['', '<p>x</p>', meta('light'), meta('only light'), meta('normal'), meta(''), style(':root { color-scheme: light }'),
    style('body { color: #000 }'), '<html style="color-scheme: light">'], 'white');
});

test('垫底：声明了 dark 也有 light 的跟着外观', () => {
  each([meta('light dark'), meta('dark light'), style(':root{color-scheme:light dark}'), style('html { margin: 0; color-scheme: light dark !important; }'),
    '<html style="color-scheme: light dark">', "<HTML lang=zh STYLE='margin: 0; color-scheme: dark light'>"], 'auto');
});

test('垫底：只声明 dark 的一直是深的；别处出现的 prefers-color-scheme 不影响', () => {
  each([meta('dark'), meta('only dark'), style(':root { color-scheme: dark }'), style(':root { color-scheme: only dark; }'), '<html style="color-scheme:dark">',
    `${meta('light')}${style('@media (min-width: 1px) { :root { color-scheme: dark } }')}`,
    `${meta('dark')}<link rel="stylesheet" href="a.css" media="(prefers-color-scheme: light)">`,
    `${meta('dark')}<script>matchMedia('(prefers-color-scheme: light)')</script>`,
    `${meta('dark')}<script>matchMedia('(prefers-color-scheme: dark)')</script>`], 'dark');
  each([style('@media (prefers-color-scheme: dark) { :root { color-scheme: dark } }')], 'auto');
});

test('垫底：样式里写了就不看 meta，后写的为准，<html> 的 style 盖过 <style>', () => {
  each([
    `${meta('light dark')}${style(':root { color-scheme: light }')}`,
    style(':root { color-scheme: dark } :root { color-scheme: light }'),
    `<html style="color-scheme: light">${style(':root { color-scheme: dark }')}`,
  ], 'white');
  each([
    style(':root { color-scheme: light } :root { color-scheme: dark }'),
    `<html style="color-scheme: dark">${style(':root { color-scheme: light }')}`,
  ], 'dark');
});

test('垫底：写在某一种外观下的只管那一种', () => {
  const inDark = css => `@media screen and (prefers-color-scheme: dark) { ${css} }`;
  each([
    style(inDark(':root:not([data-theme="light"]) { color-scheme: dark }')),
    style(inDark('html:not(:has(.a)):not(.b) { color-scheme: dark }')),
    style(`:root { ${inDark('color-scheme: dark')} }`),
    style(`:root { color-scheme: light } ${inDark(':root { color-scheme: dark }')}`),
    style(':root { color-scheme: dark } @media (PREFERS-COLOR-SCHEME:LIGHT) { :root { color-scheme: light } }'),
    '<style media="(prefers-color-scheme: dark)">:root { color-scheme: dark }</style>',
    `${meta('dark')}${style(inDark(':root { color-scheme: light }'))}`,
  ], 'auto');
  // 离开 @media 以后的又是两种都管。
  each([style(`${inDark('p { color: red }')} :root { color-scheme: dark }`)], 'dark');
  // :not 前面隔着空格的是后代，:not 之外还带条件的照旧不算。
  each([style(':root :not(.a) { color-scheme: dark }'), style(':root:not(.a).dark { color-scheme: dark }')], 'white');
});

test('垫底：prefers-color-scheme 是条件，不是声明', () => {
  each([style('@media (prefers-color-scheme: dark) { body { background: #000; color: #fff } }'),
    style('@media (prefers-color-scheme:dark){body{color:#fff}}'),
    '<source media="(prefers-color-scheme: dark)" srcset="a.png">', style('@supports (color-scheme: dark) { p { color: red } }'),
    style(':root { --color-scheme: dark }')], 'white');
});

test('垫底：只给某一块写的、靠换 class 切的不算', () => {
  each([
    style('pre { color-scheme: dark }'),
    style('[data-theme="dark"] { color-scheme: dark }'),
    style('.dark { color-scheme: dark }'),
    style(':root.dark { color-scheme: dark }'),
    style(':root[data-theme="dark"] { color-scheme: dark }'),
    style('html.dark { color-scheme: dark }'),
    style('body { color-scheme: dark }'),
    style(':root .x, html > pre { color-scheme: dark }'),
    style('@media screen { pre { color-scheme: dark } }'),
    "<body style='margin: 0; color-scheme: dark light'>",
    '<p style="color-scheme: dark">x</p>',
    `${meta('light')}${style('pre { color-scheme: dark }')}`,
    style(':root { color-scheme: light } :root.dark { color-scheme: dark }'),
    style(':root { .a { color-scheme: dark } }'),
    style('.a { :root { color-scheme: dark } }'),
  ], 'white');
  each([style(':root { color-scheme: dark } pre { color-scheme: light }'), '<html style="color-scheme: dark"><body style="color-scheme: light">'], 'dark');
});

test('垫底：选择器列表里有 :root 或 html 的、@media 和 @layer 套着的、嵌套规则后面的都算', () => {
  each([
    style(':root, .x { color-scheme: dark }'),
    style('html, body { color-scheme: dark }'),
    style('.x,\n:root\n{ color-scheme: dark }'),
    style('@media screen { :root { color-scheme: dark } }'),
    style('@layer base { @media screen { html { color-scheme: dark } } }'),
    style('@import "a.css";\n@layer a, b;\n:root { color-scheme: dark }'),
    style(':root { .a { color: red } color-scheme: dark }'),
    style(':root { & .a { color: red } color-scheme: dark; }'),
    style(':root { @media screen { color-scheme: dark } }'),
    style('.a::after { content: "{" }\n:root { font-family: "a;b}"; color-scheme: dark }'),
  ], 'dark');
});

test('垫底：meta 的属性顺序、大小写、引号随意', () => {
  each([
    '<meta content="dark" name="color-scheme">',
    "<meta name='color-scheme' content='dark'>",
    '<meta name=color-scheme content=dark>',
    '<META NAME="Color-Scheme" CONTENT="DARK">',
    '<meta\n  content = "dark"\n  name = "color-scheme"\n/>',
    '<STYLE>:ROOT { COLOR-SCHEME: DARK }</STYLE>',
  ], 'dark');
  each(['<meta name="theme-color" content="dark">', '<meta data-name="color-scheme" content="dark">', '<div name="color-scheme" content="dark">'], 'white');
});

test('垫底：HTML 和 CSS 注释里的不算', () => {
  each([`<!-- ${meta('dark')} -->`, `<!--\n${style(':root { color-scheme: dark }')}\n-->`, style('/* :root { color-scheme: dark } */'),
    style(':root { /* color-scheme: dark; */ }'), '<html style="/* ; */ /* color-scheme: dark */">'], 'white');
  each([`${meta('dark')}<!-- @media (prefers-color-scheme: dark) -->`, `${meta('dark')}${style('/* prefers-color-scheme */')}`], 'dark');
  assert.equal(backingOf(`<!-- 注释 -->\n${meta('dark')}`), 'dark');
  assert.equal(backingOf(style('/* 浅色 */ :root { color-scheme: dark }')), 'dark');
});

test('垫底：脚本里的、正文里的不认', () => {
  each([
    "<script>document.documentElement.style.colorScheme = 'dark'</script>",
    "<script>el.style.cssText = 'color-scheme: dark'</script>",
    `<script>document.write('<meta name="color-scheme" content="dark"><style>:root{color-scheme:dark}</style>')</script>`,
    '<p>写 color-scheme: dark 就行</p>',
    '<div data-style="color-scheme: dark">x</div>',
    '<html data-style="color-scheme: dark">',
  ], 'white');
});

test('垫底：读到开头一段为止，没收尾的样式照样认', () => {
  assert.equal(backingOf('<style>:root { color-scheme: dark }'), 'dark');
  assert.equal(backingOf('<style>:root { color-scheme: dark'), 'dark');
  assert.equal(backingOf('<!-- <meta name="color-scheme" content="dark">'), 'white');
});
