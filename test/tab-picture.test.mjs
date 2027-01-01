// 标签里的图片（设计 docs/design/phase-6.md 第 6 节，view/picture.mjs）：真实的页面入口和预览，配假 DOM。
// 图片要不要加载出来、多大由测试给；位置对不对在真实浏览器里验（test/harness/tab.mjs）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTabApp, visible } from './support/dom.mjs';
import { flush } from './support/fake.mjs';
import { OWN, fileServer } from './support/tabfiles.mjs';

const BOX = { width: 560, height: 600 };
const BIG = [1000, 800]; // 适应 0.536
const UNSHOWN = '这张图片显示不出来可以在右上角「⋯」里换成「内置预览」。重试';

async function tab(t, { name = 'a.png', content = 'PNG', platform = 'mac', server = fileServer(name, { [name]: content }) } = {}) {
  const images = [], blobs = [], revoked = [], inits = [], states = [];
  t.mock.method(globalThis, 'fetch', (url, init = {}) => { inits.push(init); return server.fetch(url, init); });
  t.mock.method(URL, 'createObjectURL', blob => { blobs.push(blob); return `blob:${blobs.length}`; });
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  globalThis.fakeImage = img => images.push(img);
  const style = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  globalThis.getComputedStyle = () => ({ paddingBottom: '0px' });
  t.after(() => {
    delete globalThis.fakeImage;
    delete globalThis.fakeCanvas;
    if (style) Object.defineProperty(globalThis, 'getComputedStyle', style); else delete globalThis.getComputedStyle;
  });
  const events = {};
  const page = await loadTabApp(t, { platform, session: null, args: { file: { name, url: OWN } }, getState: () => undefined, setState: state => states.push(state), on: (event, fn) => { events[event] = fn; }, open: async () => {}, copy: async () => {} });
  await flush();
  const all = test => page.preview.find(test);
  const byClass = cls => all(el => el.classList.contains(cls))[0];
  const ui = {
    server, page, images, blobs, revoked, inits,
    body: () => byClass('pbody'),
    text: () => byClass('pbody').textContent,
    meta: () => (visible(byClass('pinfo')) ? byClass('pinfo').textContent : ''),
    warning: () => (visible(byClass('palert')) ? byClass('palert').children[0].textContent : null),
    stage: () => byClass('zoom'),
    img: () => all(el => el.tagName === 'IMG')[0],
    slot: () => byClass('pinspect-slot'),
    // 「实际大小」图标点下去会怎样（悬停提示）；用不上时不出现，为 null。
    button: () => { const button = byClass('pinspect-slot').children[0]; return button && visible(button) ? button.title : null; },
    press: () => byClass('pinspect-slot').children[0].dispatch('click'),
    width: () => Number.parseFloat(ui.img().style.width),
    retry: () => byClass('pbody').find(el => el.tagName === 'BUTTON')[0].dispatch('click'),
    // 让最后一张在等的图加载出来（或失败）。
    async load([width, height] = BIG, event = 'load', img = images.at(-1)) {
      Object.assign(img, { naturalWidth: width, naturalHeight: height });
      img.dispatch(event);
      await flush();
    },
    async reopen(line) { events.context({ args: { file: { name, url: OWN, line } } }); await flush(); },
    // 页面藏起来时记下的状态。
    saved() { events.visibility(false); return states.at(-1); },
    tap(timeStamp, x = 100, y = 100) { ui.stage().dispatch('click', { timeStamp, clientX: x, clientY: y }); },
  };
  Object.assign(byClass('pbody'), { clientWidth: BOX.width, clientHeight: BOX.height });
  return ui;
}

test('打开：读进内存、按后缀给类型、不用缓存；解好了才摆上，适应窗口；小字写像素尺寸和大小，读的时候写「读取中…」', async t => {
  for (const platform of ['mac', 'ios']) {
    const ui = await tab(t, { platform });
    assert.equal(ui.meta(), '读取中…');
    assert.equal(ui.img(), undefined);
    assert.equal(ui.images[0].getAttribute('src'), 'blob:1');
    assert.equal(ui.blobs[0].type, 'image/png');
    assert.deepEqual(ui.server.requests.map(request => [request.method, request.range]), [['HEAD', null], ['GET', null]]);
    assert.equal(ui.inits[1].cache, 'no-store');
    await ui.load();
    assert.equal(ui.meta(), '1000 × 800 · 3 B');
    assert.equal(ui.width(), 536);
    assert.equal(ui.img().getAttribute('draggable'), 'false');
    assert.ok(!ui.page.preview.find(el => el.classList.contains('image')).length, '不用页内那一种');
  }
});

test('按钮：图比窗口大时是「实际大小」，放大后是「适应窗口」', async t => {
  const ui = await tab(t);
  assert.equal(ui.button(), null);
  await ui.load();
  assert.equal(ui.button(), '实际大小');
  ui.press();
  assert.equal(ui.width(), 1000);
  assert.equal(ui.button(), '适应窗口');
  ui.press();
  assert.equal(ui.width(), 536);
  assert.equal(ui.button(), '实际大小');
});

test('比窗口小的图按原大小、没有按钮；双击放大，再双击回到适应；两下隔得久、离得远不算', async t => {
  const ui = await tab(t);
  await ui.load([100, 80]);
  assert.equal(ui.width(), 100);
  assert.equal(ui.button(), null);
  ui.tap(1000);
  ui.tap(1500);
  ui.tap(1600, 200);
  assert.equal(ui.width(), 100);
  ui.tap(3000);
  ui.tap(3200, 110);
  assert.equal(ui.width(), 200);
  assert.equal(ui.button(), '适应窗口');
  ui.tap(3300, 110); // 第三下另起
  assert.equal(ui.width(), 200);
  ui.tap(3400, 110);
  assert.equal(ui.width(), 100);
  assert.equal(ui.button(), null);
});

test('SVG：撑满、小字只写大小、没有「实际大小」；放大后有「适应窗口」', async t => {
  const ui = await tab(t, { name: 'a.svg', content: '<svg/>' });
  assert.equal(ui.blobs[0].type, 'image/svg+xml');
  await ui.load([24, 24]);
  assert.equal(ui.width(), 536);
  assert.equal(ui.meta(), '6 B');
  assert.equal(ui.button(), null);
  ui.tap(1000);
  ui.tap(1100);
  assert.equal(ui.width(), 1072);
  assert.equal(ui.button(), '适应窗口');
  ui.press();
  assert.equal(ui.width(), 536);
});

test('「实际大小」用不上时整个收起：没解好、小图和 SVG 适应着都没有，放大了才出现并亮着', async t => {
  for (const [name, natural] of [['a.png', [100, 80]], ['a.svg', [24, 24]]]) {
    const ui = await tab(t, { name });
    const shown = expected => {
      const [button] = ui.slot().children;
      assert.equal(button.getAttribute('aria-label'), '实际大小', name);
      assert.deepEqual([ui.slot().hidden, visible(button) ? button.getAttribute('aria-pressed') : null], [expected === null, expected], name);
    };
    shown(null); // 还没解好
    await ui.load(natural);
    shown(null);
    ui.tap(1000);
    ui.tap(1100);
    shown('true');
    ui.press();
    shown(null);
  }
});

test('「实际大小」的亮暗跟着倍数走：点图标、双击、捏合都一样；名字不变', async t => {
  const ui = await tab(t, { platform: 'ios' });
  await ui.load();
  const state = () => { const [button] = ui.slot().children; return [button.getAttribute('aria-label'), button.getAttribute('aria-pressed'), button.title]; };
  const FIT = ['实际大小', 'false', '实际大小'], BIGGER = ['实际大小', 'true', '适应窗口'];
  assert.deepEqual(state(), FIT);
  ui.press();
  assert.deepEqual(state(), BIGGER);
  ui.press();
  assert.deepEqual(state(), FIT);
  ui.tap(1000);
  ui.tap(1100);
  assert.deepEqual(state(), BIGGER);
  const gesture = (type, scale) => ui.stage().dispatch(type, { scale, clientX: 100, clientY: 100 });
  gesture('gesturestart', 1);
  gesture('gesturechange', 0.1);
  gesture('gestureend', 0.1);
  assert.deepEqual(state(), FIT);
});

test('换上新图之前先去掉旧图的 src', async t => {
  const ui = await tab(t);
  await ui.load();
  const old = ui.img(), stage = ui.stage(), replace = stage.replaceChildren.bind(stage);
  let atSwap;
  stage.replaceChildren = (...nodes) => { atSwap = old.getAttribute('src'); replace(...nodes); };
  await ui.reopen();
  assert.equal(old.getAttribute('src'), 'blob:1', '新的解好以前不动');
  await ui.load();
  assert.equal(atSwap, null);
});

test('窗口大小变了：适应着的重新适应，放大着的不动', async t => {
  const ui = await tab(t);
  await ui.load();
  ui.body().clientWidth = 360;
  ui.page.resize();
  assert.equal(ui.width(), 336);
  ui.press();
  ui.body().clientWidth = 560;
  ui.page.resize();
  assert.equal(ui.width(), 1000);
});

test('捏合按开始时的倍数乘，不小于适应；两指的 touchmove 拦掉，单指不拦', async t => {
  const ui = await tab(t, { platform: 'ios' });
  await ui.load();
  const gesture = (type, scale) => ui.stage().dispatch(type, { scale, clientX: 100, clientY: 100 });
  gesture('gesturestart', 1);
  gesture('gesturechange', 1.5);
  gesture('gesturechange', 2);
  assert.equal(ui.width(), 1072);
  gesture('gestureend', 2);
  gesture('gesturestart', 1);
  gesture('gesturechange', 0.1);
  assert.equal(ui.width(), 536);
  assert.equal(ui.button(), '实际大小');
  for (const [touches, blocked] of [[1, false], [2, true]]) {
    let prevented = false;
    ui.stage().dispatch('touchmove', { touches: Array(touches).fill({}), preventDefault: () => { prevented = true; } });
    assert.equal(prevented, blocked, `${touches} 指`);
  }
});

test('又打开一次：内容变了、大小没变也换新；新的解好以前旧图留着，倍数不变，换上以后释放旧的 blob:', async t => {
  const ui = await tab(t, { content: 'old' });
  await ui.load();
  const old = ui.img();
  ui.press();
  ui.server.files['a.png'] = 'new';
  await ui.reopen();
  assert.equal(await ui.blobs[1].text(), 'new');
  assert.equal(ui.img(), old);
  assert.equal(ui.meta(), '读取中…');
  assert.deepEqual(ui.revoked, []);
  await ui.load();
  assert.notEqual(ui.img(), old);
  assert.equal(ui.img().getAttribute('src'), 'blob:2');
  assert.equal(ui.width(), 1000);
  assert.equal(ui.button(), '适应窗口');
  assert.equal(ui.meta(), '1000 × 800 · 3 B');
  assert.deepEqual(ui.revoked, ['blob:1']);
});

test('又打开一次换了尺寸：适应着的按新图适应', async t => {
  const ui = await tab(t);
  await ui.load();
  await ui.reopen();
  await ui.load([2000, 800]);
  assert.equal(ui.width(), 536);
  assert.match(ui.meta(), /2000 × 800/);
});

test('读不到：和别的格式一样说原因、能重试；文件不在了说「文件已不存在」', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const serve = server.fetch;
  server.fetch = async (url, init = {}) => { if (init.method !== 'HEAD') throw new TypeError('Load failed'); return serve(url, init); };
  const ui = await tab(t, { server });
  assert.equal(ui.text(), '读不到这个文件没连上文件所在的电脑重试');
  server.fetch = serve;
  ui.retry();
  await flush();
  await ui.load();
  assert.equal(ui.width(), 536);
  const gone = await tab(t, { server: fileServer('a.png', {}) });
  assert.match(gone.text(), /^文件已不存在.*重试$/);
});

test('又打开一次读不到：旧图留着、写「更新失败」的原因，提示上的「重试」读到了换上；不在了换成「文件已不存在」并释放', async t => {
  const ui = await tab(t);
  await ui.load();
  const old = ui.img();
  ui.server.status['a.png'] = 403;
  await ui.reopen();
  assert.equal(ui.img(), old);
  assert.equal(ui.warning(), '更新失败：读取失败（HTTP 403）');
  assert.equal(ui.meta(), '1000 × 800 · 3 B', '小字还是显示着的那一张的');
  delete ui.server.status['a.png'];
  ui.page.preview.find(el => el.tagName === 'BUTTON' && el.textContent === '重试')[0].dispatch('click');
  await flush();
  await ui.load();
  assert.notEqual(ui.img(), old);
  assert.equal(ui.warning(), null);
  delete ui.server.files['a.png'];
  await ui.reopen();
  assert.match(ui.text(), /文件已不存在/);
  assert.equal(ui.img(), undefined);
  assert.equal(ui.button(), null);
  assert.deepEqual(ui.revoked, ['blob:1', 'blob:2']);
});

test('又打开一次整份读取失败：小字不停在「读取中…」', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const ui = await tab(t, { server });
  await ui.load();
  const serve = server.fetch;
  server.fetch = async (url, init = {}) => { if (init.method !== 'HEAD') throw new TypeError('Load failed'); return serve(url, init); };
  await ui.reopen();
  assert.equal(ui.warning(), '更新失败：没连上文件所在的电脑');
  assert.equal(ui.meta(), '1000 × 800 · 3 B');
});

test('第一次打开就读不到：小字收掉，不停在「读取中…」', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  server.status['a.png'] = 403;
  const ui = await tab(t, { server });
  assert.match(ui.text(), /读不到这个文件/);
  assert.equal(ui.meta(), '');
});

test('读到了、显示不出来：单独说、指向「内置预览」、能重试；换上来的新内容坏了也一样', async t => {
  const ui = await tab(t);
  await ui.load(BIG, 'error');
  assert.equal(ui.text(), UNSHOWN);
  assert.equal(ui.images[0].getAttribute('src'), null);
  assert.equal(ui.meta(), '', '说明页没有小字');
  assert.deepEqual(ui.revoked, ['blob:1']);
  ui.retry();
  await flush();
  await ui.load();
  assert.equal(ui.width(), 536);
  await ui.reopen();
  await ui.load(BIG, 'error');
  assert.equal(ui.text(), UNSHOWN);
  assert.equal(ui.button(), null);
  assert.deepEqual(ui.revoked.toSorted(), ['blob:1', 'blob:2', 'blob:3']);
  await ui.reopen(); // 停在说明上时又打开一次，读到好的就显示
  await ui.load();
  assert.equal(ui.width(), 536);
});

test('超过 64 MiB 的不读进内存，直接用地址；正好 64 MiB 还读', async t => {
  for (const [bytes, direct] of [[64 * 1024 * 1024, false], [64 * 1024 * 1024 + 1, true]]) {
    const server = fileServer('a.png', { 'a.png': 'PNG' });
    const serve = server.fetch;
    server.fetch = async (url, init = {}) => (init.method === 'HEAD' ? new Response(null, { headers: { 'content-length': String(bytes) } }) : serve(url, init));
    const ui = await tab(t, { server });
    assert.equal(ui.images[0].getAttribute('src'), direct ? OWN : 'blob:1');
    assert.equal(ui.server.requests.length, direct ? 0 : 1, '整份读取');
    assert.equal(ui.blobs.length, direct ? 0 : 1);
  }
});

// 大小报成超过 64 MiB：不读进内存，直接用地址。
function oversized() {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const serve = server.fetch;
  server.fetch = async (url, init = {}) => (init.method === 'HEAD' ? new Response(null, { headers: { 'content-length': String(65 * 1024 * 1024) } }) : serve(url, init));
  return server;
}

test('超过 64 MiB 的图还没出来又点开两次：接着等原来那次，不重问大小、不另起一张；出来以后那两次也算数', async t => {
  const ui = await tab(t, { server: oversized() });
  await ui.reopen(5);
  await ui.reopen(7);
  assert.equal(ui.images.length, 1);
  assert.equal(ui.inits.length, 1, '大小只问一次');
  assert.equal(ui.images[0].getAttribute('src'), OWN);
  await ui.load();
  assert.equal(ui.img(), ui.images[0]);
  assert.equal(ui.width(), 536);
  assert.equal(ui.saved().line, 7);
});

test('超过 64 MiB 的图显示着，又点开、还没好再点开：只另起一张，旧图一直带着 src，新的好了才换', async t => {
  const ui = await tab(t, { server: oversized() });
  await ui.load();
  const old = ui.img();
  await ui.reopen();
  await ui.reopen();
  assert.equal(ui.images.length, 2);
  assert.equal(ui.img(), old);
  assert.equal(old.getAttribute('src'), OWN);
  await ui.load();
  assert.equal(ui.img(), ui.images[1]);
  assert.equal(old.getAttribute('src'), null);
});

test('超过 64 MiB 的图显示出来以后再点开：重新读一次', async t => {
  const ui = await tab(t, { server: oversized() });
  await ui.load();
  await ui.reopen();
  assert.equal(ui.inits.length, 2);
  assert.equal(ui.images.length, 2);
  assert.equal(ui.images[1].getAttribute('src'), OWN);
});

test('超过 64 MiB 的图加载失败：说显示不出来；「重试」、再点开都重新读', async t => {
  const ui = await tab(t, { server: oversized() });
  await ui.load(BIG, 'error');
  assert.equal(ui.text(), UNSHOWN);
  ui.retry();
  await flush();
  assert.equal(ui.images.length, 2);
  await ui.load(BIG, 'error');
  await ui.reopen();
  assert.equal(ui.images.length, 3);
  assert.equal(ui.images[2].getAttribute('src'), OWN);
});

test('超过 64 MiB 的图还没出来、页面收掉：那张立刻没有 src', async t => {
  const ui = await tab(t, { server: oversized() });
  globalThis.window.emit({ type: 'pagehide' });
  assert.equal(ui.images[0].getAttribute('src'), null);
});

test('图显示着时又点开：旧图一直带着 src，直到新图换上', async t => {
  for (const [server, address] of [[undefined, 'blob:1'], [oversized(), OWN]]) {
    const ui = await tab(t, { server });
    await ui.load();
    const old = ui.img();
    await ui.reopen();
    assert.equal(old.getAttribute('src'), address);
    await ui.reopen(); // 上一张还没解好又点开
    assert.equal(old.getAttribute('src'), address);
    await ui.load();
    assert.notEqual(ui.img(), old);
    assert.equal(old.getAttribute('src'), null);
  }
});

// 整份读取扣着，返回按先后放行的函数。
function hold(server) {
  const serve = server.fetch, held = [], signals = [];
  server.fetch = async (url, init = {}) => {
    if (init.method !== 'HEAD') {
      signals.push(init.signal);
      await new Promise(go => held.push(go));
    }
    return serve(url, init);
  };
  return { held, signals };
}

test('旧的读取晚到不盖掉新的：停掉在途的那次，只摆新的', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const { held, signals } = hold(server);
  const ui = await tab(t, { server });
  await ui.reopen();
  assert.ok(signals[0].aborted);
  held[1]();
  await flush();
  await ui.load();
  const shown = ui.img();
  held[0]();
  await flush();
  assert.equal(ui.images.length, 1);
  assert.equal(ui.img(), shown);
  assert.equal(ui.blobs.length, 1);
});

test('又打开一次连大小都问不到：在途的读取同样停掉，晚到了不盖掉原地的说明', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const { held, signals } = hold(server);
  const ui = await tab(t, { server });
  server.status['a.png'] = 403;
  await ui.reopen();
  assert.ok(signals[0].aborted);
  delete server.status['a.png'];
  held[0]();
  await flush();
  assert.equal(ui.images.length, 0);
  assert.match(ui.text(), /读不到这个文件/);
});

test('旧的那张图晚解出来也不摆上，它的 blob: 已经释放', async t => {
  const ui = await tab(t);
  await ui.reopen();
  assert.deepEqual(ui.revoked, ['blob:1']);
  assert.equal(ui.images[0].getAttribute('src'), null, '不等它解出来');
  await ui.load();
  const shown = ui.img();
  await ui.load(BIG, 'load', ui.images[0]);
  assert.equal(ui.images[0].getAttribute('src'), null);
  assert.equal(ui.img(), shown);
  assert.equal(shown.getAttribute('src'), 'blob:2');
});

test('页面收掉：停掉在途的读取，释放 blob:，图的 src 去掉', async t => {
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  const { signals } = hold(server);
  await tab(t, { server });
  globalThis.window.emit({ type: 'pagehide' });
  assert.ok(signals[0].aborted);
  for (const loaded of [false, true]) {
    const ui = await tab(t);
    if (loaded) await ui.load();
    globalThis.window.emit({ type: 'pagehide' });
    assert.deepEqual(ui.revoked, ['blob:1'], loaded ? '显示着' : '还在解');
    assert.equal(ui.images[0].getAttribute('src'), null, loaded ? '显示着' : '还在解');
    if (!loaded) await ui.load(); // 作废的那张这时才解出来
    assert.equal(ui.images[0].getAttribute('src'), null, loaded ? '显示着' : '还在解');
  }
});

// 整张一种颜色、大半透明的假画布。
function canvas(color, calls = []) {
  return () => ({
    drawImage: (...args) => calls.push(args),
    getImageData: (_x, _y, width, height) => {
      if (color === null) throw new Error('SecurityError');
      return { data: new Uint8ClampedArray(Array.from({ length: width * height }, (_, i) => (i % 2 ? [...color, 255] : [0, 0, 0, 0])).flat()) };
    },
  });
}

test('垫底：按图上的颜色给类名，取样最长边 128 以内；读不到颜色照样显示、不垫；jpg、bmp 和走地址的大图不看', async t => {
  for (const [color, expected] of [[[0, 0, 0], 'ink-dark'], [[255, 255, 255], 'ink-light'], [[128, 128, 128], ''], [null, '']]) {
    const ui = await tab(t);
    const calls = [];
    globalThis.fakeCanvas = canvas(color, calls);
    await ui.load();
    assert.equal(ui.img().className, expected);
    assert.deepEqual(calls[0].slice(1), [0, 0, 128, 102]);
  }
  for (const name of ['a.jpg', 'a.jpeg', 'a.bmp']) {
    const ui = await tab(t, { name });
    globalThis.fakeCanvas = () => assert.fail('不该取样');
    await ui.load();
    assert.equal(ui.img().className, '');
  }
  const server = fileServer('a.png', { 'a.png': 'PNG' });
  server.fetch = async () => new Response(null, { headers: { 'content-length': String(65 * 1024 * 1024) } });
  const big = await tab(t, { server });
  globalThis.fakeCanvas = () => assert.fail('不该取样');
  await big.load();
  assert.equal(big.img().className, '');
});
