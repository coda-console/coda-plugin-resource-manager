// 来源换一种（view/source.mjs 顶上的约定）：没有修改时间、只有文件名、认 ../ 的假来源，经 mountPreview 走一遍。页内那种来源的行为由其他预览测试看着。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountPreview } from '../view/preview.mjs';
import { mountViewer } from '../view/viewer3d.mjs';
import { Element } from './support/dom.mjs';
import { flush } from './support/fake.mjs';
import { open } from './support/filepage.mjs';

// files：文件名 → { text, kind }；地址里故意带上假来源自己的样子，预览加了任何东西都对不上。
async function mounted(t, files, options = {}) {
  await open(t, { path: 'x.txt', files: {} }); // 只为装好假 DOM 的全局
  const calls = { read: [], media: [], fetch: [], bases: [], opened: [], models: 0 };
  const addresses = { url: target => `fake:${target}`, dir: target => `fake-dir:${target}` };
  const size = path => Buffer.byteLength(files[path].text);
  const source = {
    read: async (path, offset) => {
      calls.read.push(`${path}:${offset}`);
      const data = Buffer.from(files[path].text), part = data.subarray(offset, offset + 4); // 一次只给 4 字节，内容分好几块
      return { data: part.toString('base64'), offset, size: data.length, mtimeMs: null, kind: files[path].kind ?? 'text', eof: offset + part.length >= data.length };
    },
    media: async path => { calls.media.push(path); return { size: size(path), mtimeMs: null, files: addresses }; },
    files: addresses,
    resolve: (path, relative, fragment) => (relative === 'no.md' ? null : fragment ? `${relative}#${fragment}` : relative),
  };
  // 3D 查看器用真的，three 和加载器是假的：只看请求了哪些地址、交给加载器哪个目录。解析到最后一步就停。
  const fake = {
    'controls/OrbitControls': {}, 'environments/RoomEnvironment': {},
    'loaders/GLTFLoader': { GLTFLoader: class { parse(_data, base) { calls.bases.push(base); } } },
    'loaders/MTLLoader': { MTLLoader: class { parse(_text, base) { calls.bases.push(base); return { preload() {}, materials: {} }; } } },
    'loaders/OBJLoader': { OBJLoader: class { setMaterials() {} parse() { throw new Error('到此为止'); } } },
  };
  const env = {
    hasWebGL: () => true, paint: async () => {},
    engine: { three: async () => ({ LoadingManager: class {} }), module: async name => fake[name] },
    fetch: async url => {
      calls.fetch.push(url);
      const data = Buffer.from(files[url.slice('fake:'.length)].text);
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(data).buffer };
    },
  };
  const el = new Element('div');
  const preview = mountPreview(el, { source, copy() {}, openRelative: target => calls.opened.push(target), mountModel: opts => { calls.models++; return mountViewer({ ...opts, env }); }, ...options });
  const byClass = name => el.find(n => n.classList.contains(name));
  const body = () => byClass('pbody')[0];
  return { preview, el, calls, files, byClass, body, meta: () => byClass('pmeta')[0], tag: name => el.find(n => n.tagName === name) };
}

test('文本：不写目录和修改时间；刷新时内容没变不重画、不动滚动位置，长度一样但内容变了、长度变了都换内容', async t => {
  const { preview, files, body, meta } = await mounted(t, { 'a.txt': { text: 'one\ntwo\nthree\n' } });
  await preview.open('a.txt');
  assert.equal(meta().textContent, '3 行 · 14 B');
  assert.equal(meta().title, '');
  const drawn = body().children[0];
  body().scrollTop = 40;
  await preview.refresh();
  assert.equal(body().children[0], drawn, '没变：不重画');
  assert.equal(body().scrollTop, 40);
  files['a.txt'].text = 'one\ntwo\nthreE\n'; // 长度一样，只有后面的块不同
  await preview.refresh();
  assert.notEqual(body().children[0], drawn);
  assert.match(body().textContent, /threE/);
  assert.equal(body().scrollTop, 40);
  files['a.txt'].text = 'one\n';
  await preview.refresh();
  assert.equal(meta().textContent, '1 行 · 4 B');
});

test('不知道修改时间：二进制的提示里只有大小', async t => {
  const { preview, byClass } = await mounted(t, { 'a.dat': { text: 'xy', kind: 'binary' } });
  await preview.open('a.dat');
  assert.equal(byClass('empty')[0].textContent, '二进制文件，不预览。2 B');
});

test('titleInHead 为 false：头部没有图标和文件名，元信息和查找照旧', async t => {
  const { preview, byClass, meta } = await mounted(t, { 'a.txt': { text: 'foo' } }, { titleInHead: false });
  await preview.open('a.txt');
  assert.equal(byClass('pico').length + byClass('pname').length, 0);
  assert.equal(meta().textContent, '1 行 · 3 B');
  assert.equal(preview.openFind(), true);
});

test('Markdown：图片和链接用来源给的目标和地址，上级目录的也认；链接的 # 部分交给来源，图片的不交；不经 media 问地址', async t => {
  const text = '![a](pic.png)\n![b](../up/pic%202.png?x=1#frag)\n[隔壁](b.md#L12)\n[上级](../c.md)\n[不认](no.md)\n';
  const { preview, calls, tag } = await mounted(t, { 'a.md': { text } });
  await preview.open('a.md');
  assert.deepEqual(tag('IMG').map(img => img.getAttribute('src')), ['fake:pic.png', 'fake:../up/pic 2.png']);
  const links = tag('A');
  assert.equal(links.length, 2);
  for (const link of links) link.dispatch('click');
  assert.deepEqual(calls.opened, ['b.md#L12', '../c.md']);
  assert.deepEqual(calls.media, []);
});

test('HTML：图片和链接同样问来源', async t => {
  const element = (localName, attributes, ...childNodes) => ({ nodeType: 1, namespaceURI: 'http://www.w3.org/1999/xhtml', localName, getAttribute: name => attributes[name] ?? null, childNodes });
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  globalThis.DOMParser = class { parseFromString() { return { nodeType: 9, childNodes: [element('p', {}, element('img', { src: '../pic.png' }), element('a', { href: '../b.html#L12' }, { nodeType: 3, data: '链接' }))] }; } };
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'DOMParser', saved); else delete globalThis.DOMParser; });
  const { preview, calls, tag } = await mounted(t, { 'a.html': { text: '<p>' } });
  await preview.open('a.html');
  assert.deepEqual(tag('IMG').map(img => img.getAttribute('src')), ['fake:../pic.png']);
  tag('A')[0].dispatch('click');
  assert.deepEqual(calls.opened, ['../b.html#L12']);
});

test('音视频：地址原样用；没有修改时间时刷新只比大小', async t => {
  for (const [name, tagName] of [['a.mp3', 'AUDIO'], ['a.mp4', 'VIDEO']]) {
    await t.test(name, async t => {
      const { preview, files, meta, tag } = await mounted(t, { [name]: { text: 'abc', kind: 'binary' } });
      await preview.open(name);
      const player = tag(tagName)[0];
      assert.equal(player.getAttribute('src'), `fake:${name}`);
      assert.equal(meta().textContent, '3 B');
      assert.equal(meta().title, '');
      files[name].text = 'xyz';
      await preview.refresh();
      assert.equal(meta().textContent, '3 B');
      files[name].text = 'abcd';
      await preview.refresh();
      assert.equal(meta().textContent, '文件已变化');
    });
  }
});

test('obj：模型和上级目录的 .mtl 按来源给的地址取，.mtl 里的贴图接在来源给的目录上；刷新只比大小', async t => {
  const { preview, calls, files, meta } = await mounted(t, { 'm.obj': { text: 'mtllib ../mat/m.mtl\nv 0 0 0\n' }, '../mat/m.mtl': { text: 'newmtl a\n' } });
  await preview.open('m.obj');
  await flush();
  assert.deepEqual(calls.fetch, ['fake:m.obj', 'fake:../mat/m.mtl']);
  assert.deepEqual(calls.bases, ['fake-dir:../mat/m.mtl']);
  files['m.obj'].text = files['m.obj'].text.replace('v 0', 'v 1');
  await preview.refresh();
  assert.equal(calls.models, 1);
  files['m.obj'].text += 'v 1 1 1\n';
  await preview.refresh();
  assert.equal(meta().textContent, '文件已变化');
});

test('obj：带 swapChanged 时，刷新发现大小变了直接换上新的', async t => {
  const { preview, calls, files, meta } = await mounted(t, { 'm.obj': { text: 'v 0 0 0\n' } }, { swapChanged: true });
  await preview.open('m.obj');
  await flush();
  await preview.refresh();
  assert.equal(calls.models, 1);
  files['m.obj'].text += 'v 1 1 1\n';
  await preview.refresh();
  await flush();
  assert.equal(calls.models, 2);
  assert.doesNotMatch(meta().textContent, /文件已变化/);
});

test('gltf：.bin 和贴图接在来源给的目录上', async t => {
  const { preview, calls, meta } = await mounted(t, { 'm.gltf': { text: '{"asset":{"version":"2.0"},"buffers":[{"uri":"../m.bin"}]}' } });
  await preview.open('m.gltf');
  await flush();
  assert.deepEqual(calls.fetch, ['fake:m.gltf']);
  assert.deepEqual(calls.bases, ['fake-dir:m.gltf']);
  assert.equal(meta().title, '');
});
