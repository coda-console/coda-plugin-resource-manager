// 标签里那种来源（view/source.mjs 顶上的约定，设计 docs/design/phase-5.md 第 7 节）：只有文件名和 Coda 给的一个只读地址。
// 地址是不透明的：只拿来读，和拿它作基准解析隔壁文件的地址。没有修改时间，隔壁文件也没有版本参数（带查询参数的地址读不到）。
import { ContentKind, ErrorCode, SNIFF_BYTES, TEXT_LIMIT, contentEnd, contentKindOf, encodeServicePath, fail } from './protocol.mjs';

export const RANGE_BYTES = 256 * 1024;

const base64 = bytes => {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};
const totalOf = res => Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0);

// 请求失败、回答读到一半断掉时，浏览器给的是它自己的英文，换成看得懂的话；主动中止的不算失败。
const unreachable = error => { throw error.name === 'AbortError' ? error : fail(ErrorCode.IO, '没连上文件所在的电脑'); };

async function get(address, init) {
  const res = await fetch(address, init).catch(unreachable);
  if (res.status === 404) throw fail(ErrorCode.NOT_FOUND, '没有这个文件');
  if (!res.ok && res.status !== 416) throw fail(ErrorCode.IO, `读取失败（HTTP ${res.status}）`);
  return res;
}

export function tabSource({ name, url }) {
  const beside = target => new URL(`./${encodeServicePath(target)}`, url).href;
  // 文件自己的地址原样用；隔壁文件按相对路径以它为基准解析。
  const files = { url: target => (target === name ? url : beside(target)), dir: target => beside(target.slice(0, target.lastIndexOf('/') + 1)) };
  return {
    files,
    async read(path, offset) {
      // 第一段还不知道是什么内容，按文本的上限要。
      const res = await get(files.url(path), { headers: { Range: `bytes=${offset}-${Math.min(offset + RANGE_BYTES, TEXT_LIMIT) - 1}` } });
      // 416：空文件，或者读到一半文件变短了（这时大小对不上第一段的，读的那一方会重读）。
      if (res.status === 416) return { data: '', offset, size: totalOf(res), mtimeMs: null, kind: ContentKind.TEXT, eof: true };
      let bytes = new Uint8Array(await res.arrayBuffer().catch(unreachable));
      const size = res.status === 206 ? totalOf(res) : bytes.length;
      if (res.status !== 206) bytes = bytes.subarray(offset, offset + RANGE_BYTES);
      const kind = offset === 0 ? contentKindOf(path, bytes.subarray(0, SNIFF_BYTES)) : ContentKind.TEXT; // 和模块一样只看文件开头
      const end = contentEnd(kind, size);
      bytes = bytes.subarray(0, Math.max(0, end - offset));
      return { data: base64(bytes), offset, size, mtimeMs: null, kind, eof: bytes.length === 0 || offset + bytes.length >= end };
    },
    // 整份读成 Blob（图片）。不用缓存：同一个地址，文件改了要拿到新的。
    async blob(path, signal) {
      const res = await get(files.url(path), { signal, cache: 'no-store' });
      return res.blob().catch(unreachable);
    },
    async media(path) {
      const res = await get(files.url(path), { method: 'HEAD' });
      return { size: Number(res.headers.get('content-length')), mtimeMs: null, files };
    },
    // 相对目标原样返回（链接的悬停提示就是它），# 后面的部分另起一行接在后面：文件名里不会有换行，和名字里的 #、: 分得开。
    // 算不算行号由 Coda 认，认不出的（比如标题）它从头打开。
    resolve(_path, relative, fragment) {
      if (relative.startsWith('/')) return null; // obj 的 mtllib 原文没经过富文本那道检查
      return fragment ? `${relative}\n#${fragment}` : relative;
    },
  };
}
