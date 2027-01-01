// Coda 右栏标签里的查看器页面（设计 docs/design/phase-5.md 第 3、4 节）：只有 Coda 给的文件名和地址，不接会话，不接模块。
// 切走标签时整个页面被收掉，回来重新加载，看到哪全靠 coda.getState 里的那份记录。
import { mountHint } from './hint.mjs';
import { mountPreview } from './preview.mjs';
import { mountImage } from './picture.mjs';
import { OpenCategory, openCategoryOf } from './protocol.mjs';
import { attachBuffered } from './tab-media.mjs';
import { tabSource } from './tab-source.mjs';

const coda = window.coda;
const $ = id => document.getElementById(id);
const quiet = fn => { try { return fn(); } catch { return undefined; } };
const { file } = coda.args;
const category = openCategoryOf(file.name);
const source = tabSource(file);
const hint = mountHint($('hint'));

// 读回来的值可能是别的版本或坏的，只认自己的形状。
const num = n => (Number.isFinite(n) && n >= 0 ? n : 0);
const raw = quiet(() => coda.getState());
const saved = raw?.v === 1 ? { top: num(raw.top), left: num(raw.left), mode: raw.mode, time: num(raw.time), line: raw.line } : null;

const lineOf = args => (Number.isInteger(args?.file?.line) && args.file.line > 0 ? args.file.line : null);
let line = lineOf(coda.args); // 记下的行号：已经到过的那一行
let wanted = null; // 又打开时要去的行号，到了才算数
let time = saved?.time ?? 0; // 音视频放到第几秒

// ---- 链接 ----
const failed = (error, what) => hint.show(`打不开${what}：${error?.message ?? '未知原因'}`);
const refused = reason => `打不开链接：${reason ?? '未知原因'}`;
// 报错里带着我们交过去的地址时，可能是 Coda 旧，也可能是链接本身不对：这个文件读得到，才是前一种。
async function linkRefusal(error, relative, address) {
  if (!String(error?.message).includes(address)) return refused(error?.message);
  if (relative.endsWith('/')) return refused('这是文件夹');
  try { await source.media(relative); } catch (unread) { return refused(unread.message); }
  return '更新 Coda 后才能打开这个链接';
}
async function openNeighbor(target) {
  const [relative, suffix = ''] = target.split('\n');
  const address = source.files.url(relative);
  try { await coda.open(address + suffix); hint.hide(); } catch (error) { hint.show(await linkRefusal(error, relative, address)); }
}

const preview = mountPreview($('preview'), {
  source,
  copy: text => coda.copy(text),
  titleInHead: false, copyInHead: false, findButton: true, offerRetry: true, // 文件名、下载、分享归 Coda
  floating: { say: text => hint.show(text) }, // 不画头部，按钮浮在内容的角上
  swapChanged: true,
  unpreviewableHint: '可以在右上角「⋯」里换成「内置预览」。',
  attachMedia: coda.platform === 'mac' ? attachBuffered : null,
  mountImage,
  onMode: () => queueSave(),
  // coda.embed 只认 .html、.htm；地址原样交过去。
  embed: typeof coda.embed === 'function' && /\.html?$/i.test(file.name) ? () => coda.embed(file.url) : null,
  openRelative: openNeighbor,
  openExternal: url => Promise.resolve().then(() => coda.open(url)).then(() => hint.hide(), error => failed(error, '链接')),
  copyEmail: email => Promise.resolve().then(() => coda.copy(email)).then(() => hint.show('已拷贝邮箱', { warn: false }), () => hint.show('没能拷贝邮箱')),
});

// ---- 记住看到哪 ----
let saveTimer = null;
function queueSave() {
  if (saveTimer === null) saveTimer = setTimeout(saveNow, 300);
}
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (preview.hasBody) quiet(() => coda.setState({ v: 1, ...preview.scroll(), mode: preview.mode, time, line }));
}
preview.onScroll(queueSave);
// 媒体事件不冒泡，在捕获阶段听。元素清空时（换文件、重载）也会报进度 0，那时 readyState 是 0。
$('preview').addEventListener('loadedmetadata', ({ target }) => { if (time > 0) target.currentTime = time; }, true);
for (const type of ['timeupdate', 'seeked', 'pause']) {
  $('preview').addEventListener(type, ({ target }) => { if (target.readyState !== 0) { time = target.currentTime; queueSave(); } }, true);
}
coda.on('visibility', visible => { if (!visible) saveNow(); });
// 页面收掉：停止读取、释放 blob:。
window.addEventListener('pagehide', () => { saveNow(); preview.close(); });

// ---- 打开 ----
// 带着和记录里不一样的行号才跳过去；一样的分不清是切回标签还是又点了一次链接，回到上次的位置。
const jump = line !== null && line !== saved?.line;
const top = { top: 0, left: 0 };
const at = saved ? { top: saved.top, left: saved.left } : top; // 记录里还有行号，别当成要跳过去
const to = !jump ? at : category === OpenCategory.MARKDOWN ? top : { line };
const mode = !jump ? saved?.mode : category === OpenCategory.HTML ? 'source' : null;
preview.open(file.name, to, { mode, line }).then(used => {
  if (!used) return;
  if (to.top) preview.holdTop(to.top);
  queueSave();
});

// 页面露着时同一个文件又被打开：重读，没变什么都不动；带了行号就到那一行。正文没读到时，读到了才到那一行；期间再打开，以后来的行号为准。
coda.on('context', ({ args }) => {
  saveNow(); // 刚滚到的位置先记下：正文可能马上被清掉
  wanted = lineOf(args);
  preview.reopen(wanted).then(used => {
    if (!used) return;
    if (wanted !== null) preview.toLine(wanted);
    line = wanted;
    queueSave();
  });
});

// ⌘F：能查找的文本打开查找条，同页内。
document.addEventListener('keydown', event => {
  if (coda.platform === 'ios' || event.isComposing || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key?.toLowerCase() !== 'f') return;
  if (preview.canFind) { event.preventDefault(); preview.openFind(); }
});
