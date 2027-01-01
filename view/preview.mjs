// 文件预览：只接收路径和内容的来源（view/source.mjs），不依赖树的状态。readFile 是纯逻辑；mountPreview 才碰 DOM。
import { backingOf } from './backing.mjs';
import { h } from './dom.mjs';
import { createFind } from './find.mjs';
import { formatDuration, formatSize } from './format.mjs';
import { HIGHLIGHT_LIMIT, appendAll, hasLongLine, highlight } from './highlight.mjs';
import { decodeHtmlBytes, renderHtml } from './html.mjs';
import { icon, iconFor } from './icons.mjs';
import { languageOf } from './languages.mjs';
import { renderMarkdown } from './markdown.mjs';
import { createModes } from './modes.mjs';
import { ContentKind, EntryKind, ErrorCode, IMAGE_LIMIT, OpenCategory, TEXT_LIMIT, imageType, mediaOf, openCategoryOf, tooBigToGuess } from './protocol.mjs';
import { clippedRichSelection, clippedSelection, linesOf } from './selection.mjs';
import { mayBeText, offersTextView } from './model3d.mjs';
import { pageSource } from './source.mjs';
import { mountViewer } from './viewer3d.mjs';

function fromBase64(data) {
  const binary = atob(data), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 一块一块读完一个文件。read(offset) 返回 chunk 回答。
// 文本把所有块拼成字节后再解码，多字节字符被块边界切开也没关系。
// 传入 prev（上次的 size、mtimeMs、bytes）时，没变就只返回 { same: true }；读的途中文件变了就重读，最多三次。
// mtimeMs 为 null（来源不知道修改时间）时，大小一样还说明不了没变，读完再比内容。
export async function readFile(read, { prev = null, onProgress = () => {}, cancelled = () => false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let chunk = await read(0);
    if (prev && chunk.mtimeMs !== null && chunk.size === prev.size && chunk.mtimeMs === prev.mtimeMs) return { same: true };
    const { kind, size, mtimeMs } = chunk;
    const total = kind === ContentKind.TEXT ? Math.min(size, TEXT_LIMIT) : kind === ContentKind.IMAGE && size <= IMAGE_LIMIT ? size : 0;
    const parts = [];
    let got = 0, moved = false;
    for (;;) {
      const bytes = fromBase64(chunk.data);
      parts.push(bytes);
      got += bytes.length;
      onProgress(got, total);
      if (chunk.eof || bytes.length === 0) break;
      if (cancelled()) return { cancelled: true };
      chunk = await read(got);
      if (chunk.size !== size || chunk.mtimeMs !== mtimeMs) { moved = true; break; }
    }
    if (moved) continue;
    const all = new Uint8Array(got);
    let at = 0;
    for (const part of parts) { all.set(part, at); at += part.length; }
    if (prev && mtimeMs === null && size === prev.size && all.length === prev.bytes.length && all.every((byte, i) => byte === prev.bytes[i])) return { same: true };
    const result = { same: false, kind, size, mtimeMs, bytes: all, truncated: kind === ContentKind.TEXT && size > TEXT_LIMIT };
    if (kind === ContentKind.TEXT) {
      result.text = new TextDecoder().decode(all);
      if (result.truncated && result.text.endsWith('�')) result.text = result.text.slice(0, -1); // 1 MiB 处可能切在字符中间
    }
    return result;
  }
  const error = new Error('文件一直在变化，稍后再试');
  throw Object.assign(error, { code: ErrorCode.IO });
}

// 渲染出的正文里有没有不折行的超长行：代码块（pre）和表格单元格（表格是 max-content 宽，格子里的字不折行）。
function hasLongCode(root) {
  const todo = [root];
  while (todo.length) {
    const node = todo.pop();
    if ((node.tagName === 'PRE' || node.tagName === 'TD' || node.tagName === 'TH') && hasLongLine(node.textContent)) return true;
    for (const kid of node.children ?? []) todo.push(kid);
  }
  return false;
}

const WEB_TIMEOUT_MS = 15_000;
const formatTime = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false });
const modified = ms => (ms === null ? '' : `修改于 ${formatTime(ms)}`); // 不知道修改时间就不写
export const lineCount = text => (text === '' ? 1 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

// source：内容的来源（view/source.mjs）；不传就用 read、media 建页内那一种。read 在会话换了时以 stale 错误拒绝。copy(text) 复制路径。
// actions：头部在「拷贝路径」旁额外加的按钮 [{ label, icon, run(path, button) }]，button 是被点的按钮（菜单用它定位），预览不知道它们做什么。
// copyInHead：false 时头部不放「拷贝路径」（iPhone 的拷贝路径在 ⋯ 菜单里），由页面调 copyPath()。
// back：给了就在头部最左边放「返回」（Mac 侧栏预览）；文件页和 iPhone 不传。
// titleInHead：false 时头部不放图标和文件名（页面外面已经显示了它们）。
// open(path, scroll) 带了要恢复的位置时，返回的 Promise 在「位置用上了」时变 true（正文到了、已设好位置；读取失败不算，位置留着等重试），
// 在「位置作废」时变 false（预览关了、改看别的文件）。读取被刷新、重载或 changed 作废时位置不丢：接替它的那次读取接着带上，用上才算完。
// reopen()（标签页：同一个文件又被打开一次）是后台刷新加同样的 Promise：正文还在（没变、换了新内容、更新失败留着旧的）算用上；正文没了，留着清掉时的位置等重试。
// 有一张图正直接用地址加载时不刷新，接着等它。
// 文件内查找（第 18.6 节、第 26.2 节）是预览自己的一部分，接在预览已有的生命周期上：open 换了文件、reload、stop、close 关查找；refresh 保留；release 不碰。
// 页面只负责入口：canFind（有显示着的文本才有，富文本预览也有）、openFind()（⌘F、iPhone 的「查找」菜单项）。consumed(event)：这个按键已经被菜单消费了（菜单开着时的 Esc）。
// selectionMenu(event, { path, text, startLine, endLine })：给了就接管正文里选中文字的右键（只有 Mac 传）；预览不知道菜单里是什么。
// 选区为空、或裁到正文里之后为空时不接管，走系统默认。内容和行号在这里取好，交出去之后和选区无关。
// media(path) → Promise<{ token, size, mtimeMs }>（第 20 节）：页内的音视频和图片经模块的本机流式服务显示，token 是这个视图的口令；token 为 null 表示宿主没有流式服务。
// HTML（html、htm、xhtml）读到字节后先 decodeHtmlBytes 解码，写回 result.text，预览和源码共用；解码失败退回源码（用读取时的 UTF-8 文本）并提示。
// Markdown 和 HTML 正文先挂载，渲染结果里有本地图片才取口令，到了再给还没地址的图片补 src（第 27.2 节）；口令任务和图片回调由「正文版本」持有，换了正文或退场就作废。能当场给地址的来源（source.files）渲染时就带上地址。
// 不传 media 就一律走分块读取（直接挂载预览的测试用）。
// 下面几项只有标签页传：findButton 头部放「查找」（有可查找的文字时才露出来）；offerRetry「文件已不存在」、取不到模型文件和音视频出错时也给「重试」；swapChanged 刷新发现音视频、模型变了直接换上新的；unpreviewableHint 不能预览时多说的一句；
// attachMedia(el, { url, path, size, say }) → 释放函数：音视频的内容由它接到元素上，say 显示它的进度；onMode() 用户换了显示方式（要重读的，读完再叫一次）。
// mountImage({ body, head, path }) → { load, cancel, dispose, direct }：图片由它读和画（view/picture.mjs，docs/design/phase-6.md 第 6 节），读用 source.blob(path, signal)；每次重读，不按大小判断没变。
// canOpenInCoda(path)、openInCoda(path)：「不预览」提示里的「用 Coda 打开」按钮，认不出的大文件内容是文字时头部也放一个；canOpenInCoda 缺省为假，不放按钮，动作由页面给。
// floating：只有标签页传（docs/design/phase-8.md 第 3 节）：不画头部，按钮是浮在右下角的图标，元信息是左下角的小字，更新失败和网页没出来是它们上面的一条提示，
// 读到第几行这类说明写在正文末尾；say(text) 是页面的短提示。头部才有的几样（返回、文件名、拷贝路径、actions、「用 Coda 打开」）这时都不画。
// embed() → Promise<{ url }>：标签页里能把这个 HTML 照网页原样显示时给（docs/design/phase-6.md 第 5 节）：头部是「网页／阅读／源码」，「网页」只读开头一段（问到整份的大小，按声明的深浅垫底），再把换回的地址放进框里。
// 3D 模型（第 21 节）：mountModel 挂查看器（默认 viewer3d.mjs，测试可换）。gltf、obj、stl、ply 的内容是文本时头部有「3D / 文本」切换，文本走分块读取。
export function mountPreview(el, { read, copy, actions = [], copyInHead = true, titleInHead = true, back = null, selectionMenu = null, consumed = () => false, media = null, source = pageSource({ read, media }), mountModel = mountViewer, openExternal = null, openRelative = null, copyEmail = null, canOpenInCoda = () => false, openInCoda = null, findButton = false, offerRetry = false, swapChanged = false, unpreviewableHint = null, attachMedia = null, mountImage = null, onMode = () => {}, embed = null, floating = null }) {
  const name = h('div', { class: 'pname truncate' }), meta = h('div', { class: 'pmeta caption secondary truncate' }, ' ');
  const fileIcon = h('span', { class: 'pico', 'aria-hidden': 'true' });
  // 图标按钮：可访问名称和 Mac 的悬停提示都是 label；没有图标的退回文字。
  const action = (label, glyph, run) => h('button', { class: glyph ? 'icon' : 'link', 'aria-label': label, title: label, onclick: run }, glyph ? icon(glyph, 18) : label);
  const copyPath = () => path !== null && copy(path);
  const retryButton = h('button', { class: 'link', onclick: () => load(!changed), hidden: true }, '重试');
  const codaButton = h('button', { class: 'link', onclick: () => openInCoda(path) }, '用 Coda 打开');
  const codaSlot = h('span', { class: 'pcoda', hidden: true }); // 要用时才放进按钮
  const body = h('div', { class: 'pbody', tabindex: '-1' }); // 可聚焦：关查找条后焦点回正文
  const modes = createModes();
  let modeButtons = [];
  const modeBar = floating ? h('span', { class: 'pfabs', hidden: true }) : h('div', { class: 'pmode', role: 'group', 'aria-label': '显示方式', hidden: true });
  const inspectSlot = h('div', { class: 'pinspect-slot', hidden: true });
  let gutterEl = null;
  const find = createFind({ body, gutterWidth: () => gutterEl?.offsetWidth ?? 0, version: () => bodyVersion, onToggle: () => { if (floating) paintFinder(); } });
  let held = null; // holdTop 正守着的位置；图片到齐、用户自己动了、跳到别处、开了查找就清掉
  const openFind = () => { held = null; find.open(); };
  // 浮着的「查找」亮不亮只看查找条开没开（「完成」、Esc、⌘F、换显示方式、重读都经过它），亮着的再点一次收起。
  const toggleFind = () => { if (!find.isOpen) return openFind(); find.close(); body.focus(); };
  const finder = findButton ? action('查找', 'search', floating ? toggleFind : openFind) : null;
  if (finder) finder.hidden = true;
  const paintFinder = () => {
    finder?.setAttribute('aria-pressed', String(find.isOpen));
    if (finder) finder.title = find.isOpen ? '收起查找' : '查找';
  };
  if (floating) paintFinder();
  const extra = actions.map(({ label, icon: glyph, run }) => { const button = action(label, glyph, () => path !== null && run(path, button)); return button; });
  const info = h('div', { class: 'pinfo caption secondary truncate', hidden: true });
  const warningText = h('span', {}), warning = h('div', { class: 'palert', role: 'status', hidden: true }, warningText, h('button', { class: 'link', onclick: () => load(!changed) }, '重试'));
  if (floating) {
    el.classList.add('floating');
    // 图标在 DOM 里排在正文前面，Tab 先到它们。
    el.replaceChildren(h('div', { class: 'pdock' }, info, h('div', { class: 'pfloat', role: 'group', 'aria-label': '显示方式' }, inspectSlot, modeBar, ...(finder ? [finder] : []))), find.el, body, warning);
    // 提示在时，正文末尾要多留出它和它下面的空（style.css），最后一行才滚得到它上面；它会折行，高度现量。
    new ResizeObserver(() => {
      const height = warning.offsetHeight; // 收起时是 0
      body.style.setProperty('--alert', height ? `calc(${height}px + var(--gap))` : '0px');
    }).observe(warning);
  } else {
    el.replaceChildren(h('div', { class: 'phead' }, ...(back ? [action('返回', 'back', back)] : []), ...(titleInHead ? [fileIcon] : []), h('div', { class: 'grow' }, ...(titleInHead ? [name] : []), meta), inspectSlot, modeBar, ...(finder ? [finder] : []), codaSlot, retryButton,
      ...(copyInHead ? [action('拷贝路径', 'copy', copyPath)] : []), ...extra), find.el, body);
  }
  find.done.addEventListener('click', () => { find.close(); body.focus(); });
  // 查找条的键盘：Esc 关（从查找条里关，焦点回正文；焦点在正文里，焦点留在正文）；⌘G、⇧⌘G 下一个、上一个。输入法组字中的按键不管，菜单消费掉的 Esc 不再处理。
  el.addEventListener('keydown', event => {
    if (!find.isOpen || event.isComposing) return;
    if (event.key === 'Escape' && consumed(event)) { event.preventDefault(); return; } // 菜单关掉的 Esc：查找输入框是 type=search，默认动作会清空它，要拦下
    if (event.key === 'Escape') {
      event.preventDefault();
      const fromBar = find.el.contains(document.activeElement);
      find.close();
      if (fromBar) body.focus();
    } else if (event.key?.toLowerCase() === 'g' && event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (event.shiftKey) find.prev(); else find.next();
    }
  });
  let textShown = false, pendingFind = null; // 现在显示的是不是文本（源码或富文本预览）；show() 换好的正文，等滚动位置设好再交给查找
  // size：显示着的文字是多大的文件；因为太大没交给 Coda 的，头部给出路。
  const setTextShown = (on, size) => {
    textShown = on;
    if (finder) finder.hidden = !on;
    const offer = on && tooBigToGuess(path, size) && canOpenInCoda(path);
    codaSlot.replaceChildren(...(offer ? [codaButton] : []));
    codaSlot.hidden = !offer;
  };
  let markLine = null, code = null; // 要标出来的行号；现在显示的源码 { el, lines, mark, at }，mark 是盖在上面的那一层，at 是其中标出来的那一行
  const drawMark = () => {
    if (!code) return;
    code.mark?.remove();
    code.mark = null;
    if (markLine === null) return;
    code.el.classList.add('marked');
    // 前面垫同样多的空行，和行号列同一套排版；按行高乘行数算，取整的误差会越积越大，几千行后标错行。
    code.at = h('span', { class: 'lmark' });
    code.mark = h('pre', { class: 'lmarks', 'aria-hidden': 'true' }, '\n'.repeat(Math.min(markLine, code.lines) - 1), code.at);
    code.el.append(code.mark);
  };
  // 摆到一个位置：{ top, left }，或者 { line }（源码里标着的那一行，停在上面三分之一处）。
  const place = to => {
    if (!to.line) { body.scrollTop = to.top; body.scrollLeft = to.left; return; }
    body.scrollTop = code?.mark ? Math.max(0, code.at.offsetTop - body.clientHeight / 3) : 0;
    body.scrollLeft = 0;
  };

  let path = null, token = 0, shown = null, objectUrl = null; // shown：当前显示的 { size, mtimeMs }
  let opens = 0, stoppedAt = -1; // 打开次数和上一次停止时的次数：释放只在停止之后没有再打开过时才做（返回的退场还没结束又打开了）
  let carry = null; // 待恢复的位置 { scroll, used, settle }：open、reopen 带进来，读取真正用上或作废后才清；scroll 为 null 时按换内容那一刻的位置
  const settle = used => { const c = carry; carry = null; c?.settle(used); };
  const carryFor = scroll => { const next = { scroll }; next.used = new Promise(done => { next.settle = done; }); carry = next; return next.used; };
  let metaText = ' ', metaTitle = '', stale = null, changed = false; // stale：后台刷新失败的原因，此时正文还是上次的；changed：正在播放的文件变了，等用户点「重载」
  let slow = false, webRefused = false; // slow：网页放进框里很久还没加载出来；webRefused：网页打不开，这才改看的阅读版
  // 更新失败、文件已变化和网页没出来的提示占用元信息那一行，重试（重载）按钮在头部，所以正文不会被顶动。
  const paintMeta = () => {
    if (floating) {
      const text = metaText.trim();
      info.textContent = text;
      info.hidden = !text;
      info.classList.toggle('loading', text.startsWith('读取中'));
      warning.hidden = stale === null && !slow;
      warningText.textContent = stale === null ? '网页还没加载出来' : `更新失败：${stale}`;
      return;
    }
    meta.textContent = stale ? `更新失败：${stale}` : changed ? '文件已变化' : slow ? '网页还没加载出来' : metaText;
    meta.title = stale ?? (changed ? '点「重载」按新内容重新播放' : slow ? '' : metaTitle);
    meta.classList.toggle('warn', stale !== null || changed || slow);
    retryButton.hidden = stale === null && !changed && !slow;
    retryButton.textContent = !stale && changed ? '重载' : '重试';
  };
  const setMeta = (text, title = '') => { metaText = text; metaTitle = title; stale = null; changed = false; slow = false; paintMeta(); };
  const setStale = reason => { stale = reason; paintMeta(); };
  let player = null; // 正在显示的音视频或图片元素
  let viewer = null; // 正在显示的 3D 模型视图：revoke 释放它，stop 只停加载和动画
  let picture = null; // mountImage 给的图片视图
  let lastResult = null, richFiles = null; // 富文本模式切换时复用已读正文和取到的地址
  let bodyVersion = 0; // 正文版本，只有这里持有：提交新正文（show 的 commit）和退场（revoke、stop）时加一；图片口令、图片回调、查找都引用它。读取代次是 token
  const paintMode = () => {
    const items = modes.buttons();
    if (items.length === 0) { modeBar.hidden = true; return; }
    const { group } = modes.state();
    // 浮着的图标不画第一项（平常的样子）：亮着的再点一次就回到它。
    const [usual, ...others] = items, drawn = floating ? others : items;
    if (modeBar.dataset.group !== group) {
      modeBar.dataset.group = group;
      modeButtons = drawn.map(({ value, label }) => ({
        value,
        button: floating ? action(label, value === 'preview' ? 'book' : 'source', () => setMode(modes.state().mode === value ? usual.value : value))
          : h('button', { class: 'link', onclick: () => setMode(value) }, label),
      }));
      modeBar.replaceChildren(...modeButtons.map(({ button }) => button));
    }
    modeBar.hidden = false;
    for (const { value, label, pressed } of drawn) {
      const { button } = modeButtons.find(entry => entry.value === value);
      button.setAttribute('aria-pressed', String(pressed));
      if (floating) button.title = pressed ? { web: '回到网页', rich: '回到预览', model: '回到 3D' }[group] : label;
    }
  };
  // 把 show() 换好的正文交给查找（顺序：换正文 → 设好滚动位置 → 重建查找）。keepPosition：后台刷新沿用旧位置；预览和源码之间切换取第 1 处。
  const feedFind = keepPosition => { if (pendingFind) find.setContent(pendingFind.el, pendingFind.text, { rich: pendingFind.rich, highlight: pendingFind.highlight, keepPosition }); };
  function setMode(next) {
    const before = modes.state().mode;
    if (path === null || !modes.select(next)) return;
    webRefused = false;
    paintMode();
    onMode();
    if (next !== 'web' && modes.state().group !== 'model' && lastResult) {
      const prevStale = stale;
      try { show(lastResult, richFiles ?? undefined); } catch (error) { modes.select(before); paintMode(); setStale(error.message); return; } // 渲染失败：模式回到和画面一致
      if (prevStale !== null) setStale(prevStale);
      body.scrollTop = 0; body.scrollLeft = 0;
      feedFind(false);
      return;
    }
    load(false).then(onMode); // 重读时正文是清掉的，读完再叫一次
  }
  let detach = null; // attachMedia 给的释放函数
  const stopMedia = () => {
    detach?.();
    detach = null;
    if (!player) return;
    player.pause?.(); player.removeAttribute('src'); player.load?.();
    player = null;
  };
  let webTimer = null; // 等网页 load 的计时器
  const stopWeb = () => {
    clearTimeout(webTimer);
    body.classList.remove('web');
  };
  // retire 为假：show 的挂载，版本等挂载成功、提交时再加；其余调用（退场、换成别的画面）立即加。
  const revoke = (retire = true) => { if (retire) bodyVersion++; code = null; stopWeb(); stopMedia(); picture?.dispose(); picture = null; viewer?.dispose(); viewer = null; inspectSlot.replaceChildren(); inspectSlot.hidden = true; if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null; };
  const codaAction = () => (canOpenInCoda(path) ? { label: '用 Coda 打开', run: () => openInCoda(path) } : null); // 不预览的提示里给出路：交给 Coda 打开
  const codaHint = size => (canOpenInCoda(path) && tooBigToGuess(path, size) ? 'Coda 要读完整个文件才知道能不能打开。' : unpreviewableHint);
  const notice = (title, detail, action, hint = null) => body.replaceChildren(h('div', { class: 'empty' },
    h('p', {}, title), detail ? h('p', { class: 'secondary' }, detail) : null, hint ? h('p', { class: 'secondary' }, hint) : null,
    action ? h('button', { class: 'link', onclick: action.run }, action.label) : null));

  // 显示一份读到的内容（第 27.2 节）：先造好、挂上，挂载没抛错才一并提交 lastResult、shown、模式和元信息。
  // 预览抛错就退回源码并提示；源码也抛错则什么都不提交，异常交给调用方（旧画面和旧元信息原样留着）。
  // files：已经有地址对象时图片立刻带地址（来源能当场给，或预览和源码之间切换）；没有就先挂正文，之后补（supplyImages）。
  function show(result, files = source.files ?? null) {
    const isText = result.kind === ContentKind.TEXT;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    const lines = isText ? `${lineCount(result.text)} 行` : '';
    const title = modified(result.mtimeMs);
    const commit = (note, pending = null, gutter = null, hover = '') => {
      bodyVersion++;
      lastResult = result;
      setTextShown(isText, result.size);
      pendingFind = pending;
      gutterEl = gutter;
      if (!isText) find.close(); // 图片、二进制不能查找；源码和富文本预览都能
      shown = { size: result.size, mtimeMs: result.mtimeMs, bytes: result.bytes };
      // 元信息：目录 · 行数 · 大小；根目录下的文件没有目录，非文本没有行数。修改时间放进 title。
      // 「网页打不开」放最前：窄屏上这一行会截断，排在后面就看不到了。
      if (!floating) return setMeta([webRefused ? '网页打不开，改看阅读版' : '', dir, lines, formatSize(result.size), note].filter(Boolean).join(' · '), [title, hover].filter(Boolean).join('\n'));
      setMeta('');
      // 在 .code、.md 外面：查找找不到它，选区不带它。
      if (note) body.append(h('p', { class: 'pnote caption secondary' }, note));
    };
    // 有长行：上色按它判断，查找也用同一个结果（不再扫一遍正文）：长行里注册高亮会让浏览器同步重画整行（源码和富文本里不折行的代码块都一样），所以只计数、导航、滚动。
    const longLine = isText && hasLongLine(result.text);
    const truncated = result.truncated ? `只显示前 ${formatSize(TEXT_LIMIT)}` : '';
    let fellBack = isText && modes.isRichPreview() && result.decodeFailed === true;
    if (isText && modes.isRichPreview() && !fellBack) {
      try {
        const mine = bodyVersion + 1, images = []; // mine：提交时正文版本加一后就是这一份
        const resolveImage = files ? rel => files.url(rel) : source.media ? () => null : null;
        const options = {
          basePath: path, resolve: source.resolve, resolveImage, onOpenExternal: openExternal, onOpenRelative: openRelative, onCopyEmail: copyEmail ?? (email => copy(email)),
          isCurrent: () => bodyVersion === mine,
        };
        let md, note = truncated, hover = '', plainOnly = longLine;
        if (openCategoryOf(path) === OpenCategory.HTML) {
          const page = renderHtml(result.text, { ...options, onViewSource: () => { if (bodyVersion === mine) setMode('source'); } });
          md = page.node;
          images.push(...page.images.filter(({ img }) => img.getAttribute('src') === null));
          note = [truncated, floating ? '静态预览：不运行脚本，样式和布局已简化' : '静态预览'].filter(Boolean).join('，');
          hover = ['静态预览：不运行脚本，不加载外部资源，样式和布局已简化，完整内容切到「源码」看。', page.title && `标题：${page.title}`].filter(Boolean).join('\n');
          plainOnly = hasLongCode(md); // 不折行的只有代码块；HTML 源码常是压成一行的，不能按源码判断
        } else md = renderMarkdown(result.text, { ...options, onLocalImage: entry => { if (entry.img.getAttribute('src') === null) images.push(entry); } });
        if (selectionMenu) md.addEventListener('contextmenu', event => onSelect(event, md, false));
        revoke(false);
        body.replaceChildren(md);
        commit(note, { el: md, text: null, rich: true, highlight: !plainOnly }, null, hover);
        if (images.length > 0) supplyImages(mine, images);
        return;
      } catch { fellBack = true; }
    }
    if (isText) {
      // 高亮：认得出语言才试；超过上限不试，库或解析出错就退回纯文本，都在元信息里注明。认不出语言的不加说明。
      const language = languageOf(path.split('/').pop());
      // 先判大小，超过只写「不高亮」；没超再判行长。
      const skip = !language ? '' : result.bytes.length > HIGHLIGHT_LIMIT ? '不高亮' : longLine ? '行太长，不高亮' : '';
      const colored = language && !skip ? highlight(result.text, language) : null;
      const plain = !language ? '' : skip || (colored ? '' : '没能高亮');
      const gutter = h('pre', { class: 'gutter', 'aria-hidden': 'true' }, Array.from({ length: lineCount(result.text) }, (_, i) => i + 1).join('\n'));
      const text = h('pre', { class: 'text selectable' }, ...(colored ? [] : [result.text]));
      if (colored) appendAll(text, colored);
      if (selectionMenu) text.addEventListener('contextmenu', event => onSelect(event, text, true));
      revoke(false);
      const view = h('div', { class: 'code' }, gutter, text);
      body.replaceChildren(view);
      code = { el: view, lines: lineCount(result.text), mark: null };
      drawMark();
      const fell = fellBack ? '预览出错，改显示源码' : '';
      commit([truncated, plain, floating ? '' : fell].filter(Boolean).join('，'), { el: text, text: result.text, rich: false, highlight: !longLine }, gutter);
      if (fellBack) { modes.select('source'); paintMode(); floating?.say(fell); } // 按钮和显示一致；再点「预览」就是重试
    } else if (result.kind === ContentKind.IMAGE && result.bytes.length > 0) {
      const url = URL.createObjectURL(new Blob([result.bytes], { type: imageType(path) }));
      revoke(false);
      objectUrl = url;
      body.replaceChildren(h('div', { class: 'image' }, h('img', { src: url, alt: path, draggable: 'false' })));
      commit('');
    } else {
      const big = result.kind === ContentKind.IMAGE ? `图片超过 ${formatSize(IMAGE_LIMIT)}，不预览。` : '二进制文件，不预览。';
      revoke(false);
      notice(big, [formatSize(result.size), modified(result.mtimeMs)].filter(Boolean).join('，'), codaAction(), codaHint(result.size));
      commit('');
    }
  }

  // 图片口令（第 27.2 节第 6 步）：正文已经挂上，这时才取口令，拿到后给这一版里还没设地址的图片补 src。
  // 持有者是正文版本：换了正文、切了模式、停了，晚到的结果整个丢掉（也不记进 richFiles）。
  // 失败或超时：沿用上一次的地址，没有就换成占位。给不出地址（宿主没有流式服务）也是占位。
  async function supplyImages(mine, images) {
    let granted = null, failed = false;
    try { granted = (await source.media(path))?.files ?? null; } catch { failed = true; }
    if (bodyVersion !== mine) return;
    if (!failed) richFiles = granted;
    for (const { img, path: rel, fail } of images) {
      if (img.getAttribute('src') !== null) continue;
      if (richFiles !== null) img.setAttribute('src', richFiles.url(rel)); else fail();
    }
  }

  function onSelect(event, text, withLines = true) {
    const picked = withLines ? clippedSelection(text) : clippedRichSelection(text);
    if (!picked) return;
    event.preventDefault();
    selectionMenu(event, withLines
      ? { path, text: picked.text, ...linesOf(text.textContent, picked.start, picked.start + picked.text.length) }
      : { path, text: picked.text });
  }

  function clearMarkdownState() {
    lastResult = null;
    richFiles = null;
    modes.content(false);
    paintMode();
  }

  function failure(error, silent, retry) {
    if (error.stale) return;
    // 文件没了（后台刷新发现）：先释放，正文被换掉后，播放中的音视频和 3D 的画布不能继续占着。
    if (error.code === ErrorCode.NOT_FOUND) { if (carry) carry.scroll ??= { top: body.scrollTop, left: body.scrollLeft }; revoke(); shown = null; clearMarkdownState(); setTextShown(false); find.clearContent(); setMeta(' '); return notice('文件已不存在', path, offerRetry ? { label: '重试', run: retry } : null); }
    if (silent && shown) { // 后台刷新失败：保留正文，提示原因
      if (shown.meta) [metaText, metaTitle] = shown.meta; // 图片重读时小字换成了「读取中」，画面还是旧的
      setStale(error.message);
      return settle(true);
    }
    clearMarkdownState();
    setTextShown(false);
    find.clearContent(); // 整页重读失败：标记清掉，计数写「—」，之后再读成功就重新找
    setMeta(' ');
    notice('读不到这个文件', error.message, { label: '重试', run: retry });
  }

  const mediaMeta = size => [path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', formatSize(size)];
  const line = parts => parts.filter(Boolean).join(' · ');
  const setMetaText = (text, title) => { metaText = text; metaTitle = title; paintMeta(); }; // 只换文字（时长到了），不清更新失败和文件已变化的提示
  const unplayable = (size, mtimeMs, title, action = codaAction()) => {
    stopMedia();
    if (floating) setMeta(''); // 说明里写了大小
    notice(title, [formatSize(size), modified(mtimeMs)].filter(Boolean).join('，'), action, codaHint(size));
  };

  // 图片和音视频：地址由来源给，元素自己按需取，不经分块读取（第 20 节）。
  function showMedia(kind, { files, size, mtimeMs }) {
    revoke();
    setTextShown(false); find.close(); pendingFind = null;
    shown = { size, mtimeMs };
    const parts = mediaMeta(size), title = modified(mtimeMs);
    setMeta(line(parts), title);
    const el = kind === 'image' ? h('img', { alt: path, draggable: 'false' }) : h(kind, { controls: '', playsinline: '', preload: 'metadata' });
    // 打开以后才出错的，分不清是读不到还是放不了：标签页再给一个「重试」。
    el.addEventListener('error', () => { if (player === el) unplayable(size, mtimeMs, '这台设备放不了这种格式', offerRetry ? { label: '重试', run: () => load(false) } : codaAction()); });
    if (kind !== 'image') el.addEventListener('loadedmetadata', () => { if (player === el && Number.isFinite(el.duration)) setMetaText(line([...parts, formatDuration(el.duration)]), title); });
    player = el;
    const note = attachMedia && kind !== 'image' ? h('p', { class: 'caption secondary' }) : null;
    body.replaceChildren(h('div', { class: kind === 'image' ? 'image' : 'media' }, el, note));
    const url = files.url(path, `${size}-${mtimeMs}`);
    if (note) detach = attachMedia(el, { url, path, size, say: text => { note.textContent = text; } });
    else el.src = url;
  }

  // 3D 模型：查看器自己取字节、解析、渲染（第 21 节）。
  function showModel(granted) {
    const { size, mtimeMs } = granted;
    revoke();
    setTextShown(false); find.close(); pendingFind = null;
    shown = { size, mtimeMs };
    const parts = mediaMeta(size), title = modified(mtimeMs);
    setMeta(line(parts), title);
    const mine = viewer = mountModel({ ...granted, body, head: inspectSlot, path, resolve: source.resolve, version: `${size}-${mtimeMs}`, hint: unpreviewableHint, retry: offerRetry ? () => load(false) : null, onFail: () => {
      if (floating && viewer === mine) setMetaText('', title);
    }, onMeta: extra => {
      if (viewer !== mine) return;
      // 浮着时 UV 的通道和范围只写在画布上面那一条。
      const full = line([...parts, ...(floating ? extra.slice(0, 2) : extra)]);
      setMetaText(full, line([extra[2], title]));
      if (floating) paintInspect();
    } });
  }

  // 「检视」是查看器放进槽里的原生选择框：浮着时它透明地盖在图标上，系统的选单不变。
  const inspectIcon = floating && icon('shade', 16);
  function paintInspect() {
    const [select] = inspectSlot.querySelectorAll('select');
    if (!select) return;
    if (inspectSlot.children.length === 1) inspectSlot.prepend(inspectIcon);
    select.title = '检视';
    inspectSlot.classList.toggle('on', select.value !== 'material');
  }

  // 标签里的图片：每次都重读（大小一样也可能变了），新的解好了才换掉旧的，倍数和位置由它接着。
  async function loadPicture({ files, size, mtimeMs }, mark) {
    picture ??= mountImage({ body, head: inspectSlot, path });
    setMetaText('读取中…', modified(mtimeMs));
    const drawn = await picture.load({ address: files.url(path), bytes: size, read: signal => source.blob(path, signal) });
    if (!mark()) return;
    shown = { size, mtimeMs };
    if (!drawn) {
      revoke();
      notice('这张图片显示不出来', null, { label: '重试', run: () => load(false) }, unpreviewableHint);
    }
    const pixels = drawn && !drawn.vector ? `${drawn.width} × ${drawn.height}` : '';
    setMeta(floating && !drawn ? '' : line([pixels, ...mediaMeta(size)]), modified(mtimeMs));
    shown.meta = [metaText, metaTitle];
    settle(true);
  }

  // 媒体文件（按扩展名）：返回 true 表示已经处理（显示、提示或已作废），false 表示这个文件走分块读取（宿主没有流式服务时的图片和模型，模型选了看文本时）。
  // 刷新不打断播放：音视频和模型变了只在元信息行提示「文件已变化」，点「重载」才换（swapChanged 的直接换，那里的刷新都是用户自己点的）；图片和提示页变了直接换。
  async function loadMedia({ kind, preview }, silent, mark) {
    if (kind === 'model' && modes.state().mode === 'text') return false;
    const granted = await source.media(path);
    if (!mark()) return true;
    const { files, size, mtimeMs } = granted;
    if (files === null && preview && (kind === 'image' || kind === 'model')) return false;
    if (kind === 'image' && mountImage) { await loadPicture(granted, mark); return true; }
    if (silent && shown) {
      if (shown.size === size && shown.mtimeMs === mtimeMs) { changed = false; setStale(null); settle(true); return true; }
      if (!swapChanged && ((player && kind !== 'image') || (viewer && kind === 'model'))) { changed = true; paintMeta(); return true; }
    }
    if (kind === 'model') { // 内容是不是文本，用模块现有的判断（读第一块）；不经查看器，没有 WebGL 的设备上文本模型也能切到文本看
      const first = mayBeText(path) ? await source.read(path, 0) : null;
      if (!mark()) return true; // 先核对作废，再动共享状态
      modes.capability(first !== null && offersTextView(path, first.kind));
      paintMode();
    }
    const keep = carry?.scroll ?? (silent ? { top: body.scrollTop, left: body.scrollLeft } : { top: 0, left: 0 });
    if (preview && files !== null) { if (kind === 'model') showModel(granted); else showMedia(kind, granted); } else {
      revoke();
      setTextShown(false); find.close(); pendingFind = null;
      shown = { size, mtimeMs };
      setMeta(line(mediaMeta(size)), modified(mtimeMs));
      unplayable(size, mtimeMs, preview ? '这个版本的 Coda 不能预览音视频' : '这种格式不能预览');
    }
    place(keep);
    settle(true);
    return true;
  }

  // 「网页」：先读开头一段（文件在不在、多大、声明的深浅），再要地址放进框里。没有正文，位置和查找都没有。
  async function loadWeb(silent, mark) {
    setTextShown(false); find.close(); pendingFind = null;
    const { data, size, mtimeMs } = await source.read(path, 0);
    if (!mark()) return;
    let url;
    try { ({ url } = await embed()); } catch {
      if (!mark()) return;
      modes.select('preview');
      webRefused = true;
      paintMode();
      floating?.say('网页打不开，改看阅读版');
      await load(false);
      return onMode();
    }
    if (!mark()) return;
    revoke();
    shown = { size, mtimeMs };
    setMeta('读取中…');
    const frame = h('iframe', { class: `web ${backingOf(atob(data))}`, title: path }); // 声明都是 ASCII，按字节看就行
    // load 只当「出来了」用（可能来不止一次）；它只改平时的文字，不动「更新失败」。
    const version = bodyVersion;
    frame.addEventListener('load', () => {
      if (bodyVersion !== version) return;
      clearTimeout(webTimer);
      slow = false;
      setMetaText(floating ? '' : line(mediaMeta(size)), modified(mtimeMs));
    });
    webTimer = setTimeout(() => { slow = true; paintMeta(); }, WEB_TIMEOUT_MS);
    frame.src = url;
    body.classList.add('web');
    body.replaceChildren(frame);
    settle(true);
  }

  // silent：刷新。没变化不重画；变了就换内容，并尽量留在原来的滚动位置；有待恢复的位置时用它。
  async function load(silent) {
    const mine = ++token, mark = () => mine === token;
    picture?.cancel();
    if (!silent) { shown = null; modes.reload(); clearMarkdownState(); setTextShown(false); find.clearContent(); setMeta('读取中…'); revoke(); body.replaceChildren(); }
    try {
      if (modes.state().mode === 'web') return await loadWeb(silent, mark);
      const kind = source.media && mediaOf(path);
      if (kind && await loadMedia(kind, silent, mark)) return;
      const result = await readFile(offset => source.read(path, offset), {
        prev: silent ? shown : null, cancelled: () => !mark(),
        onProgress: (got, total) => { if (mark() && !silent && total > TEXT_LIMIT / 4) setMeta(`读取中 ${formatSize(got)} / ${formatSize(total)}`); },
      });
      if (!mark() || result.cancelled) return;
      if (result.same) { setStale(null); return settle(true); }
      if (result.kind === ContentKind.TEXT && openCategoryOf(path) === OpenCategory.HTML) {
        try { result.text = decodeHtmlBytes(result.bytes, result.truncated); } catch { result.decodeFailed = true; }
      }
      // 刷新留在原位；整页重读（打开、重载、重试）没有要恢复的位置就明确从头开始，不靠清空正文后滚动条自己归零。
      const keep = carry?.scroll ?? (silent ? { top: body.scrollTop, left: body.scrollLeft } : { top: 0, left: 0 });
      modes.content(result.kind === ContentKind.TEXT);
      paintMode();
      show(result);
      place(keep);
      // 顺序：换正文 → 设好滚动位置 → 重建查找（刷新和换正文时查找不滚动，不盖掉恢复）
      feedFind(true);
      settle(true);
    } catch (error) {
      if (mark()) failure(error, silent, () => load(false)); // 失败不算用上：待恢复的位置留着，重试或之后的刷新成功才用、才清
    }
  }

  return {
    // scroll 也可以是 { line }（摆到那一行）。mode：上次看的显示方式；line：要标出来的行号。
    open(next, scroll = null, { mode = null, line = null } = {}) {
      settle(false);
      if (next !== path) find.close(); // 换了文件就关查找，不靠调用方先 stop()
      opens++;
      markLine = line;
      if (next !== path) { modes.open(openCategoryOf(next), mode, embed !== null); lastResult = null; richFiles = null; webRefused = false; paintMode(); } // 换了文件：重置模式与缓存
      path = next;
      const base = next.split('/').pop();
      name.textContent = base;
      name.title = next;
      fileIcon.replaceChildren(icon(iconFor({ kind: EntryKind.FILE, name: base }), 22));
      const used = scroll ? carryFor(scroll) : null;
      const read = load(false);
      return used ?? read;
    },
    copyPath,
    refresh() { return path === null ? undefined : load(true); },
    // 前一次的位置还没用上（第一次还没读完、上次没读到）就接着等那一次。
    // line：这次要去的行号。「网页」里没有正文，直接换到源码读，不先重新加载网页（里面的脚本会再跑一遍）。
    reopen(line = null) {
      const used = carry?.used ?? carryFor(null);
      if (line !== null && modes.state().mode === 'web') setMode('source'); else if (!picture?.direct) load(true); // 再下一份停不下前一份
      return used;
    },
    // 内容的来源变了（根目录换了位置）：旧正文不能留，也不能按元数据判断「没变」。
    reload() { find.close(); return path === null ? undefined : load(false); }, // 来源变了：查找也关
    // 停止（逻辑关闭，立即）：不再读、不再刷新，待恢复的位置结算；画面（正文、图片的 URL）留着，由 release 在退场结束时清掉。
    stop() { settle(false); player?.pause?.(); viewer?.cancel(); token++; bodyVersion++; path = null; shown = null; lastResult = null; richFiles = null; setTextShown(false); find.close(); stoppedAt = opens; },
    // 释放（画面）：停止之后又打开过就什么都不做。
    release() {
      if (stoppedAt !== opens) return; // 停止之后又打开过（打开次数变了）：这一屏是新的，不是退场的旧页
      setMeta(' ');
      revoke();
      body.replaceChildren();
    },
    // 停止并立即释放：换会话、换根目录、Mac，以及没有过渡的所有关闭。
    close() { this.stop(); this.release(); },
    // 已停止的预览没有位置：保存状态时按 0 算，同关闭后清空正文的结果。
    // holdTop 守着的时候报要回到的位置：实际位置可能被夹短了，记下它就盖掉了原来的。
    scroll: () => (path === null ? { top: 0, left: 0 } : { top: held?.version === bodyVersion ? held.top : body.scrollTop, left: body.scrollLeft }),
    onScroll: fn => body.addEventListener('scroll', fn, { passive: true }),
    // 到第 line 行：HTML 换到源码看那一行；Markdown 从头开始；其他源码滚过去标出来。
    toLine(line) {
      held = null;
      markLine = line;
      if (modes.state().mode === 'web') return; // 读正文的时候人自己换回了「网页」：听后来的
      if (openCategoryOf(path) === OpenCategory.HTML) setMode('source');
      drawMark();
      place(openCategoryOf(path) === OpenCategory.MARKDOWN ? { top: 0, left: 0 } : { line });
    },
    get mode() { return modes.state().mode; },
    // 屏幕上有没有正文（重读还没回来、更新失败时旧正文算有）；有正文时位置已经摆好，scroll() 可以记。
    get hasBody() { return shown !== null; },
    // 恢复的位置是图片都排好以后量的：这一版正文里还没到的图片让它立刻加载，每到一张重新摆一次。图片可能几秒后才到，
    // 全部到了或加载失败就不用再守，期间用户动过也不再管。
    holdTop(top) {
      const pending = [...body.querySelectorAll('img')].filter(image => !image.complete);
      let waiting = pending.length;
      if (waiting === 0) return;
      const mine = held = { version: bodyVersion, top };
      for (const type of ['pointerdown', 'wheel', 'touchstart', 'keydown']) body.addEventListener(type, () => { held = null; }, { once: true, passive: true });
      const arrived = () => {
        if (held !== mine || bodyVersion !== mine.version) return;
        body.scrollTop = top;
        if (--waiting === 0) held = null;
      };
      for (const image of pending) {
        image.loading = 'eager';
        image.addEventListener('load', arrived, { once: true });
        image.addEventListener('error', arrived, { once: true });
      }
    },
    get path() { return path; },
    // 文件内查找的入口：有显示着的文本（或查找条已经开着）才有；Markdown 预览里直接在渲染后的正文里找，不切模式。
    get canFind() { return path !== null && (textShown || find.isOpen); },
    get findOpen() { return find.isOpen; },
    openFind() {
      if (!this.canFind) return false;
      openFind();
      return true;
    },
    closeFind() { find.close(); },
    find,
  };
}
