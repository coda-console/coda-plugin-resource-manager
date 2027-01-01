// 开发用：真实 Chrome（不是 WKWebView）验收 Coda 标签里那一页（view/tab.html，设计 docs/design/phase-5.md 第 3、4、7 节）。
// 自己起一个 HTTP 服务模仿 Coda 给的文件地址（GET、HEAD、单段 Range，空文件回 416，带查询参数回 404，没有修改时间，每次加载换一个地址）和页面里的 window.coda。
// 看代码、大文本、Markdown、HTML、视频、音频、3D：行号真的滚到位、重新加载后回到原处、Mac 上的视频从内存或地址播、链接的三种结果；
// 网页（docs/design/phase-6.md 第 5 节）：假的 coda.embed 把地址指到另一个端口上的服务（来源不同，和真的一样）：脚本跑了、旁边的样式和图片到了、框占满、看法记得住、没写底色的按声明垫底。
// 图片（第 6 节）：整张在窗口里、放大时那一点不动、四角到得了、换新时不闪、透明图垫底。捏合的 gesture* 事件 Chrome 没有，这里自己派发同名事件。
// 没有头部（docs/design/phase-8.md 第 3 节）：内容贴着页面顶、图标的尺寸和离边、几样浮着的东西两两不相交、滚到底的最后一行在图标上面、空白处点得到下面。
// 再按 Mac（宽 560）和 iPhone（宽 390）、深浅色各截一张图，放在系统临时目录（不删）。
// 用法：node test/harness/tab.mjs [Chrome 的路径]（也认 CHROME_PATH）；任何一条不符，退出码非 0。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { buildSkinnedAnimatedGlb } from '../support/glb.mjs';

const CHROME_CANDIDATES = [
  process.argv[2],
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find(p => existsSync(p));
if (!chromePath) {
  console.error('找不到可用的 Chrome / Chromium，可传路径参数或设置 CHROME_PATH');
  process.exit(1);
}

const STARTUP_MS = 30000, CALL_MS = 20000, WAIT_MS = 20000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const within = (promise, ms, what) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}超时（${ms / 1000} 秒）`)), ms); })]).finally(() => clearTimeout(timer)); };

// ---- 文件 ----

// pixel(x, y) 回 3 个（RGB）或 4 个（RGBA）分量。
function encodePng(width, height, channels, pixel) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set(pixel(x, y), y * (width * channels + 1) + 1 + x * channels);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// 纯色带条纹的 PNG，够高，好让图片下面的位置在它加载前后不一样。
const png = (width, height) => encodePng(width, height, 3, (_x, y) => (y % 40 < 20 ? [90, 140, 220] : [240, 180, 80]));
// 像照片的不透明图：天、山、地，带格线，放大后看得出滚到了哪。
const photo = (width, height) => encodePng(width, height, 3, (x, y) => {
  if (x % 100 < 3 || y % 100 < 3) return [255, 255, 255];
  const hill = height * (0.55 + 0.15 * Math.sin(x / width * 9));
  return y > hill ? [60, 110 + (x % 200) / 4, 70] : [90 + y / height * 140, 150 + y / height * 80, 230];
});
// 透明底上的一个圆环加一横。
const glyph = color => encodePng(256, 256, 4, (x, y) => {
  const d = Math.hypot(x - 128, y - 128);
  return (d > 80 && d < 112) || (Math.abs(y - 128) < 14 && Math.abs(x - 128) < 80) ? [...color, 255] : [0, 0, 0, 0];
});
const svg = (body, attributes = 'viewBox="0 0 24 24"') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`);

const CUBE = [
  'mtllib ../mat/cube.mtl', 'usemtl red',
  ...[[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]].map(v => `v ${v.join(' ')}`),
  'f 1 4 3 2', 'f 5 6 7 8', 'f 1 2 6 5', 'f 2 3 7 6', 'f 3 4 8 7', 'f 4 1 5 8', '',
].join('\n');
const video = await readFile(path.join(repoRoot, 'test/fixtures/tab-video.webm'));
// 3 秒的静音 WAV：8 kHz、单声道、8 位。
function wav(seconds) {
  const data = Buffer.alloc(8000 * seconds, 128), head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const CODE = Array.from({ length: 300 }, (_, i) => `export const value${i + 1} = ${i + 1}; // 第 ${i + 1} 行`).join('\n');
const files = {
  'src/app.js': Buffer.from(CODE),
  'docs/readme.md': Buffer.from([
    '# 说明', '', '![示意图](../shot.png)', '', '看 [隔壁](other.md#L3)，和 [上级的清单](../list%20%231.txt)。', '',
    '```js', 'const answer = 42;', '```', '',
    ...Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 段：这一段的文字足够长，在窄屏里会折成两行，让每一段都有自己的高度。\n`),
  ].join('\n')),
  'shot.png': png(320, 200),
  'list #1.txt': Buffer.from('清单\n'),
  'page.html': Buffer.from('<!doctype html>\n<title>示例页</title>\n<h1>示例页</h1>\n<p>一段说明文字，带 <strong>加粗</strong> 和 <a href="src/app.js#L10">隔壁的链接</a>。</p>\n<ul>\n<li>第一项</li>\n<li>第二项</li>\n</ul>\n<table><tr><th>名字</th><th>值</th></tr><tr><td>甲</td><td>1</td></tr></table>\n'),
  'clip.webm': video,
  'tone.wav': wav(3),
  'slow.webm': video,
  'model/cube.obj': Buffer.from(CUBE),
  'mat/cube.mtl': Buffer.from('newmtl red\nKd 0.8 0.25 0.2\n'),
  'big.log': Buffer.from(Array.from({ length: 30000 }, (_, i) => `${String(i + 1).padStart(6, '0')} 一行日志，内容内容内容内容内容内容`).join('\n')),
  'empty.txt': Buffer.alloc(0),
  // 一行很长（横向滚得很远），末尾有一行「行太长，不高亮」。
  'src/wide.js': Buffer.from(`const a = '${'x'.repeat(20000)}';\n`),
  // 带 UV、两段动画（第二段名字很长）的蒙皮模型。
  'model/rig.glb': rig(['moveTip', '名字特别特别长的一段动画'.repeat(6)]),
  // 几张高图在前、字不多：图片没到时页面短得多。
  'docs/tall.md': Buffer.from([...Array(4).fill('![高图](../tall.png)\n'), ...Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：这一段的文字足够长，在窄屏里会折成两行，让每一段都有自己的高度。\n`)].join('\n')),
  'tall.png': png(320, 600),
  // 照原样显示的样例网页：一张写了底色、带旁边的样式脚本图片，一张没写底色。脚本把看到的东西用 postMessage 报出来。
  'web/site.html': Buffer.from([
    '<!doctype html>', '<meta charset="utf-8">', '<title>示例站点</title>', '<link rel="stylesheet" href="site.css">',
    '<h1>示例站点</h1>', '<p id="note">脚本没跑</p>', '<img src="pic.png" alt="示意图">', '<p><a href="#end">到末尾</a></p>',
    '<div style="height: 1500px"></div>', '<p id="end">末尾</p>', '<script src="site.js"></script>', '',
  ].join('\n')),
  'web/site.css': Buffer.from('body { margin: 16px; background: #fdf6e3; color: #333; font: 16px sans-serif }\nh1 { color: rgb(10, 108, 255) }\nimg { max-width: 100% }\n'),
  'web/site.js': Buffer.from(`addEventListener('load', () => {
    document.getElementById('note').textContent = '脚本跑了';
    parent.postMessage({ ran: true, color: getComputedStyle(document.querySelector('h1')).color, image: document.querySelector('img').naturalWidth }, '*');
  });`),
  'web/pic.png': png(320, 200),
  'web/plain.html': Buffer.from('<!doctype html>\n<meta charset="utf-8">\n<h1>没写底色的网页</h1>\n<p>一段黑色的文字。</p>\n<script>addEventListener("load", () => parent.postMessage({ ran: true }, "*"))</script>\n'),
  // 另两张没写底色的：声明支持深浅两种、只声明深色。
  'web/both.html': Buffer.from('<!doctype html>\n<meta charset="utf-8">\n<meta name="color-scheme" content="light dark">\n<h1>深浅都行的网页</h1>\n<script>addEventListener("load", () => parent.postMessage({ ran: true }, "*"))</script>\n'),
  'web/dark.html': Buffer.from('<!doctype html>\n<meta charset="utf-8">\n<meta name="color-scheme" content="dark">\n<h1>只有深色的网页</h1>\n<script>addEventListener("load", () => parent.postMessage({ ran: true }, "*"))</script>\n'),
  'web/old.xhtml': Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>旧页</title></head><body><h1>旧页</h1></body></html>\n'),
  'pic/photo.png': photo(1600, 1200),
  'pic/long.png': photo(400, 3000),
  'pic/icon.png': glyph([0, 0, 0]),
  'pic/white.png': glyph([255, 255, 255]),
  'pic/logo.svg': svg('<circle cx="12" cy="12" r="10" fill="#e8663c"/><path d="M7 12h10M12 7v10" stroke="#fff" stroke-width="2"/>'),
  'pic/html.svg': svg('<foreignObject width="24" height="24"><p xmlns="http://www.w3.org/1999/xhtml" style="margin:0;font-size:6px">框里的字</p></foreignObject>'),
  'pic/broken.png': Buffer.from('不是图片'),
};

// buildSkinnedAnimatedGlb 只有一段动画：照着它的 JSON 复制出几段、改名字。
function rig(names) {
  const glb = Buffer.from(buildSkinnedAnimatedGlb()), length = glb.readUInt32LE(12);
  const json = JSON.parse(glb.subarray(20, 20 + length));
  json.animations = names.map(name => ({ ...json.animations[0], name }));
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const all = Buffer.concat([glb.subarray(0, 20), text, glb.subarray(20 + length)]);
  all.writeUInt32LE(all.length, 8);
  all.writeUInt32LE(text.length, 12);
  return all;
}

// ---- 页面里的 window.coda ----

const THEMES = {
  light: { 'color-scheme': 'light', '--coda-background': '#f5f5f7', '--coda-secondary-background': '#ececf0', '--coda-foreground': '#1d1d1f', '--coda-secondary': '#6e6e73', '--coda-tertiary': '#a1a1a6', '--coda-separator': 'rgba(0,0,0,.1)', '--coda-fill': 'rgba(0,0,0,.06)', '--coda-accent': '#0a6cff', '--coda-orange': '#c25700', '--coda-card': '#fff', '--coda-outline': 'rgba(0,0,0,.12)', '--coda-hover': 'rgba(0,0,0,.05)', '--coda-selection': 'rgba(10,108,255,.16)' },
  dark: { 'color-scheme': 'dark', '--coda-background': '#1e1e20', '--coda-secondary-background': '#2a2a2d', '--coda-foreground': '#f2f2f4', '--coda-secondary': '#a0a0a8', '--coda-tertiary': '#6c6c72', '--coda-separator': 'rgba(255,255,255,.12)', '--coda-fill': 'rgba(255,255,255,.08)', '--coda-accent': '#4d9bff', '--coda-orange': '#ffa14a', '--coda-card': '#2c2c2f', '--coda-outline': 'rgba(255,255,255,.14)', '--coda-hover': 'rgba(255,255,255,.07)', '--coda-selection': 'rgba(77,155,255,.28)' },
};
// 记录和「打开过哪些地址」放 sessionStorage：重新加载后还在。
const shim = (config) => `<script>
const config = ${JSON.stringify(config)}, listeners = {};
const root = document.documentElement;
root.className = (config.platform === 'ios' ? 'coda-ios' : 'coda-mac') + ' coda-' + config.theme;
for (const [k, v] of Object.entries(${JSON.stringify(THEMES)}[config.theme])) root.style.setProperty(k, v);
root.style.setProperty('--coda-font-size', config.platform === 'ios' ? '17px' : '13px');
root.style.background = 'var(--coda-background)';
window.__errors = [];
addEventListener('error', event => window.__errors.push(String(event.message)));
addEventListener('unhandledrejection', event => window.__errors.push(String(event.reason?.stack ?? event.reason)));
const origError = console.error;
console.error = (...args) => { window.__errors.push(args.join(' ')); origError(...args); };
window.__opens = [];
window.__saves = 0;
window.__embeds = [];
window.__web = [];
addEventListener('message', event => window.__web.push({ origin: event.origin, ...event.data }));
window.coda = {
  platform: config.platform, session: null, args: { file: config.file },
  getState: () => JSON.parse(sessionStorage.getItem(config.file.name) ?? 'null') ?? undefined,
  setState: value => { window.__saves++; sessionStorage.setItem(config.file.name, JSON.stringify(value)); },
  on: (name, fn) => { listeners[name] = fn; },
  open: async url => {
    window.__opens.push(url);
    if (window.__openFails === 'old') throw new Error('打不开 ' + url);
    if (window.__openFails === 'other') throw new Error('文件不存在');
  },
  copy: async () => {},
};
window.__context = extra => listeners.context({ args: { file: { ...config.file, ...extra } } });
if (config.embed) window.coda.embed = async url => {
  window.__embeds.push(url);
  if (config.embed === 'refuse') throw new Error('不行');
  return { url: config.web };
};
</script>`;

// ---- 服务 ----

const MIME = { '.xhtml': 'application/xhtml+xml', '.wav': 'audio/wav', '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.webm': 'video/webm', '.png': 'image/png', '.md': 'text/markdown', '.txt': 'text/plain' };
const requests = []; // { file, method, range, done }：done 是回应有没有发完
const refuse = new Set(); // 这些文件的整份读取回 500
const down = new Set(); // 这些文件怎么读都是 403
let late = null; // 不为 null 时图片的回应先扣着
let loads = 0, pageConfig = null;

function serveFile(req, res, url) {
  if (url.search) return void res.writeHead(404).end(); // 带查询参数的地址读不到
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // /f/<地址号>/…
  const last = parts.at(-1);
  if (last.startsWith('~')) parts[parts.length - 1] = last.slice(1); // 文件自己的地址：最后一段不是原样的文件名
  const name = parts.join('/'), data = files[name];
  const entry = { file: name, method: req.method, range: req.headers.range ?? null, done: false };
  requests.push(entry);
  res.on('close', () => { entry.done = res.writableFinished; });
  if (down.has(name)) return void res.writeHead(403).end();
  if (refuse.has(name) && req.method === 'GET' && !req.headers.range) return void res.writeHead(500).end();
  if (data === undefined) return void res.writeHead(404).end();
  const headers = { 'content-type': MIME[path.extname(name)] ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (req.method === 'HEAD') return void res.writeHead(200, { ...headers, 'content-length': data.length }).end();
  if (range) {
    const from = range[1] === '' ? Math.max(0, data.length - Number(range[2])) : Number(range[1]);
    const to = range[1] === '' || range[2] === '' ? data.length : Math.min(data.length, Number(range[2]) + 1);
    if (from >= data.length) return void res.writeHead(416, { 'content-range': `bytes */${data.length}` }).end();
    return void res.writeHead(206, { ...headers, 'content-length': to - from, 'content-range': `bytes ${from}-${to - 1}/${data.length}` }).end(data.subarray(from, to));
  }
  res.writeHead(200, { ...headers, 'content-length': data.length });
  if (late && name.endsWith('.png')) return void late.push(() => res.end(data));
  if (name !== 'slow.webm') return void res.end(data);
  // 很慢的整份读取：每半秒给 1 KiB，页面应当改用地址。
  let at = 0;
  const timer = setInterval(() => res.write(data.subarray(at, at += 1024)), 500);
  res.on('close', () => clearInterval(timer));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/f/')) return serveFile(req, res, url);
    const file = path.join(repoRoot, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(path.join(repoRoot, 'view') + path.sep)) throw new Error('越界');
    let data = await readFile(file);
    if (url.pathname === '/view/tab.html') {
      const { name, ...config } = pageConfig;
      const parts = name.split('/'), base = parts.pop();
      const address = `/f/${++loads}/${[...parts, `~${base}`].map(encodeURIComponent).join('/')}`;
      const origin = `http://127.0.0.1:${server.address().port}`;
      const web = `http://127.0.0.1:${webServer.address().port}/${name.split('/').map(encodeURIComponent).join('/')}`;
      data = data.toString().replace('<script type="module"', `${shim({ ...config, web, file: { name: base, url: origin + address, ...(config.line ? { line: config.line } : {}) } })}<script type="module"`);
    }
    res.writeHead(200, { 'content-type': `${MIME[path.extname(file)] ?? 'application/octet-stream'}; charset=utf-8` });
    res.end(data);
  } catch { res.writeHead(404); res.end('not found'); }
});

// coda.embed 给的地址：另一个端口，和页面不是一个来源。
const webServer = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1)), data = files[name];
  if (data === undefined) return void res.writeHead(404).end();
  res.writeHead(200, { 'content-type': `${MIME[path.extname(name)]}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(data);
});

// ---- Chrome ----

let profile = null, chrome = null, ws = null, exitCode = 1;
const thrown = [];
const waiting = new Map();
let seq = 0;
const send = (method, params = {}) => within(new Promise((resolve, reject) => {
  if (ws?.readyState !== WebSocket.OPEN) return reject(new Error(`CDP 没有连接，不能发 ${method}`));
  const id = ++seq;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
}), CALL_MS, `CDP ${method}`);
const evaluate = async expression => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(`页面脚本出错：${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result.value;
};
// 超时时写进报错的页面状态：先取前 5 张图，再数 1 秒里出了几帧。
const PAGE_STATE = `new Promise(resolve => {
  const imgs = [...document.querySelectorAll('img')].slice(0, 5).map(i => { const r = i.getBoundingClientRect(); return { src: i.getAttribute('src'), loading: i.loading, complete: i.complete, naturalWidth: i.naturalWidth, box: [r.x, r.y, r.width, r.height].map(Math.round) }; });
  const page = { readyState: document.readyState, visibility: document.visibilityState, imgs, text: document.body.innerText.slice(0, 200), errors: window.__errors };
  let frames = 0, counting = true;
  const tick = () => { if (counting) { frames++; requestAnimationFrame(tick); } };
  requestAnimationFrame(tick);
  setTimeout(() => { counting = false; resolve({ ...page, framesIn1s: frames }); }, 1000);
})`;
// 等图的超时怎么读：图有 src、complete 是 false、最后的请求里没有它，是懒加载没触发；请求在、done 是 false，是请求挂着；
// naturalWidth 对、readyState 不是 complete，是页面没载完。
const until = async (expression, what) => {
  const started = Date.now(), seconds = () => ((Date.now() - started) / 1000).toFixed(1);
  let failed = null; // 轮询里最后一次出错：时刻和原因（页面不应答也算）
  for (;;) {
    const value = await evaluate(expression).catch(error => { failed = `第 ${seconds()} 秒 ${error.message}`; return false; });
    if (value) return value;
    if (Date.now() - started >= WAIT_MS) {
      const waited = seconds(), page = await evaluate(PAGE_STATE).catch(error => error.message);
      throw new Error(`等不到：${what}（等了 ${waited} 秒，第 ${seconds()} 秒取到状态）；轮询最后一次出错：${failed}；页面现在：${JSON.stringify(page)}；最后的请求：${JSON.stringify(requests.slice(-10))}${thrown.join(' | ')}`);
    }
    await wait(50);
  }
};
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  if (await Promise.race([exited.then(() => true), wait(3000).then(() => false)])) return;
  child.kill('SIGKILL');
  await exited;
}
const check = (name, detail) => console.log(`✔ ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);

const SIZES = { mac: [560, 640], ios: [390, 760] };
// 等上一页真的换掉了（记号没了）再等条件，免得读到旧页面。
async function navigated(go, ready, what) {
  await evaluate('window.__old = true').catch(() => {});
  await go();
  await until(`!window.__old && document.readyState === 'complete' && (${ready})`, what);
}
async function open(name, ready, { platform = 'mac', theme = 'light', line, embed, fresh = true } = {}) {
  const [width, height] = SIZES[platform];
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: platform === 'ios' });
  pageConfig = { name, platform, theme, line, embed };
  // 旧页收掉时还会记一次，同一个文件会把清掉的记录写回来：先让它记不了。
  if (fresh) await evaluate('if (window.coda) window.coda.setState = () => {}; sessionStorage.clear()').catch(() => {});
  await navigated(() => send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/view/tab.html?${seq}` }), ready, `打开 ${name}`);
}
const reload = ready => navigated(() => send('Page.reload'), ready, '重新加载');
const stateOf = name => evaluate(`JSON.parse(sessionStorage.getItem(${JSON.stringify(name)}) ?? 'null')`);
const saved = (name, test, what) => until(`(s => s && (${test}))(JSON.parse(sessionStorage.getItem(${JSON.stringify(name)}) ?? 'null'))`, what);
const clean = async what => assert.deepEqual(await evaluate('window.__errors'), [], `${what}：页面没有报错`);
const scrollTop = `document.querySelector('.pbody').scrollTop`;
const scrollTo = top => evaluate(`document.querySelector('.pbody').scrollTop = ${top}`);
// 左下角的小字、正文末尾的说明：没有为 undefined。
const metaText = `document.querySelector('.pinfo:not([hidden])')?.textContent`;
const noteText = `document.querySelector('.pnote')?.textContent`;
const fab = label => `document.querySelector('.pfloat button[aria-label="${label}"]')`;
// 视口里的框；点它用真的鼠标事件（el.click() 不管上面盖着什么）。
const rect = selector => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const clickAt = async ({ x, y }) => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
const resize = (width, height, platform) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: platform === 'ios' });
const safeBottom = px => evaluate(`document.documentElement.style.setProperty('--safe-bottom', '${px}px')`);
// 短提示来一下再收掉，量它占的位置。
const hintRect = async () => {
  await evaluate(`Object.assign(document.querySelector('.hint'), { textContent: '打不开链接：文件不存在', hidden: false })`);
  const box = await rect('.hint');
  await evaluate(`document.querySelector('.hint').hidden = true`);
  return box;
};

// 源码第 n 行在行号列里的位置和标记的位置。
const lineRects = n => evaluate(`(() => {
  const gutter = document.querySelector('.gutter').firstChild, at = gutter.data.split('\\n').slice(0, ${n - 1}).join('\\n').length + 1, range = document.createRange();
  range.setStart(gutter, at); range.setEnd(gutter, at + ${String(n).length});
  const body = document.querySelector('.pbody').getBoundingClientRect(), mark = document.querySelector('.lmark').getBoundingClientRect(), number = range.getBoundingClientRect();
  return { offset: Math.abs((number.top + number.bottom) / 2 - (mark.top + mark.bottom) / 2), inView: mark.top >= body.top && mark.bottom <= body.bottom };
})()`);

try {
  for (const each of [server, webServer]) await new Promise((resolve, reject) => { each.once('error', reject); each.listen(0, '127.0.0.1', resolve); });
  profile = await mkdtemp(path.join(tmpdir(), 'rm-tab-'));
  chrome = spawn(chromePath, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await within(new Promise((resolve, reject) => {
    let stderr = '';
    chrome.stderr.on('data', chunk => { stderr += chunk; const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr); if (m) resolve(m[1]); });
    chrome.once('error', error => reject(new Error(`Chrome 启动失败：${error.message}`)));
    chrome.once('exit', code => reject(new Error(`Chrome 提前退出（${code}）：${stderr.slice(-400)}`)));
  }), STARTUP_MS, 'Chrome 启动');
  const listUrl = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const target = await within((async () => { for (;;) { const page = (await (await fetch(listUrl)).json()).find(x => x.type === 'page'); if (page) return page; await wait(100); } })(), STARTUP_MS, '找页面目标');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('message', event => { const m = JSON.parse(event.data); if (m.method === 'Runtime.exceptionThrown') thrown.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); const entry = waiting.get(m.id); if (!entry) return; waiting.delete(m.id); if (m.error) entry.reject(new Error(`CDP ${m.error.message}`)); else entry.resolve(m.result); });
  ws.addEventListener('close', () => { for (const { reject } of waiting.values()) reject(new Error('CDP 连接断开')); waiting.clear(); });
  await within(new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('CDP 连接失败'))); }), STARTUP_MS, 'CDP 连接');
  await send('Page.enable');
  await send('Runtime.enable');

  // 代码：行号、查找、回到原处。
  const colored = `document.querySelector('.code .hljs-keyword')`;
  await open('src/app.js', `${colored} && document.querySelector('.lmark')`, { line: 200 });
  const jumped = await lineRects(200);
  assert.ok(jumped.offset < 3 && jumped.inView, `第 200 行在可视区里，标记和行号对齐 ${JSON.stringify(jumped)}`);
  check('代码带行号：滚到那一行并标出来', jumped);
  assert.equal(await evaluate(`document.querySelector('[aria-label="查找"]').hidden`), false);
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }))`);
  assert.equal(await evaluate(`document.querySelector('.fbar').hidden`), false);
  await evaluate(`document.querySelector('.fdone').click()`);
  await scrollTo(900);
  await saved('app.js', 's.top === 900 && s.line === 200', '记下位置');
  const firstUrl = await evaluate('window.coda.args.file.url');
  await reload(`${colored} && ${scrollTop} === 900`);
  assert.notEqual(await evaluate('window.coda.args.file.url'), firstUrl, '重新加载后地址换了');
  check('切走再回来（地址换了）：回到刚才的位置，不再跳到那一行');
  await evaluate('window.__context({ line: 30 })');
  await until(`${scrollTop} < 900`, '跳到第 30 行');
  const again = await lineRects(30);
  assert.ok(again.offset < 3 && again.inView, JSON.stringify(again));
  check('页面露着时又打开并带行号：到那一行', again);
  await clean('代码');

  // 大文本：分段读，到上限为止。
  requests.length = 0;
  await open('big.log', `/只显示前 1\\.0 MiB/.test(${noteText})`);
  const ranges = requests.filter(r => r.file === 'big.log').map(r => r.range);
  assert.ok(ranges.length >= 4 && ranges.every(r => /^bytes=\d+-\d+$/.test(r)) && ranges.at(-1).endsWith(`-${1024 * 1024 - 1}`), JSON.stringify(ranges));
  check('大文本：一段一段地读，到 1 MiB 为止', { requests: ranges.length });
  await clean('大文本');
  await open('big.log', `document.querySelector('.lmark')`, { line: 12000 });
  const far = await lineRects(12000);
  assert.ok(far.offset < 3 && far.inView, `第 12000 行 ${JSON.stringify(far)}`);
  check('很靠后的行号也不偏', far);
  await open('empty.txt', `document.querySelector('.code')`);
  assert.equal(await evaluate(metaText), undefined, '文字读完以后没有小字');
  await clean('空文件');
  await open('gone.txt', `/文件已不存在/.test(document.body.innerText)`);
  assert.equal(await evaluate(`[...document.querySelectorAll('.empty button')].map(b => b.textContent).join()`), '重试');
  check('空文件和不存在的文件');

  // Markdown：上级目录的图片、链接、回到原处。
  const imageLoaded = `document.querySelector('.md-img')?.naturalWidth === 320`;
  await open('docs/readme.md', imageLoaded);
  const click = async (index, fails) => {
    await evaluate(`window.__opens.length = 0; window.__openFails = ${JSON.stringify(fails)}; document.querySelector('.hint').hidden = true; document.querySelectorAll('.md a')[${index}].click()`);
    await until(`window.__opens.length === 1`, '链接没有打开');
    if (fails) await until(`!document.querySelector('.hint').hidden`, '提示没有出现');
    else await wait(100); // 没有提示可等：多等一会儿，确认没有冒出来。
    return evaluate(`({ opened: window.__opens, hint: document.querySelector('.hint').hidden ? null : document.querySelector('.hint').textContent })`);
  };
  const base = (await evaluate('window.coda.args.file.url')).replace(/[^/]+$/, '');
  assert.deepEqual(await click(0), { opened: [`${base}other.md#L3`], hint: null });
  assert.equal((await click(1, 'old')).hint, '更新 Coda 后才能打开这个链接');
  assert.deepEqual(await click(1, 'other'), { opened: [new URL('../list%20%231.txt', base).href], hint: '打不开链接：文件不存在' });
  check('链接：新标签打开、旧客户端、别的原因');
  await scrollTo(1200);
  await saved('readme.md', 's.top === 1200', '记下位置');
  const paragraph = `[...document.querySelectorAll('.md p')].find(p => p.getBoundingClientRect().bottom > document.querySelector('.pbody').getBoundingClientRect().top)?.textContent`;
  const reading = await evaluate(paragraph);
  await reload(imageLoaded);
  await until(`(${paragraph}) === ${JSON.stringify(reading)}`, '回到原来那一段');
  assert.equal(await evaluate(paragraph), reading, `回到原来那一段（位置 ${await evaluate(scrollTop)}）`);
  check('Markdown 切走再回来：还在原来那一段', { top: await evaluate(scrollTop) });
  await evaluate(`${fab('源码')}.click()`);
  await saved('readme.md', `s.mode === 'source'`, '记下源码方式');
  await reload(`document.querySelector('.code')`);
  check('显示方式记住了');
  await clean('Markdown');

  // 图片晚到，连着重建两次。图片没到时页面可能一直算没加载完，这里不等 load。
  const allLoaded = `[...document.querySelectorAll('.md-img')].filter(i => i.naturalHeight === 600).length === 4`;
  await open('docs/tall.md', allLoaded);
  await scrollTo(3000);
  await saved('tall.md', 's.top === 3000', '记下位置');
  const place = await evaluate(paragraph);
  late = [];
  for (let n = 0; n < 2; n++) {
    await evaluate('window.__old = true');
    await send('Page.reload');
    await until(`!window.__old && window.__saves > 0`, '图片没到时的那次保存');
    assert.ok(await evaluate(`${scrollTop} < 3000`), '图片没到，位置被夹短');
    assert.equal((await stateOf('tall.md')).top, 3000);
  }
  late.splice(0).forEach(go => go());
  late = null;
  await until(`${allLoaded} && ${scrollTop} === 3000`, '图片到了以后回到原处');
  assert.equal(await evaluate(paragraph), place);
  check('图片晚到、连着重建两次：还在原来那一段');
  await clean('图片晚到');

  // HTML：没有 coda.embed，「预览／源码」。
  await open('page.html', `document.querySelector('.md h1')`);
  await evaluate('window.__context({ line: 3 })');
  await until(`document.querySelector('.lmark')`, 'HTML 带行号换到源码');
  const source = await lineRects(3);
  assert.ok(source.offset < 3 && source.inView, JSON.stringify(source));
  check('HTML 带行号：看源码的那一行', source);
  await clean('HTML');

  // 网页：有 coda.embed。
  const ran = `window.__web.some(m => m.ran)`;
  const buttons = `[...document.querySelectorAll('.pfabs button')].map(b => b.ariaLabel + (b.getAttribute('aria-pressed') === 'true' ? '*' : ''))`;
  // 「网页」是平常的样子，没有自己的图标：点亮着的那个回到它。
  const choose = label => evaluate(`document.querySelector('.pfabs button${label === '网页' ? '[aria-pressed="true"]' : `[aria-label="${label}"]`}').click()`);
  const frameBox = `(() => {
    const body = document.querySelector('.pbody'), box = body.getBoundingClientRect(), frame = document.querySelector('iframe').getBoundingClientRect();
    const padding = parseFloat(getComputedStyle(body).paddingBottom);
    return { left: frame.left - box.left, top: frame.top - box.top, right: box.right - frame.right, bottom: box.bottom - frame.bottom - padding, padding,
      scrolls: body.scrollHeight > body.clientHeight || body.scrollWidth > body.clientWidth || document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth };
  })()`;
  for (const platform of ['mac', 'ios']) {
    requests.length = 0;
    await open('web/site.html', ran, { platform, embed: 'ok' });
    assert.deepEqual(await evaluate(buttons), ['阅读', '源码']);
    assert.deepEqual(await evaluate(`window.__embeds`), [await evaluate('window.coda.args.file.url')], '地址原样交过去');
    const { origin, ...report } = (await evaluate(`window.__web`))[0];
    assert.notEqual(origin, await evaluate('location.origin'), '框里是另一个来源');
    assert.deepEqual(report, { ran: true, color: 'rgb(10, 108, 255)', image: 320 }, '脚本跑了，旁边的样式和图片到了');
    assert.deepEqual(requests.filter(r => r.file === 'web/site.html').map(r => [r.method, r.range]), [['GET', 'bytes=0-262143']], '「网页」只读开头一段');
    await until(`${metaText} === undefined`, '小字收掉');
    assert.equal(await evaluate(`document.querySelector('[aria-label="查找"]').hidden`), true);
    if (platform === 'ios') await evaluate(`document.documentElement.style.setProperty('--safe-bottom', '34px')`);
    assert.deepEqual(await evaluate(frameBox), { left: 0, top: 0, right: 0, bottom: 0, padding: platform === 'ios' ? 34 : 0, scrolls: false }, '框占满正文');
    check(`网页（${platform}）：脚本跑了、样式和图片到了、框占满、外面没有滚动条`, report);
  }
  await choose('阅读');
  await until(`document.querySelector('.md h1')`, '阅读版');
  assert.equal(await evaluate(`document.querySelectorAll('iframe').length + document.querySelectorAll('.pbody.web').length`), 0);
  // 从「阅读」起，每一下都换到另一种（亮着的再点一次会回到网页）。
  for (const [label, ready] of [['源码', `document.querySelector('.code')`], ['阅读', `document.querySelector('.md h1')`], ['网页', ran]]) {
    await choose(label);
    await until(ready, `换到${label}`);
    await saved('site.html', `s.mode === '${{ 阅读: 'preview', 源码: 'source', 网页: 'web' }[label]}'`, `记下${label}`);
    await reload(ready);
    assert.deepEqual((await evaluate(buttons)).filter(b => b.endsWith('*')), label === '网页' ? [] : [`${label}*`], `重新加载后还是${label}`);
  }
  check('网页：换看法、重新加载以后看法还在');
  await evaluate('window.__context()');
  await until(`window.__embeds.length === 2 && window.__web.length === 2`, '又打开一次：重新要地址、重新加载');
  check('网页：又打开一次真的重新加载了');
  await evaluate('window.__context({ line: 3 })');
  await until(`document.querySelector('.lmark')`, '带行号换到源码');
  const webLine = await lineRects(3);
  assert.ok(webLine.offset < 3 && webLine.inView, JSON.stringify(webLine));
  assert.equal(await evaluate('window.__embeds.length + window.__web.length'), 4, '没有再加载网页');
  check('网页：又打开并带行号，看源码的那一行，不重新加载网页', webLine);
  await clean('网页');

  // 没写底色的网页垫哪一种。Chrome 会自己给框画底，重现不了透出框底色的样子，只看框算出来的底色。
  const white = 'rgb(255, 255, 255)';
  for (const theme of ['light', 'dark']) {
    const colors = {};
    for (const page of ['plain', 'both', 'dark']) {
      await open(`web/${page}.html`, ran, { theme, embed: 'ok' });
      colors[page] = await evaluate(`getComputedStyle(document.querySelector('iframe')).backgroundColor`);
    }
    assert.equal(colors.plain, white, `没声明（${theme}）`);
    assert.equal(colors.dark, 'rgb(30, 30, 30)', `只声明深色（${theme}）`);
    if (theme === 'light') assert.equal(colors.both, white, '声明深浅两种（light）');
    else assert.notEqual(colors.both, white, '声明深浅两种（dark）');
    check(`网页的底色（${theme}）`, colors);
  }

  // 退路：没有 coda.embed、.xhtml、coda.embed 拒绝。
  await open('web/site.html', `document.querySelector('.md h1')`);
  assert.deepEqual(await evaluate(buttons), ['源码']);
  assert.equal(await evaluate(noteText), '静态预览：不运行脚本，样式和布局已简化');
  await open('web/old.xhtml', `document.querySelector('.md h1')`, { embed: 'ok' });
  assert.deepEqual(await evaluate(buttons), ['源码']);
  assert.equal(await evaluate('window.__embeds.length'), 0);
  await open('web/site.html', `document.querySelector('.md h1')`, { embed: 'refuse' });
  assert.deepEqual(await evaluate(buttons), ['阅读*', '源码']);
  assert.equal(await evaluate(`document.querySelector('.hint:not([hidden])')?.textContent`), '网页打不开，改看阅读版');
  check('网页的退路：没有 coda.embed、.xhtml、拒绝');
  await clean('网页的退路');

  // 视频。
  const video = `document.querySelector('video')`;
  const playable = `${video}?.readyState >= 1`;
  await open('clip.webm', `${playable} && ${video}.src.startsWith('blob:')`);
  assert.equal(Math.round(await evaluate(`${video}.duration`)), 8);
  await evaluate(`${video}.currentTime = 3`);
  await saved('clip.webm', 's.time === 3', '记下进度');
  await reload(`${playable} && ${video}.currentTime === 3`);
  assert.equal(await evaluate(`${video}.paused`), true);
  check('Mac 的视频读进内存再播；回来停在原处、不自动播');
  requests.length = 0;
  await open('slow.webm', video);
  await until(`${video}.getAttribute('src') && ${video}.src.startsWith('http') && ${video}.readyState >= 3 && !/正在准备|读取中/.test(document.querySelector('.media').textContent)`, '改用地址并能播');
  assert.ok(requests.some(r => r.range), '改用地址后由播放器按 Range 取');
  check('读不完的改用地址，能播之后提示收掉');
  requests.length = 0;
  await open('clip.webm', `${playable} && ${video}.src.startsWith('http')`, { platform: 'ios' });
  assert.ok(!requests.some(r => r.method === 'GET' && r.range === null), 'iPhone 不整份读');
  check('iPhone 直接用地址');
  await clean('视频');

  // 音频。
  const audio = `document.querySelector('audio')`;
  await open('tone.wav', `${audio}?.readyState >= 1 && ${audio}.src.startsWith('blob:')`);
  assert.equal(Math.round(await evaluate(`${audio}.duration`)), 3);
  await evaluate(`${audio}.currentTime = 2`);
  await saved('tone.wav', 's.time === 2', '记下进度');
  await reload(`${audio}?.readyState >= 1 && ${audio}.currentTime === 2`);
  assert.equal(await evaluate(`${audio}.paused`), true);
  check('音频同样读进内存再播，回来停在原处');
  await clean('音频');

  // 3D：伴随的 .mtl 在隔壁目录。
  const drawn = `/6 面|12 面/.test(${metaText}) && document.querySelector('.mcanvas')`;
  requests.length = 0;
  await open('model/cube.obj', drawn);
  await until(`document.querySelector('.mstatus').hidden`, '模型画出来');
  assert.ok(requests.some(r => r.file === 'mat/cube.mtl'), 'mtl 读到了');
  await reload(drawn);
  await evaluate(`${fab('文本')}.click()`);
  await saved('cube.obj', `s.mode === 'text'`, '记下文本方式');
  await reload(`/mtllib/.test(document.querySelector('.code .text')?.textContent)`);
  await evaluate(`${fab('文本')}.click()`);
  await until(`(${drawn}) && document.querySelector('.mstatus').hidden`, '切回 3D');
  files['model/broken.obj'] = files['model/cube.obj'];
  refuse.add('model/broken.obj');
  await open('model/broken.obj', `/取不到模型文件/.test(document.body.innerText)`);
  refuse.clear();
  await evaluate(`[...document.querySelectorAll('.mstatus button')].find(b => b.textContent === '重试').click()`);
  await until(`(${drawn}) && document.querySelector('.mstatus').hidden`, '重试后画出来');
  thrown.length = 0;
  await clean('3D');
  check('3D：模型和隔壁目录的 .mtl 都读到，重新加载后照画');

  // 图片。
  const shownImage = `document.querySelector('.zoom img')?.naturalWidth > 0`;
  // 图相对窗口（正文扣掉底部安全区）四边留着多少、能滚多远。
  // 先等两帧：滚动条刚没掉那一刻读到的还是按有滚动条的窗口排的，同一帧里 ResizeObserver 随后才重新排好。
  const picture = () => evaluate(`(async () => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const body = document.querySelector('.pbody'), box = body.getBoundingClientRect(), img = document.querySelector('.zoom img'), r = img.getBoundingClientRect();
    const bottom = box.top + body.clientHeight - parseFloat(getComputedStyle(body).paddingBottom), button = document.querySelector('.pinspect-slot button');
    return { left: r.left - box.left, top: r.top - box.top, right: box.left + body.clientWidth - r.right, bottom: bottom - r.bottom, width: r.width, height: r.height,
      x: r.left, y: r.top, scrollX: body.scrollWidth - body.clientWidth, scrollY: body.scrollHeight - body.clientHeight, button: button && button.checkVisibility() ? button.title : null };
  })()`);
  const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) <= 1, `${what}：${actual} ≠ ${expected}`);
  const whole = (at, what) => {
    assert.ok(at.scrollX === 0 && at.scrollY === 0 && Math.min(at.left, at.top, at.right, at.bottom) >= 11.5, `${what}：整张在窗口里、四边至少 12 ${JSON.stringify(at)}`);
    close(Math.min(at.left, at.top), 12, `${what}：顶住的那一边正好 12`);
  };
  // 图里相对位置 (fx, fy) 现在在窗口的哪里。
  const spot = (at, fx, fy) => ({ x: at.x + fx * at.width, y: at.y + fy * at.height });
  const stayed = (before, after, point, what) => {
    const now = spot(after, (point.x - before.x) / before.width, (point.y - before.y) / before.height);
    close(now.x, point.x, `${what}：横向没动`);
    close(now.y, point.y, `${what}：纵向没动`);
  };
  const doubleClick = async ({ x, y }) => {
    for (let n = 0; n < 2; n++) for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  const pinch = ({ x, y }, ...scales) => evaluate(`(() => {
    const send = (type, scale) => document.querySelector('.zoom').dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: ${x}, clientY: ${y} }));
    send('gesturestart', 1);
    for (const scale of ${JSON.stringify(scales)}) send('gesturechange', scale);
    send('gestureend', ${scales.at(-1)});
  })()`);
  for (const platform of ['mac', 'ios']) {
    await open('pic/photo.png', shownImage, { platform });
    if (platform === 'ios') await evaluate(`document.documentElement.style.setProperty('--safe-bottom', '34px')`);
    await wait(100);
    const fit = await picture();
    whole(fit, `${platform} 照片`);
    assert.equal(fit.button, '实际大小');
    assert.match(await evaluate(metaText), /^1600 × 1200 · /);
    // iPhone 上双击放到高度刚好和窗口一样，纵向只能居中；纵向偏离中线的由下面的捏合看。
    // 点在整数上：鼠标事件的坐标是整数，零头放大两倍多以后会超过下面容许的 1 点。
    const point = (({ x, y }) => ({ x: Math.round(x), y: Math.round(y) }))(spot(fit, 0.4, 0.5));
    await doubleClick(point);
    const doubled = await picture();
    assert.ok(doubled.width > fit.width * 1.9 && doubled.button === '适应窗口', JSON.stringify(doubled));
    stayed(fit, doubled, point, '双击');
    const other = spot(doubled, 0.45, 0.6);
    await pinch(other, 1.2, 1.7);
    const pinched = await picture();
    close(pinched.width, doubled.width * 1.7, '捏合 1.7 倍');
    stayed(doubled, pinched, other, '捏合');
    await pinch(other, ...Array.from({ length: 200 }, (_, i) => 1 + (i + 1) / 1000));
    const crept = await picture();
    close(crept.width, pinched.width * 1.2, '捏合 1.2 倍');
    stayed(pinched, crept, other, '分 200 步捏合');
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      await evaluate(`document.querySelector('.pbody').scrollTo(${x} * 1e6, ${y} * 1e6)`);
      const corner = await picture();
      close(x ? corner.right : corner.left, 12, `角 ${x},${y} 横向`);
      close(y ? corner.bottom : corner.top, 12, `角 ${x},${y} 纵向`);
    }
    await doubleClick({ x: 150, y: 300 });
    whole(await picture(), `${platform} 再双击回到适应`);
    assert.equal((await picture()).button, '实际大小');
    await evaluate(`document.querySelector('.pinspect-slot button').click()`);
    close((await picture()).width, 1600, '实际大小');
    await evaluate(`document.querySelector('.pinspect-slot button').click()`);
    whole(await picture(), '适应窗口');
    check(`图片（${platform}）：整张适应、双击和捏合那一点不动、四角到得了、按钮`, { fit: [fit.width, fit.height] });

    await send('Emulation.setDeviceMetricsOverride', { width: SIZES[platform][0] - 80, height: SIZES[platform][1] - 200, deviceScaleFactor: 2, mobile: platform === 'ios' });
    await until(`document.querySelector('.zoom img').getBoundingClientRect().width < ${fit.width}`, '窗口变小后重新适应');
    await wait(100);
    whole(await picture(), '窗口变了');
    check(`图片（${platform}）：窗口大小变了重新适应`);
    await doubleClick(spot(await picture(), 0.5, 0.5));
    await reload(shownImage);
    await wait(100);
    whole(await picture(), '切走再回来');
    check(`图片（${platform}）：切走再回来从适应窗口开始`);
  }
  await clean('图片');

  // 小图和 SVG：适应着没有「实际大小」，放大了才出现。
  for (const platform of ['mac', 'ios']) for (const name of ['pic/icon.png', 'pic/logo.svg']) {
    await open(name, shownImage, { platform });
    assert.equal((await picture()).button, null);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pfloat')).display`), 'none', '一个图标都没有时整块不出现');
    await doubleClick(spot(await picture(), 0.5, 0.5));
    assert.equal((await picture()).button, '适应窗口');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pfloat')).display`), 'flex');
  }
  check('小图和 SVG：放大了才有「实际大小」');

  // 滚动条占位置的 Mac（接了鼠标，或系统设成始终显示）：换新时量到的窗口不能少掉一条滚动条。
  await open('pic/photo.png', shownImage);
  await evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.pbody::-webkit-scrollbar { width: 15px; height: 15px }' }))`);
  // 换上那一刻写的宽度就要对：事后靠尺寸监听纠正，各家浏览器不一定都做。
  await evaluate(`new MutationObserver(() => { window.__sized = document.querySelector('.zoom img').style.width; }).observe(document.querySelector('.zoom'), { childList: true });
    document.querySelector('.zoom img').dataset.old = 1; window.__context()`);
  await until(`document.querySelector('.zoom img:not([data-old])')?.naturalWidth > 0`, '换上新的');
  await wait(100);
  assert.equal(await evaluate('window.__sized'), '536px', '量窗口时没有被新图撑出的滚动条占掉');
  whole(await picture(), '滚动条占位置时换新');
  const taken = await evaluate(`(() => {
    document.querySelector('.pinspect-slot button').click();
    const body = document.querySelector('.pbody'), width = body.offsetWidth - body.clientWidth;
    document.querySelector('.pinspect-slot button').click();
    return width;
  })()`);
  check('滚动条占位置时，适应窗口还是正好', { scrollbar: taken });

  // 同样占位置的滚动条，页面一加载就有：第一次打开长图。
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded', () => document.head.append(Object.assign(document.createElement('style'), { textContent: '.pbody::-webkit-scrollbar { width: 15px; height: 15px }' })))` });
  await open('pic/long.png', shownImage);
  await wait(100);
  whole(await picture(), '滚动条占位置时打开长图');
  await clean('滚动条占位置时打开长图');
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  check('滚动条占位置时打开长图，页面没有报错');

  // 换新：扣住整份读取时旧图还在，逐帧看没有空白、尺寸只变一次。
  files['pic/swap.png'] = files['pic/photo.png'];
  await open('pic/swap.png', shownImage);
  const before = await picture();
  await evaluate(`window.__frames = []; (function frame() {
    const img = document.querySelector('.zoom img');
    window.__frames.push(img?.complete && img.naturalWidth > 0 ? Math.round(img.getBoundingClientRect().width) : 0);
    if (window.__frames.length < 600 && !window.__stop) requestAnimationFrame(frame);
  })()`);
  files['pic/swap.png'] = files['pic/long.png'];
  late = [];
  await evaluate('window.__context()');
  await until(`/读取中/.test(${metaText})`, '开始重读');
  await wait(200);
  assert.equal((await picture()).width, before.width, '没读到以前旧图原样');
  late.splice(0).forEach(go => go());
  late = null;
  await until(`/400 × 3000/.test(${metaText})`, '换上新的');
  await wait(100);
  const frames = await evaluate('window.__stop = true, window.__frames');
  const after = await picture();
  whole(after, '换新以后');
  assert.ok(frames.every(width => width > 0), `没有空白的一帧 ${JSON.stringify(frames)}`);
  assert.deepEqual([...new Set(frames)], [before.width, after.width].map(Math.round), '尺寸只变一次');
  check('图片换新：旧图留到新图解好，没有空白的一帧', { frames: frames.length });
  await clean('图片换新');

  // 长图：双击放到正好够宽，竖着往下滚。
  await open('pic/long.png', shownImage, { platform: 'ios' });
  await doubleClick(spot(await picture(), 0.5, 0.1));
  const wide = await picture();
  assert.ok(wide.scrollX === 0 && wide.scrollY > 0, JSON.stringify(wide));
  close(wide.left, 12, '长图正好够宽');
  check('长图：双击放到正好够宽');

  // 垫底：黑图标只在深色下垫浅灰，白图标只在浅色下垫深灰，照片不垫。
  const mat = `getComputedStyle(document.querySelector('.zoom img')).backgroundColor`, NONE = 'rgba(0, 0, 0, 0)';
  for (const [name, dark, light] of [['icon', 'rgb(240, 240, 240)', NONE], ['white', NONE, 'rgb(41, 41, 41)'], ['photo', NONE, NONE]]) {
    for (const [theme, expected] of [['dark', dark], ['light', light]]) {
      await open(`pic/${name}.png`, shownImage, { theme });
      assert.equal(await evaluate(mat), expected, `${name} ${theme}`);
    }
  }
  await open('pic/icon.png', shownImage, { theme: 'light' });
  await evaluate(`document.documentElement.classList.replace('coda-light', 'coda-dark')`);
  assert.equal(await evaluate(mat), 'rgb(240, 240, 240)', '外观变了跟着换');
  assert.equal((await picture()).width, 256, '比窗口小的按原大小');
  check('透明图垫底：按外观和图上的颜色');

  // SVG：撑满；带 foreignObject 的照样显示；坏图说显示不出来。
  await open('pic/logo.svg', shownImage);
  const logo = await picture();
  whole(logo, 'SVG 撑满');
  assert.equal(logo.button, null);
  assert.match(await evaluate(metaText), /^\d+ B$/);
  await open('pic/html.svg', shownImage);
  whole(await picture(), '带 foreignObject 的 SVG');
  await clean('SVG');
  await open('pic/broken.png', `/这张图片显示不出来/.test(document.body.innerText)`);
  assert.equal(await evaluate(`[...document.querySelectorAll('.empty button')].map(b => b.textContent).join()`), '重试');
  check('SVG 撑满、foreignObject 照样显示、坏图说显示不出来');

  // 没有头部：内容贴着页面顶；图标的尺寸和离右边、底边的距离。
  for (const [platform, safe, size, right, bottom] of [['mac', 0, [26, 24], 16, 16], ['ios', 0, [44, 44], 14, 20], ['ios', 34, [44, 44], 14, 42]]) {
    for (const [name, ready] of [['src/app.js', colored], ['docs/readme.md', imageLoaded], ['pic/photo.png', shownImage], ['model/cube.obj', `${drawn} && document.querySelector('.mstatus').hidden`], ['web/site.html', ran]]) {
      await open(name, ready, { platform, embed: 'ok' });
      await safeBottom(safe);
      const group = await rect('.pfloat'), viewport = await evaluate('({ width: innerWidth, height: innerHeight })');
      assert.equal((await rect('.pbody')).top, 0, `${name} ${platform}：内容离页面顶 0 点`);
      assert.deepEqual([viewport.width - group.right, viewport.height - group.bottom], [right, bottom], `${name} ${platform} 安全区 ${safe}`);
      const sizes = await evaluate(`[...document.querySelectorAll('.pfloat button, .pfloat .pinspect-slot')].filter(e => e.checkVisibility()).map(e => [e.offsetWidth, e.offsetHeight])`);
      assert.ok(sizes.length > 0 && sizes.every(each => each[0] === size[0] && each[1] === size[1]), `${name} ${platform}：图标 ${JSON.stringify(sizes)}`);
      assert.ok((await hintRect()).bottom <= group.top, `${name} ${platform} 安全区 ${safe}：短提示在图标上面`);
    }
    check(`内容贴着页面顶，图标 ${size.join('×')}、离右边 ${right}、离底边 ${bottom}（${platform}，安全区 ${safe}）`);
  }

  // 图标压在网页上点得到；同一行空白的地方点得到下面的网页。
  for (const platform of ['mac', 'ios']) {
    await open('web/site.html', ran, { platform, embed: 'ok' });
    const group = await rect('.pfloat'), under = point => evaluate(`document.elementFromPoint(${point.x}, ${point.y}).tagName`);
    assert.equal(await under({ x: 40, y: group.y }), 'IFRAME', '整行的空白处不接指针');
    await clickAt(await rect('.pfloat button[aria-label="阅读"]'));
    await until(`document.querySelector('.md h1')`, '点图标换到阅读版');
  }
  check('图标压在网页上点得到，空白处点得到下面的网页');

  // 长文字滚到底：最后一行在图标上面。
  // 提示的高度由 ResizeObserver 写回，它在下一次出帧时才回调；无头 Chrome 出帧慢，不按毫秒等。
  const rendered = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const lastLine = selector => evaluate(`(() => {
    document.querySelector('.pbody').scrollTop = 1e9;
    const last = [...document.querySelectorAll('${selector}')].at(-1), range = document.createRange();
    range.selectNodeContents(last);
    return Math.max(...[...range.getClientRects()].map(r => r.bottom));
  })()`);
  for (const [platform, safe] of [['mac', 0], ['ios', 34], ['ios', 0]]) {
    for (const [name, ready, selector] of [['src/app.js', colored, '.code .text'], ['docs/readme.md', imageLoaded, '.md p'], ['big.log', `document.querySelector('.pnote')`, '.pnote']]) {
      await open(name, ready, { platform });
      await safeBottom(safe);
      const bottom = await lastLine(selector), top = (await rect('.pfloat')).top;
      assert.ok(bottom <= top, `${name} ${platform} ${safe}：最后一行 ${bottom} 在图标 ${top} 上面`);
      // 又打开时读不到：正文末尾多留出提示那么高，最后一行滚得到它上面；提示收了回到原样。
      const scrollHeight = `document.querySelector('.pbody').scrollHeight`, height = await evaluate(scrollHeight);
      const aboveAlert = async what => {
        await rendered();
        const last = await lastLine(selector), alert = await rect('.palert');
        assert.ok(last <= alert.top, `${name} ${platform} ${safe}：${what}，最后一行 ${last} 在提示 ${alert.top} 上面`);
        return alert.height;
      };
      down.add(name);
      await evaluate('window.__context()');
      await until(`document.querySelector('.palert:not([hidden])')`, '更新失败的提示');
      const short = await aboveAlert('更新失败');
      await evaluate(`document.querySelector('.palert span').textContent = '更新失败：' + '原因很长'.repeat(30)`);
      assert.ok(await aboveAlert('提示折成几行') > short, '长原因让提示变高了');
      down.clear();
      await evaluate(`document.querySelector('.palert button').click()`);
      await until(`document.querySelector('.palert').hidden`, '好了才收');
      await rendered();
      assert.equal(await evaluate(scrollHeight), height, `${name} ${platform} ${safe}：提示收了，末尾的空回到原样`);
    }
  }
  check('长文字滚到底，最后一行在图标上面；有「更新失败」时在提示上面');

  // 横向滚得很远时，末尾的说明留在左边。
  await open('src/wide.js', `document.querySelector('.pnote')`);
  assert.equal(await evaluate(noteText), '行太长，不高亮');
  await evaluate(`document.querySelector('.pbody').scrollLeft = 1e9`);
  assert.ok(await evaluate(`document.querySelector('.pbody').scrollLeft > 1000`));
  assert.equal((await rect('.pnote')).left, 0, '说明留在左边');
  check('看源码横向滚动时，末尾的说明留在左边');

  // 「读取中」：正文还空着时在页面中间，晚一点才显示。
  late = [];
  await open('pic/photo.png', `${metaText} === '读取中…'`);
  const loading = await rect('.pinfo');
  assert.ok(Math.abs(loading.x - 280) <= 1 && Math.abs(loading.y - 320) <= 1, `在页面中间 ${JSON.stringify(loading)}`);
  await until(`getComputedStyle(document.querySelector('.pinfo')).visibility === 'visible'`, '过一会儿显示');
  assert.equal(await evaluate(`document.querySelector('.pinfo').getAnimations()[0]?.effect.getTiming().delay ?? 250`), 250);
  late.splice(0).forEach(go => go());
  late = null;
  await until(shownImage, '图出来');
  await wait(100);
  assert.ok((await rect('.pinfo')).left < 20, '有内容以后在左下角');
  check('「读取中」：空着时在中间，有内容后在左下角');

  // 3D 带动画、在看 UV、又更新失败：几样东西两两不相交，都在画布里。
  for (const [platform, width, height, safe] of [['mac', 280, 640, 0], ['ios', 390, 760, 34], ['ios', 390, 760, 0], ['ios', 844, 390, 21]]) {
    await open('model/rig.glb', `document.querySelector('.mstatus')?.hidden && document.querySelector('.pinspect')`, { platform });
    await resize(width, height, platform);
    await safeBottom(safe);
    const inspect = await rect('.pfloat .pinspect-slot');
    assert.equal(await evaluate(`document.elementFromPoint(${inspect.x}, ${inspect.y}).tagName`), 'SELECT', '点「检视」的图标点到的是选择框');
    await evaluate(`const select = document.querySelector('.pinspect'); select.value = [...select.options].find(o => o.value.startsWith('uv:')).value; select.dispatchEvent(new Event('change', { bubbles: true }))`);
    assert.ok(await evaluate(`document.querySelector('.pinspect-slot').classList.contains('on')`), '选了 UV，图标亮着');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pinspect')).opacity`), '0');
    down.add('model/rig.glb');
    await evaluate('window.__context()');
    await until(`document.querySelector('.palert:not([hidden])')`, '更新失败的提示');
    await wait(100);
    const boxes = await evaluate(`[...document.querySelectorAll('.pfloat, .pinfo, .mbar, .palert, .muvmodes, .mdensity, .mreset, .muvrange')].filter(e => e.checkVisibility()).map(e => { const r = e.getBoundingClientRect(); return { name: e.className, left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })`);
    assert.deepEqual(boxes.map(box => box.name.split(' ')[0]).sort(), ['mbar', 'mbtn', 'mdensity', 'muvmodes', 'muvrange', 'palert', 'pfloat', 'pinfo'], `${platform} ${width}`);
    for (const [i, a] of boxes.entries()) {
      assert.ok(a.left >= 0 && a.top >= 0 && a.right <= width && a.bottom <= height - safe, `${platform} ${width}：${a.name} 在画布里 ${JSON.stringify(a)}`);
      for (const b of boxes.slice(i + 1)) assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${platform} ${width} ${safe}：${a.name} 和 ${b.name} 相交 ${JSON.stringify([a, b])}`);
    }
    const shortHint = await hintRect();
    for (const box of boxes.filter(box => /^(pfloat|pinfo|mbar)\b/.test(box.name))) assert.ok(shortHint.bottom <= box.top, `${platform} ${width} ${safe}：短提示在 ${box.name} 上面`);
    // 小字放不下时省略，不碰图标。
    assert.ok((await rect('.pinfo')).right <= (await rect('.pfloat')).left);
    down.clear();
    await evaluate(`document.querySelector('.palert button').click()`);
    await until(`document.querySelector('.palert').hidden`, '好了才收');
    check(`3D 带动画看 UV 又更新失败（${platform} 宽 ${width}，安全区 ${safe}）：两两不相交`, { boxes: boxes.length });
  }
  await clean('3D 浮着的几样');

  // 截图。
  const shots = await mkdtemp(path.join(tmpdir(), 'rm-tab-shots-'));
  const cards = [
    ['code', 'src/app.js', colored, 20],
    ['markdown', 'docs/readme.md', imageLoaded],
    ['html', 'page.html', `document.querySelector('.md h1')`],
    ['video', 'clip.webm', `${video}?.readyState >= 2`],
    ['3d', 'model/cube.obj', `${drawn} && document.querySelector('.mstatus').hidden`],
    ['photo', 'pic/photo.png', shownImage],
    ['long', 'pic/long.png', shownImage],
    ['icon', 'pic/icon.png', shownImage],
    ['svg', 'pic/logo.svg', shownImage],
  ];
  for (const platform of ['mac', 'ios']) for (const theme of ['light', 'dark']) for (const [card, name, ready, line] of cards) {
    await open(name, ready, { platform, theme, line });
    await wait(200);
    assert.ok(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), `${card} ${platform}：页面不横向溢出`);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(shots, `${card}-${platform}-${theme}.png`), Buffer.from(data, 'base64'));
  }
  let webShots = 0;
  const shoot = async name => {
    await wait(200);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    webShots++;
  };
  for (const platform of ['mac', 'ios']) for (const theme of ['light', 'dark']) {
    for (const page of ['site', 'plain']) {
      await open(`web/${page}.html`, ran, { platform, theme, embed: 'ok' });
      await shoot(`web-${page}-${platform}-${theme}`);
    }
    await open('web/site.html', ran, { platform, theme, embed: 'ok' });
    await choose('阅读');
    await until(`document.querySelector('.md h1')`, '阅读版');
    await shoot(`read-${platform}-${theme}`);
  }
  check('截图', { dir: shots, count: cards.length * 4 + webShots });

  assert.deepEqual(thrown, [], '页面没有未接住的异常');
  exitCode = 0;
  console.log('tab 验收通过');
} catch (error) {
  console.error(error);
} finally {
  ws?.close();
  await stop(chrome);
  for (const each of [server, webServer]) if (each.listening) await new Promise(resolve => { each.close(resolve); each.closeAllConnections(); });
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(exitCode);
