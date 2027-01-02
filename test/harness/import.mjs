// 开发用：真实 Chrome（不是 WKWebView）验收导入文件（设计 docs/design/phase-9.md 第 2、3 节）。
// 起 server.mjs（假 window.coda 接真实模块和临时目录），经真实鼠标点菜单弹出选文件框、选文件、传完，核对列表和磁盘上的内容；
// Mac 和 iPhone 两种样子下给进度条的每种状态截图，量：进度那一行不盖住任何一种画面、最后一行滚得到它上面、iPhone 让开安全区、
// 很窄的侧栏里按钮不被挤掉、短提示在它上面、属性页的样子没变。最后量一次页面里 SHA-256 的速度。
// 截图放在系统临时目录（不删），路径最后打印。
// 用法：node test/harness/import.mjs [Chrome 的路径]（也认 CHROME_PATH）；任何一条不符，退出码非 0。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const chromePath = [process.argv[2], process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium']
  .filter(Boolean).find(path => existsSync(path));
if (!chromePath) {
  console.error('找不到可用的 Chrome / Chromium，可传路径参数或设置 CHROME_PATH');
  process.exit(1);
}

const STARTUP_MS = 60000, CALL_MS = 30000, WAIT_MS = 30000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const within = (promise, ms, what) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}超时（${ms / 1000} 秒）`)), ms); })]).finally(() => clearTimeout(timer)); };
const check = (name, detail) => console.log(`✔ ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
const sha = data => createHash('sha256').update(data).digest('hex');

const base = await mkdtemp(join(tmpdir(), 'rm-import-'));
const shots = await mkdtemp(join(tmpdir(), 'rm-import-shots-'));
const project = join(base, 'demo-project'), sources = join(base, 'sources'), profile = join(base, 'profile');
const LONG = 'a-very-long-file-name-that-cannot-possibly-fit-in-a-narrow-sidebar-report.pdf';
const DUPLICATES = Array.from({ length: 6 }, (_, i) => `dup${i + 1}.txt`);
const REPORT = randomBytes(3 * 1024 * 1024 + 123); // 四片
const source = name => join(sources, name);

const children = [];
let ws = null, exitCode = 1;
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  if (await Promise.race([exited.then(() => true), wait(3000).then(() => false)])) return;
  child.kill('SIGKILL');
  await exited;
}

let seq = 0;
const waiting = new Map(), events = new Map();
const send = (method, params = {}) => within(new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
}), CALL_MS, `CDP ${method}`);
const event = method => new Promise(resolve => events.set(method, resolve));
const evaluate = async expression => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(`页面脚本出错：${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result.value;
};
const until = async (expression, what) => {
  const deadline = Date.now() + WAIT_MS;
  while (!await evaluate(expression)) {
    if (Date.now() >= deadline) throw new Error(`等不到：${what}；页面现在：${JSON.stringify(await evaluate(`document.body.innerText.slice(0, 300)`))}`);
    await wait(50);
  }
};
const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const settled = async () => { await evaluate('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)'); await frames(); };
const shoot = async name => { await settled(); await wait(250); await writeFile(join(shots, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };

// ---- 页面里的开关：字节请求和取消可以扣住、断网、回磁盘满 ----
// 页面里 30 秒以上的超时（消息、发片、done）在这里不走：扣住多久由脚本定，机器忙时不和它们赛跑（超时本身由单元测试管）。
const GATE = `(() => {
  const timeout = window.setTimeout.bind(window);
  window.setTimeout = (run, ms, ...args) => ms >= 30000 ? 0 : timeout(run, ms, ...args);
  const gate = window.__gate = { mode: 'pass', holdCancel: false, waiting: [] }, realFetch = window.fetch, post = coda.postMessage;
  window.__errors = [];
  addEventListener('error', e => __errors.push(String(e.message)));
  addEventListener('unhandledrejection', e => __errors.push(String(e.reason?.stack ?? e.reason)));
  window.fetch = (input, init) => {
    const url = String(input.url ?? input);
    if (!url.includes('service/import/')) return realFetch(input, init);
    // 断网：第一个请求失败，之后的扣住，「正在重试」一直挂着。
    if (gate.mode === 'offline') { gate.mode = 'held'; return Promise.reject(new TypeError('offline')); }
    if (gate.mode === 'nospace') return Promise.resolve(new Response(JSON.stringify({ by: 'import', error: { code: 'no_space', message: '磁盘满了' } }), { status: 507 }));
    // 扣住。hold 放过第一片，进度停在中间。
    if (gate.mode === 'held' || (gate.mode === 'hold' && !/[?&]at=0(&|$)/.test(url))) return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      gate.waiting.push(() => { if (!init.signal.aborted) resolve(realFetch(input, init)); }); // 取消掐掉的不再发
    });
    return realFetch(input, init);
  };
  coda.postMessage = message => (gate.holdCancel && message.type === 'import_cancel' ? (gate.waiting.push(() => post(message)), Promise.resolve()) : post(message));
})()`;
const gate = mode => evaluate(`__gate.mode = '${mode}'`);
const release = () => evaluate(`(__gate.mode = 'pass', __gate.holdCancel = false, __gate.waiting.splice(0).forEach(go => go()), true)`);

const SIZES = { mac: [280, 640, '0,0,0,0'], ios: [390, 760, '0,0,34,0'] };
let serverUrl = null, safeBottom = 0, platform = 'mac';
const viewport = async (width, height) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: platform === 'ios' });
  await until(`innerWidth === ${width} && innerHeight === ${height}`, '视口');
  await frames();
};
async function open(which) {
  platform = which;
  const [width, height, safe] = SIZES[which];
  safeBottom = Number(safe.split(',')[2]);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: which === 'ios' });
  await send('Page.navigate', { url: `${serverUrl}view/index.html` });
  await until(`location.search === '' && document.readyState !== 'loading' && typeof coda !== 'undefined'`, '空白页');
  await evaluate('coda.setState = () => {}; sessionStorage.clear()');
  await send('Page.navigate', { url: `${serverUrl}view/index.html?platform=${which}&theme=${which === 'ios' ? 'dark' : 'light'}&safe=${safe}` });
  await until(`location.search.includes('platform=${which}') && document.querySelector('#tree .row.entry') !== null`, '目录树');
  await evaluate(GATE);
}

// ---- 操作 ----
const rect = expression => evaluate(`(() => { const r = (${expression}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; })()`);
const mouse = async (expression, button = 'left') => {
  const { x, y } = await rect(expression);
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: 1 });
};
const more = `document.querySelector('.searchbar [aria-label="更多"]')`;
const menuItem = label => `[...document.querySelectorAll('#menu button, #submenu button')].find(b => b.textContent === ${JSON.stringify(label)} && b.getClientRects().length)`;
const row = name => `[...document.querySelectorAll('#tree .row.entry')].find(r => r.querySelector('.name').textContent === ${JSON.stringify(name)})`;
const hasRow = name => `Boolean(${row(name)})`;
// 目录树只画看得见的一段：先回到顶部，要点的行在最前面几条里。
const toTop = () => evaluate(`(() => { const el = document.getElementById('tree'); el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); })()`);
async function menuOn(name) {
  await toTop();
  await frames();
  await evaluate(`(${row(name)}).scrollIntoView({ block: 'nearest' })`);
  await frames();
  if (platform === 'mac') await mouse(row(name), 'right');
  else await evaluate(`(async () => {
    const node = ${row(name)}, r = node.getBoundingClientRect(), at = { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: r.left + 20, clientY: r.top + r.height / 2 };
    node.dispatchEvent(new PointerEvent('pointerdown', at));
    await new Promise(resolve => setTimeout(resolve, 700));
    node.dispatchEvent(new PointerEvent('pointerup', at));
  })()`);
  await until(`!document.getElementById('menu').hidden`, '行菜单');
  await settled();
}
// 点开菜单里的导入项（真的鼠标事件：选文件框要有用户的点击才弹得出来），在弹出的框里选好。
async function choose(label, names) {
  await until(`Boolean(${menuItem(label)})`, label);
  await settled();
  const opened = event('Page.fileChooserOpened');
  await mouse(menuItem(label));
  const { backendNodeId, mode } = await within(opened, WAIT_MS, '选文件框');
  assert.equal(mode, 'selectMultiple');
  await send('DOM.setFileInputFiles', { backendNodeId, files: names.map(source) });
}
// 开菜单之前先画完：进度条收掉后，滚到底的面板会补一个滚动事件，菜单开在它前面会被关掉。
const importFiles = async names => { await frames(); await mouse(more); await choose('导入文件…', names); };
const importInto = async (folder, names) => { await frames(); await menuOn(folder); await choose('导入到这里…', names); };

const barShown = `!document.getElementById('importbar').hidden`;
const barText = `document.getElementById('importbar').innerText`;
const barButton = label => `[...document.querySelectorAll('#importbar button')].find(b => b.textContent === ${JSON.stringify(label)} && !b.hidden)`;
const barSays = (text, what) => until(`${barShown} && ${barText}.includes(${JSON.stringify(text)})`, what);
const barGone = () => until(`document.getElementById('importbar').hidden`, '进度收掉');

// 进度那一行自己占一行：在画面下面、贴着底，安全区由它让，按钮和字都在视口里。
async function layout(what) {
  await settled();
  const facts = await evaluate(`(() => {
    const box = n => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height }; };
    const bar = document.getElementById('importbar');
    const inside = [...bar.querySelectorAll('button, .imtitle, .imdetail, .improgress, .imlines')].filter(n => n.getClientRects().length);
    return { bar: box(bar), stage: box(document.getElementById('stage')), w: innerWidth, h: innerHeight, scrollWidth: document.documentElement.scrollWidth,
      buttons: [...bar.querySelectorAll('button')].filter(n => n.getClientRects().length).map(n => ({ ...box(n), text: n.textContent, clipped: n.scrollWidth > n.clientWidth })), inside: inside.map(box) };
  })()`);
  const detail = `${what} ${JSON.stringify(facts)}`;
  assert.ok(facts.stage.bottom <= facts.bar.top + 0.5, `进度那一行不盖住画面：${detail}`);
  assert.ok(Math.abs(facts.bar.bottom - facts.h) < 0.5, `贴着底：${detail}`);
  assert.ok(facts.scrollWidth <= facts.w, `没有横向溢出：${detail}`);
  assert.ok(facts.buttons.length > 0, detail);
  for (const button of facts.buttons) {
    assert.ok(button.left >= 0 && button.right <= facts.w + 0.5 && !button.clipped, `按钮不被挤掉：${detail}`);
    if (platform === 'ios') assert.ok(button.height >= 44, `iPhone 的按钮至少 44 点：${detail}`);
  }
  for (const part of facts.inside) assert.ok(part.bottom <= facts.h - safeBottom + 0.5 && part.left >= 0 && part.right <= facts.w + 0.5, `让开安全区、不出视口：${detail}`);
  return facts;
}
// 滚到底：最后一个条目在进度那一行上面。
async function lastAbove(scroller, items, what) {
  await evaluate(`(() => { const el = document.querySelector('${scroller}'); el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); })()`);
  await frames();
  await evaluate(`(() => { const el = document.querySelector('${scroller}'); el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); })()`);
  await frames();
  const { last, bar } = await evaluate(`({ last: [...document.querySelectorAll('${items}')].map(n => n.getBoundingClientRect().bottom).reduce((a, b) => Math.max(a, b), 0), bar: document.getElementById('importbar').getBoundingClientRect().top })`);
  assert.ok(last > 0 && last <= bar + 0.5, `${what}：最后一行滚得到进度上面（${last} <= ${bar}）`);
}
// 短提示：没有进度时在原来的位置（视口底部上方 8 点加安全区），有进度时在它上面。
// 写上、量、收回在一次调用里：前一条提示的自动收起插不进来。
const hintBox = () => evaluate(`(() => {
  const el = Object.assign(document.getElementById('hint'), { textContent: '打不开链接：文件不存在', hidden: false }), r = el.getBoundingClientRect();
  el.hidden = true;
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, w: innerWidth, h: innerHeight };
})()`);

// 退回上一层：Mac 点头部的返回，iPhone 走系统返回。
const goBack = async layer => {
  await evaluate(platform === 'mac' ? `document.querySelector('${layer} [aria-label="返回"]').click()` : `window.postMessage({ harness: 'back' }, '*')`);
  await until(`!document.getElementById('browse').classList.contains('off') && document.querySelector('${layer}').classList.contains('off')`, '退回浏览区');
  await settled();
};
const view = async label => {
  await evaluate(`${more}.click()`);
  await evaluate(`(${menuItem('显示')}).click()`);
  await evaluate(`(${menuItem(label)}).click()`);
};
const search = text => evaluate(`(() => { const input = document.querySelector('.searchbar input'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
// 属性页两列（iPhone 上下排）的样子不受进度条影响。
async function infoStyle() {
  const style = await evaluate(`(() => { const s = getComputedStyle(document.querySelector('#info .irow')); return [s.display, s.flexDirection, s.rowGap, s.columnGap, s.paddingTop, s.paddingLeft]; })()`);
  assert.deepEqual(style, platform === 'ios' ? ['flex', 'column', '0px', '0px', '8px', '4px'] : ['flex', 'row', '12px', '12px', '5px', '0px'], '属性页的样子和原来一样');
}
// 用真的鼠标事件打开：Mac 双击，iPhone 轻点（长按之后的第一下要有自己的按下，不然被手势吞掉）。
const openRow = async name => {
  await evaluate(`(${row(name)}).scrollIntoView({ block: 'center' })`);
  await frames();
  const { x, y } = await rect(row(name));
  for (const clickCount of platform === 'mac' ? [1, 2] : [1]) for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
};

async function flow(which) {
  await open(which);
  const tag = which;

  // 短提示原来的位置。
  const plain = await hintBox();
  assert.ok(Math.abs(plain.bottom - (plain.h - 8 - safeBottom)) < 0.5 && Math.abs(plain.left - 8) < 0.5, `没有进度时短提示在原位：${JSON.stringify(plain)}`);

  // 从「⋯」导入到最外层：传完列表里就有，磁盘上一字不差。
  const name = `${tag}-report.bin`;
  await writeFile(source(name), REPORT);
  await importFiles([name]);
  await until(hasRow(name), '列表里出现');
  assert.equal(sha(await readFile(join(project, name))), sha(REPORT));
  await until(`document.getElementById('hint').textContent === ${JSON.stringify(`已导入 ${name}`)}`, '已导入');
  await barGone();
  check(`${tag}：点「⋯ › 导入文件…」弹出选文件框，传完列表里出现，内容一致`);

  // 文件夹的「导入到这里…」：重名加序号，结果留着。
  await importInto('dir', [DUPLICATES[0]]);
  await barSays('改名为 dup1', '改名的结果');
  assert.equal(await readFile(join(project, 'dir', 'dup1.txt'), 'utf8'), '原有的\n', '已有的文件没变');
  assert.equal(await readFile(join(project, 'dir', which === 'mac' ? 'dup1 2.txt' : 'dup1 3.txt'), 'utf8'), 'new dup1.txt\n');
  await evaluate(`(${barButton('好')}).click()`);
  await barGone();
  check(`${tag}：「导入到这里…」放进那个文件夹，重名加序号、不覆盖`);

  // 在传。
  const long = `${tag}-${LONG}`;
  await writeFile(source(long), REPORT);
  await gate('hold');
  await importFiles([long]);
  await barSays('正在导入', '进度条');
  await until(`document.querySelector('.improgress').getAttribute('aria-valuenow') === '33'`, '第一片');
  assert.equal(await evaluate(`document.querySelector('.improgress').getAttribute('role')`), 'progressbar');
  await layout('在传');
  const hint = await hintBox(), bar = await rect(`document.getElementById('importbar')`);
  assert.ok(hint.bottom <= bar.top - 7.5 && hint.height > 0, `短提示在进度上面：${JSON.stringify([hint, bar])}`);
  await shoot(`${tag}-1-progress`);
  await lastAbove('#tree', '#tree .row', '列表');

  // 换别的画面：进度那一行一直在自己的位置。
  await view('图标');
  await until(`document.querySelectorAll('#grid .cell').length > 0`, '图标视图');
  await layout('图标视图');
  await lastAbove('#grid .gbody', '#grid .cell', '图标视图');
  await view('列表');
  await search('zz-0');
  await until(`document.querySelectorAll('#search .row.entry').length > 10`, '搜索结果');
  await layout('搜索结果');
  await lastAbove('.shits', '.shits .row', '搜索结果');
  await shoot(`${tag}-2-search`);
  await search('');
  await toTop();
  await frames();
  await openRow('000-notes.txt');
  await until(`Boolean(document.querySelector('#preview .text'))`, '预览');
  await layout('预览');
  await lastAbove('#preview .pbody', '#preview .text', '预览');
  await shoot(`${tag}-3-preview`);
  await goBack('#preview');
  await menuOn('000-notes.txt');
  await evaluate(`(${menuItem('属性')}).click()`);
  await until(`document.querySelectorAll('#info .irow').length > 0`, '属性页');
  await layout('属性页');
  await infoStyle();
  await lastAbove('#info .pbody', '#info .irow', '属性页');
  await shoot(`${tag}-4-info`);
  await goBack('#info');

  // 放开：传完收掉。
  await release();
  await until(`document.getElementById('hint').textContent === ${JSON.stringify(`已导入 ${long}`)}`, '放开后传完');
  await barGone();
  assert.equal(sha(await readFile(join(project, long))), sha(REPORT));
  check(`${tag}：进度那一行在列表、图标、搜索结果、预览、属性页下面各占一行，短提示在它上面，属性页样子没变`);

  // 连不上：自动重试中；网好了接着传完。
  await writeFile(source(`${tag}-offline.bin`), REPORT);
  await gate('offline');
  await importFiles([`${tag}-offline.bin`]);
  await barSays('连不上，正在重试…', '重试中');
  await layout('重试中');
  await shoot(`${tag}-5-retrying`);
  await release();
  await barGone();
  assert.equal(sha(await readFile(join(project, `${tag}-offline.bin`))), sha(REPORT));

  // 停住：写原因，「重试」接着做。
  await writeFile(source(`${tag}-full.bin`), REPORT);
  await gate('nospace');
  await importFiles([`${tag}-full.bin`]);
  await barSays('磁盘满了', '停住');
  await layout('停住');
  await shoot(`${tag}-6-stopped`);
  await gate('pass');
  await evaluate(`(${barButton('重试')}).click()`);
  await barGone();
  assert.equal(sha(await readFile(join(project, `${tag}-full.bin`))), sha(REPORT));

  // 取消：等模块回答时写「正在取消…」，听到以后才报数。
  await writeFile(source(`${tag}-cancel.bin`), REPORT);
  await gate('hold');
  await importFiles([`${tag}-cancel.bin`]);
  await barSays('正在导入', '进度条');
  await evaluate('__gate.holdCancel = true');
  await evaluate(`(${barButton('取消')}).click()`);
  await barSays('正在取消…', '取消中');
  assert.ok(await evaluate(`![...document.querySelectorAll('#importbar button')].some(b => !b.hidden) && !${hasRow(`${tag}-cancel.bin`)}`), '取消中没有按钮');
  await shoot(`${tag}-7-cancelling`);
  await release();
  await barGone();
  await until(`document.getElementById('hint').textContent === '已取消'`, '已取消');
  await assert.rejects(readFile(join(project, `${tag}-cancel.bin`)), { code: 'ENOENT' });
  check(`${tag}：重试中、停住后手动重试、取消`);

  // 很窄的侧栏：长文件名省略，按钮还在。
  const [width, height] = SIZES[which];
  await writeFile(source(`${tag}-narrow-${LONG}`), REPORT);
  await gate('hold');
  await importFiles([`${tag}-narrow-${LONG}`]);
  await barSays('正在导入', '进度条');
  for (const narrow of which === 'mac' ? [200, 150] : [320]) {
    await viewport(narrow, height);
    await layout(`宽 ${narrow}`);
    assert.ok(await evaluate(`(() => { const n = document.querySelector('.imname'); return n.scrollWidth > n.clientWidth; })()`), `长文件名省略（宽 ${narrow}）`);
    await shoot(`${tag}-8-narrow-${narrow}`);
  }
  await viewport(width, height);
  await release();
  await barGone();

  // 有改名、有超上限的：逐条写，超过 5 条在里面滚动，「好」收掉。
  await importInto('dir', ['big.mov', ...DUPLICATES]);
  await barSays('超过 256 MiB，没有导入', '结果');
  await until(`document.querySelectorAll('.imlines p').length === 7`, '七条结果');
  const facts = await layout('结果');
  const lines = await evaluate(`(() => { const el = document.querySelector('.imlines'); return { client: el.clientHeight, scroll: el.scrollHeight }; })()`);
  assert.ok(lines.scroll > lines.client && facts.bar.height < height / 2, `结果在里面滚动：${JSON.stringify(lines)}`);
  await evaluate(`document.getElementById('tree').scrollTop = 0`);
  await shoot(`${tag}-9-results`);
  await lastAbove('#tree', '#tree .row', '结果留着时的列表');
  await evaluate(`(${barButton('好')}).click()`);
  await barGone();
  check(`${tag}：很窄的侧栏、逐条的结果`);
  assert.deepEqual(await evaluate('__errors'), [], `${tag}：页面没有报错`);
}

// 页面里 SHA-256 的速度（48 MiB）：按 1 MiB 一段喂（含让出主线程），另量一遍不让出的纯计算。
async function speed() {
  const MIB = 48;
  const result = await evaluate(`(async () => {
    const { createSha256 } = await import('/view/sha256.mjs');
    const piece = new Uint8Array(1024 * 1024);
    for (let i = 0; i < piece.length; i++) piece[i] = i * 31 + (i >> 10);
    const run = async options => { const hash = createSha256(options), from = performance.now(); for (let i = 0; i < ${MIB}; i++) await hash.update(piece); return { hex: hash.hex(), ms: performance.now() - from }; };
    return { yielding: await run(), pure: await run({ pause: async () => {} }) };
  })()`);
  const piece = Buffer.from(Uint8Array.from({ length: 1024 * 1024 }, (_, i) => i * 31 + (i >> 10)));
  const expected = createHash('sha256');
  for (let i = 0; i < MIB; i++) expected.update(piece);
  const digest = expected.digest('hex');
  assert.equal(result.yielding.hex, digest);
  assert.equal(result.pure.hex, digest);
  check(`SHA-256：${MIB} MiB 结果和 Node 一样`, { '含让出 MiB/s': Math.round(MIB * 1000 / result.yielding.ms), '纯计算 MiB/s': Math.round(MIB * 1000 / result.pure.ms) });
}

try {
  await mkdir(join(project, 'dir'), { recursive: true });
  await mkdir(sources);
  await Promise.all([
    writeFile(join(project, '000-notes.txt'), Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'),
    ...Array.from({ length: 60 }, (_, i) => writeFile(join(project, `zz-${String(i).padStart(3, '0')}.txt`), 'x\n')),
    ...DUPLICATES.map(name => writeFile(join(project, 'dir', name), '原有的\n')),
    ...DUPLICATES.map(name => writeFile(source(name), `new ${name}\n`)),
    writeFile(source('big.mov'), ''),
  ]);
  await truncate(source('big.mov'), 256 * 1024 * 1024 + 1); // 稀疏文件，只有大小，不占磁盘

  const server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url)), project], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(server);
  serverUrl = await within(new Promise((resolve, reject) => {
    server.once('exit', code => reject(new Error(`harness 服务提前退出（${code}）`)));
    server.stdout.on('data', data => { const m = /http:\/\/\S+/.exec(String(data)); if (m) resolve(m[0]); });
  }), STARTUP_MS, 'harness 服务启动');

  const chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(chrome);
  const wsUrl = await within(new Promise((resolve, reject) => {
    let stderr = '';
    chrome.stderr.on('data', chunk => { stderr += chunk; const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr); if (m) resolve(m[1]); });
    chrome.once('exit', code => reject(new Error(`Chrome 提前退出（${code}）：${stderr.slice(-400)}`)));
  }), STARTUP_MS, 'Chrome 启动');
  const listUrl = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const target = await within((async () => { for (;;) { const page = (await (await fetch(listUrl)).json()).find(x => x.type === 'page'); if (page) return page; await wait(100); } })(), STARTUP_MS, '找页面目标');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('message', message => {
    const m = JSON.parse(message.data);
    if (m.method) { events.get(m.method)?.(m.params); events.delete(m.method); return; }
    const entry = waiting.get(m.id);
    if (!entry) return;
    waiting.delete(m.id);
    if (m.error) entry.reject(new Error(`CDP ${m.error.message}`)); else entry.resolve(m.result);
  });
  await within(new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('CDP 连接失败'))); }), STARTUP_MS, 'CDP 连接');
  await send('Page.enable');
  await send('DOM.enable');
  await send('Page.setInterceptFileChooserDialog', { enabled: true });

  for (const which of ['mac', 'ios']) await flow(which);
  await speed();
  console.log(`截图：${shots}`);
  exitCode = 0;
} catch (error) {
  console.error(error);
  console.error(`截图：${shots}`);
} finally {
  ws?.close();
  await Promise.all(children.map(stop));
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(exitCode);
