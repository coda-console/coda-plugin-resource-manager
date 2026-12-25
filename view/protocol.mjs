// 模块和页面共用的消息格式与上限。只用浏览器和 Node 都有的东西。
import {
  DOCKERFILE_NAMES, ENV_NAMES, GIT_NAMES, LICENSE_NAMES, MAKEFILE_NAMES, MARKDOWN_EXTS, RUBY_NAMES,
  basenameLower, isEnvName,
} from './lookup.mjs';

// 宿主按 JSON.stringify({ message }).length 计量，超过的消息会被丢弃。
export const MESSAGE_LIMIT = 128 * 1024;
export const CHUNK_BYTES = 64 * 1024;
// 目录一页的上限（序列化后的 UTF-8 字节，含信封）；信封（类型、代次、请求号、游标）留给下面这些字节。
export const PAGE_BYTES = 96 * 1024;
export const ENVELOPE_BYTES = 4096;
export const TEXT_LIMIT = 1024 * 1024;
export const IMAGE_LIMIT = 8 * 1024 * 1024;
// 前这么多字节里有 NUL 就当二进制（照 Coda 判断二进制的惯例）。
export const SNIFF_BYTES = 8000;
export const REQUEST_ID_MAX = 64;
// 输入框草稿的文字上限（UTF-16 单元）；拼完超过就不写。
export const DRAFT_LIMIT = 100_000;
// 文件名搜索（设计见 docs/design/phase-3.md 第 18 节）：搜索词去掉首尾空白后的长度上限（UTF-16 单元）、结果条数上限。
export const QUERY_MAX = 256;
export const SEARCH_RESULTS = 500;

export const Type = Object.freeze({
  HELLO: 'hello', REFRESH: 'refresh', LIST: 'list', READ: 'read', STAT: 'stat', DIR_SIZE: 'dir_size', ADD_TEXT: 'add_text',
  SEARCH: 'search', MEDIA: 'media', ADDRESS: 'address',
  DIR_SIZE_CANCEL: 'dir_size_cancel', SEARCH_CANCEL: 'search_cancel', // 没有回答
  SESSION: 'session', ROOT: 'root', CHANGED: 'changed',
  LISTED: 'listed', CHUNK: 'chunk', STATTED: 'statted', SIZED: 'sized', ADDED: 'added', SEARCHED: 'searched', MEDIA_GRANTED: 'media_granted', ADDRESSED: 'addressed',
});

// 请求 → 回答的类型。模块回答、页面分发都查这一张。
export const ReplyOf = Object.freeze({
  [Type.LIST]: Type.LISTED, [Type.READ]: Type.CHUNK, [Type.STAT]: Type.STATTED,
  [Type.DIR_SIZE]: Type.SIZED, [Type.ADD_TEXT]: Type.ADDED, [Type.SEARCH]: Type.SEARCHED, [Type.MEDIA]: Type.MEDIA_GRANTED,
  [Type.ADDRESS]: Type.ADDRESSED,
});
export const isReply = type => Object.values(ReplyOf).includes(type);

export const RootState = Object.freeze({ READY: 'ready', NONE: 'none', PREPARING: 'preparing', GONE: 'gone' });

export const ErrorCode = Object.freeze({
  NO_ROOT: 'no_root', INVALID_PATH: 'invalid_path', OUTSIDE_ROOT: 'outside_root', NOT_FOUND: 'not_found',
  NOT_DIR: 'not_dir', NOT_FILE: 'not_file', DENIED: 'denied', CURSOR_EXPIRED: 'cursor_expired',
  INVALID_OFFSET: 'invalid_offset', INVALID_SORT: 'invalid_sort', TOO_LARGE: 'too_large', IO: 'io_error',
  DRAFT_FAILED: 'draft_failed', DRAFT_TOO_LONG: 'draft_too_long', INVALID_QUERY: 'invalid_query',
});

// 目录排序：值是下面四种之一，缺省（请求不带 sort）是名称。方向由排序键决定，只在 lib/tree.mjs 里定义一处。
export const SortKey = Object.freeze({ NAME: 'name', KIND: 'kind', DATE: 'date', SIZE: 'size' });
export const DEFAULT_SORT = SortKey.NAME;
// 是四种之一的返回它，否则 null（含旧版本保存过的 { key, desc } 对象）。
export const parseSort = raw => (Object.values(SortKey).includes(raw) ? raw : null);

// 目录条目的 kind：dir、file；link 是指向工作目录外或已失效的链接；other 是不能打开的（套接字、名字含控制字符等）。
// 指向工作目录内的链接按目标显示成 dir 或 file，并带 link: true。
// 条目还可带整数 size（只有文件有）和 mtimeMs（向下取整）；读不到时不带。
export const EntryKind = Object.freeze({ DIR: 'dir', FILE: 'file', LINK: 'link', OTHER: 'other' });
// 文件块的 kind。
export const ContentKind = Object.freeze({ TEXT: 'text', IMAGE: 'image', BINARY: 'binary' });

const IMAGE_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
};

// 按扩展名给出图片的 MIME 类型，不是图片返回 null。
export function imageType(name) {
  const dot = String(name).lastIndexOf('.');
  return dot < 0 ? null : IMAGE_TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

// 音视频和图片走模块的本机流式服务（设计见 docs/design/phase-3.md 第 20 节）：扩展名 → [种类, MIME 类型]，页面决定怎么显示、模块决定服务哪些，都查这一张。
const MEDIA_TYPES = {
  mp3: ['audio', 'audio/mpeg'], m4a: ['audio', 'audio/mp4'], aac: ['audio', 'audio/aac'], wav: ['audio', 'audio/wav'], flac: ['audio', 'audio/flac'],
  ogg: ['audio', 'audio/ogg'], opus: ['audio', 'audio/ogg'], aiff: ['audio', 'audio/aiff'], aif: ['audio', 'audio/aiff'], caf: ['audio', 'audio/x-caf'],
  mp4: ['video', 'video/mp4'], m4v: ['video', 'video/x-m4v'], mov: ['video', 'video/quicktime'], webm: ['video', 'video/webm'],
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], gif: ['image', 'image/gif'], webp: ['image', 'image/webp'],
  svg: ['image', 'image/svg+xml'], avif: ['image', 'image/avif'], heic: ['image', 'image/heic'], heif: ['image', 'image/heif'],
  bmp: ['image', 'image/bmp'], tif: ['image', 'image/tiff'], tiff: ['image', 'image/tiff'],
  // 3D 模型（第 21 节）：页面用 three.js 画，字节同样经流式服务取。
  glb: ['model', 'model/gltf-binary'], gltf: ['model', 'model/gltf+json'], stl: ['model', 'model/stl'], obj: ['model', 'model/obj'],
  ply: ['model', 'model/ply'], '3mf': ['model', 'model/3mf'],
};
// 模型的伴随文件：服务要供应（gltf 的 .bin、obj 的 .mtl），但页面不把它们当媒体预览（.mtl 仍是文本，.bin 仍是二进制）。
const COMPANION_TYPES = { bin: 'application/octet-stream', mtl: 'text/plain; charset=utf-8' };
// 文件打开偏好的类别：打开方式按类别记忆，没记过的默认值见下面的 defaultOpenWith。
export const OpenCategory = Object.freeze({
  MARKDOWN: 'markdown',
  HTML: 'html',
  DOCUMENT: 'document', // PDF / Office / iWork
  IMAGE: 'image',
  SVG: 'svg', // 单独一类：给 SVG 换打开方式不影响别的图片；没单独选过时跟着给图片选过的走
  AUDIO: 'audio',
  VIDEO: 'video',
  MODEL: 'model',
  TEXT: 'text', // 代码、纯文本及其他文件
});
export const OpenWith = Object.freeze({ INLINE: 'inline', CODA: 'coda' });
// 白板：名字以 .board.json 结尾且前面有字，区分大小写（Coda Artifacts 同样区分）。
export const isBoard = path => /[^/]\.board\.json$/.test(path);
const HTML_EXTS = new Set(['html', 'htm', 'xhtml']);
const DOCUMENT_EXTS = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key']);
// 按文本认得的扩展名（mtl 是 obj 的材质文件，本身是文本）。
const CODA_TEXT_EXTS = new Set([
  'txt', 'text', 'rtf', 'csv', 'tsv', 'json', 'jsonc', 'json5', 'yaml', 'yml', 'xml', 'xhtml', 'plist', 'html', 'htm', 'css', 'scss', 'sass', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'py', 'pyw', 'pyi', 'go', 'rs', 'swift', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'cxx',
  'hpp', 'hh', 'm', 'mm', 'cs', 'php', 'rb', 'erb', 'lua', 'r', 'pl', 'pm', 'dart', 'scala', 'vue', 'sh', 'bash', 'zsh', 'fish', 'mk', 'dockerfile',
  'diff', 'patch', 'graphql', 'gql', 'sql', 'toml', 'ini', 'cfg', 'mod', 'sum', 'gradle', 'lock', 'log',
  'mtl',
]);
// 常见无后缀或点开头的文本/配置文件名（共享部分来自 view/lookup.mjs，与 icons.mjs / languages.mjs 同一事实来源）。
const CODA_TEXT_NAMES = new Set([
  ...GIT_NAMES, ...ENV_NAMES, ...LICENSE_NAMES, ...RUBY_NAMES, ...MAKEFILE_NAMES, ...DOCKERFILE_NAMES,
  'readme', 'changelog', 'contributing', 'authors', 'vagrantfile', 'procfile',
  '.editorconfig', '.npmrc', '.nvmrc', '.dockerignore', '.prettierrc', '.eslintrc', '.babelrc',
]);
// 查证过 Coda 播放器不支持的视频：按扩展名直接不预览，不读字节（mkv 容器不支持，avi 的 canPlayType 说 maybe 但实际报错）。
const NO_PREVIEW = new Set(['mkv', 'avi']);

// Coda 右栏标签里的查看器（设计 docs/design/phase-5.md 第 6 节）。登记和没选过时的默认方式都出自这张表，每一行写明由谁画：
// ours 我们画（登记，默认进标签）；coda 由 Coda 画（不登记，默认仍进标签）；page 退回页内（不登记，默认在页内）。
// 后缀发布以后不能换视图：Coda 记的是「这个后缀用哪个视图」，换了，选过我们的人会掉回内置预览。要加后缀，放进还有空位的视图。
export const DrawnBy = Object.freeze({ OURS: 'ours', CODA: 'coda', PAGE: 'page' });
export const TAB_TABLE = Object.freeze([
  ['tab-markdown', DrawnBy.OURS, 'md markdown mdx'],
  ['tab-html', DrawnBy.CODA, 'html htm xhtml'],
  ['tab-media', DrawnBy.OURS, 'mp3 m4a aac wav flac ogg opus aiff aif caf mp4 m4v mov webm'],
  ['tab-model', DrawnBy.OURS, 'glb gltf stl obj ply 3mf'],
  ['tab-text-1', DrawnBy.OURS, 'txt text csv tsv json jsonc json5 yaml yml xml plist css scss sass less js mjs cjs jsx'],
  ['tab-text-2', DrawnBy.OURS, 'ts tsx mts cts py pyw pyi go rs swift java kt kts c h cc cpp cxx hpp hh'],
  ['tab-text-3', DrawnBy.OURS, 'm mm cs php rb erb lua r pl pm dart scala vue sh bash zsh fish mk dockerfile diff'],
  ['tab-text-4', DrawnBy.OURS, 'patch graphql gql sql toml ini cfg mod sum gradle lock log mtl'],
].map(([view, drawnBy, extensions]) => Object.freeze({ view, drawnBy, extensions: Object.freeze(extensions.split(' ')) })));
// 要登记的：视图 → 后缀。清单里的 views、fileViewers 和模块登记的视图都以它为准。
export const tabViewersOf = table => Object.freeze(Object.fromEntries(table.filter(row => row.drawnBy === DrawnBy.OURS).map(row => [row.view, row.extensions])));
export const TAB_VIEWERS = tabViewersOf(TAB_TABLE);

function extensionOf(name) {
  const str = String(name);
  const base = str.slice(str.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? null : base.slice(dot + 1).toLowerCase();
}

// 按扩展名给出 { kind: 'audio' | 'video' | 'image' | 'model', type, preview }；不是媒体文件返回 null。preview 为 false 的没有 type，不经服务。
export function mediaOf(name) {
  const ext = extensionOf(name);
  if (!ext) return null;
  if (NO_PREVIEW.has(ext)) return { kind: 'video', type: null, preview: false };
  const entry = Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : null;
  return entry ? { kind: entry[0], type: entry[1], preview: true } : null;
}

// 按文件名认得的文本：LICENSE、Makefile、.env 这些。
function isTextName(name) {
  const base = basenameLower(name);
  return CODA_TEXT_NAMES.has(base) || isEnvName(base);
}

// 按扩展名归类用于记忆打开方式（OpenCategory 之一）。
export function openCategoryOf(name) {
  const ext = extensionOf(name);
  if (ext) {
    if (MARKDOWN_EXTS.includes(ext)) return OpenCategory.MARKDOWN;
    if (HTML_EXTS.has(ext)) return OpenCategory.HTML;
    if (DOCUMENT_EXTS.has(ext)) return OpenCategory.DOCUMENT;
    if (ext === 'svg') return OpenCategory.SVG;
  }
  const media = mediaOf(name);
  if (media) return media.kind; // 'image' | 'audio' | 'video' | 'model' 与 OpenCategory 一致
  return OpenCategory.TEXT;
}

// 文件内容算哪一种、页面最多拿到前多少字节：模块的分块读取和标签页的来源都用这两个。head 是开头最多 SNIFF_BYTES 字节，图片不看它。
export const contentKindOf = (name, head) => (imageType(name) !== null ? ContentKind.IMAGE : head.includes(0) ? ContentKind.BINARY : ContentKind.TEXT);
export function contentEnd(kind, size) {
  if (kind === ContentKind.TEXT) return Math.min(size, TEXT_LIMIT);
  return kind === ContentKind.IMAGE && size <= IMAGE_LIMIT ? size : 0;
}

// 流式服务肯供应的文件的 MIME 类型：只有页面自己要用的，即能预览的媒体和模型的伴随文件；其余返回 null（服务回 415）。
export function servedType(name) {
  const media = mediaOf(name);
  if (media) return media.type;
  const ext = extensionOf(name);
  return Object.hasOwn(COMPANION_TYPES, ext) ? COMPANION_TYPES[ext] : null;
}

// 能不能交给 Coda 打开（行菜单的「打开方式」、「不预览」页的按钮、独立窗口的退路、默认和记下的打开方式），和流式服务供应什么无关。
// 能放的音视频、图片、3D、文档、Markdown、HTML、按扩展名或文件名认得的文本都行，.bin 除外。宿主有没有 coda.open、根目录是否就绪由各页面自己查。
export function canOpenInCoda(name) {
  const ext = extensionOf(name);
  if (ext === 'bin') return false;
  const media = mediaOf(name);
  if (media) return media.preview;
  return isTextName(name) || MARKDOWN_EXTS.includes(ext) || DOCUMENT_EXTS.has(ext) || CODA_TEXT_EXTS.has(ext);
}

// 没选过时的打开方式（设计 docs/design/phase-5.md 第 2 节），白板另算。表里有的后缀照那一行；
// 表外的图片（含 SVG）、PDF、Office、iWork 和按文件名认得的文本进标签（Coda 画）；其余（rtf、二进制、认不出的）在页内。
export function defaultOpenWith(name, table = TAB_TABLE) {
  const ext = extensionOf(name), row = table.find(({ extensions }) => extensions.includes(ext));
  if (row) return row.drawnBy === DrawnBy.PAGE ? OpenWith.INLINE : OpenWith.CODA;
  const category = openCategoryOf(name);
  return category === OpenCategory.IMAGE || category === OpenCategory.SVG || category === OpenCategory.DOCUMENT || isTextName(name)
    ? OpenWith.CODA : OpenWith.INLINE;
}

// 相对路径的规则只在这一处：模块（lib/paths.mjs）校验请求，页面恢复保存的 cwd 时用同一个函数。
// 空串是根目录；拒绝过长、控制字符、绝对路径和 `..`。返回 { segments }（去掉空段和 `.`）或 { problem }（给人看的原因）。
export const MAX_PATH = 4096;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const hasControl = text => CONTROL.test(text);
export function splitRelative(path) {
  if (typeof path !== 'string' || path.length > MAX_PATH) return { problem: '路径无效' };
  if (hasControl(path)) return { problem: '路径含控制字符' };
  if (path.startsWith('/')) return { problem: '只接受相对路径' };
  const segments = path.split('/').filter(part => part !== '' && part !== '.');
  if (segments.includes('..')) return { problem: '路径不能含 ..' };
  return { segments };
}

// 相对路径接在目录后面：合并 ./ 和 ../，不让它跑出根目录（跑出去返回 null）。3D 模型与 Markdown 共用这一处。
export function joinRelative(dir, rel) {
  const out = dir ? dir.split('/').filter(Boolean) : [];
  for (const part of String(rel).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (out.length === 0) return null; out.pop(); } else out.push(part);
  }
  return out.join('/');
}

// 流式服务里文件的地址：逐段编码相对路径，可选带 ?v= 版本参数。预览与 3D 模型共用这一处。
export const encodeServicePath = path => String(path).split('/').map(encodeURIComponent).join('/');
export const serviceUrl = (token, path, version = '') => `coda-view://service/media/${token}/${encodeServicePath(path)}${version ? `?v=${version}` : ''}`;
// 交给 coda.open 的文件自己的地址：模块回的绝对路径，同样逐段编码。
export const fileUrl = path => `file://${encodeServicePath(path)}`;

// 隐藏名单：按全名比。目录树、图标视图的「显示隐藏文件」和文件名搜索（模块和页面）共用这一处。
const HIDDEN = new Set(['.git', '.DS_Store']);
export const isHidden = name => HIDDEN.has(name);

// 文件名搜索的比较：名字和搜索词都先 NFC 规范化再 toLowerCase，包含就算。模块判断匹配、页面加粗用同一个函数。
export const foldName = text => text.normalize('NFC').toLowerCase();

// 页面加粗：搜索词（已 foldName）在名字里第一次出现的位置，返回原名字里的 [起点, 终点)（UTF-16 下标），没有或映射不出来返回 null。
// 比较是在规范化后的串上做的：把原名字切成「一个基字符加它的组合符号」，每段各自规范化、变小写，拼起来要等于整串的结果，
// 这样才能建「规范化后的位置 → 原名字的位置」的对照；拼不起来（如谚文字母的组合）、命中段的两端落在一段中间（一个字符变小写后变成两个）都不加粗。
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;
export function matchSpan(name, folded) {
  const whole = foldName(name), at = whole.indexOf(folded);
  if (at < 0 || folded === '') return null;
  const starts = new Map(), ends = new Map(); // 规范化后的位置 → 原名字的位置
  let from = 0, to = 0, out = '';
  for (const [piece] of name.matchAll(CLUSTER)) {
    const folding = foldName(piece);
    starts.set(from, to);
    from += folding.length;
    to += piece.length;
    ends.set(from, to);
    out += folding;
  }
  if (out !== whole || !starts.has(at) || !ends.has(at + folded.length)) return null;
  return [starts.get(at), ends.get(at + folded.length)];
}

export const messageSize = message => JSON.stringify({ message }).length;

// 带 code 的错误，模块里到处抛，主模块转成回答里的 error。
export function fail(code, message) {
  return Object.assign(new Error(message), { code, protocol: true });
}
