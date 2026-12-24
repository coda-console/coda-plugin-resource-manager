// 标签页测试用的假地址和假 fetch：行为照 Coda 给的文件地址——GET、HEAD、单段 Range，空文件的 Range 回 416，带查询参数回 404，没有修改时间。
// 文件自己的地址最后一段故意不是文件名：页面不许解析它，隔壁文件只能以它为基准解析。
export const BASE = 'coda-view://opaque.test/T0ken/dir/sub/';
export const OWN = `${BASE}q7Zx`;
export const addressOf = target => new URL(`./${target.split('/').map(encodeURIComponent).join('/')}`, BASE).href;

// files：文件名（相对自己所在目录）→ 内容；name 是打开的那个文件，它的地址是 OWN。返回的 files 可以当场改。
export function fileServer(name, files) {
  const requests = [];
  const server = { files: { ...files }, requests, status: {} };
  server.fetch = async (url, { method = 'GET', headers = {}, signal } = {}) => {
    requests.push({ url, method, range: headers.Range ?? null, signal });
    const key = url === OWN ? name : Object.keys(server.files).find(file => file !== name && addressOf(file) === url);
    if (server.status[key]) return new Response('', { status: server.status[key] });
    if (key === undefined || server.files[key] === undefined) return new Response('', { status: 404 });
    const data = Buffer.from(server.files[key]), range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '');
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(data.length) } });
    if (!range) return new Response(data, { status: 200, headers: { 'content-length': String(data.length) } });
    const from = Number(range[1]), to = Math.min(Number(range[2]) + 1, data.length);
    if (from >= data.length) return new Response('', { status: 416, headers: { 'content-range': `bytes */${data.length}` } });
    return new Response(data.subarray(from, to), { status: 206, headers: { 'content-range': `bytes ${from}-${to - 1}/${data.length}`, 'content-length': String(to - from) } });
  };
  return server;
}
