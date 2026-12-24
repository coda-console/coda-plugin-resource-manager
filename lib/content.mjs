// 分块读文件并判断类型。页面一块一块要，模块不记状态。
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  CHUNK_BYTES, ErrorCode, SNIFF_BYTES, contentEnd, contentKindOf, fail, imageType,
} from '../view/protocol.mjs';
import { fromFsError, parseRelative, resolveInRoot } from './paths.mjs';

// 只作用于最后一级：校验之后目标被换成链接，打开会被拒绝而不是跟过去。平台没有这个常量就退回 0。
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

async function readAt(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = length ? await handle.read(buffer, 0, length, position) : { bytesRead: 0 };
  return buffer.subarray(0, bytesRead);
}

// 返回 { data, offset, size, mtimeMs, kind, eof }。文本最多给前 TEXT_LIMIT 字节，
// 超过限制的图片和二进制文件不给内容（页面看 size 和 kind 说明）。
// deps.open 只给测试换，用来在校验和打开之间插入时机。
export async function readChunk(root, path, offset, deps = { open }) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw fail(ErrorCode.INVALID_OFFSET, '偏移无效');
  const real = await resolveInRoot(root, path);
  let handle;
  try {
    handle = await deps.open(real, constants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    // 被 O_NOFOLLOW 拒绝（macOS、Linux 是 ELOOP，BSD 是 EMLINK）说明校验后被换成了链接，按越界处理。
    if (NOFOLLOW && (error?.code === 'ELOOP' || error?.code === 'EMLINK')) {
      throw fail(ErrorCode.OUTSIDE_ROOT, '链接指向工作目录之外');
    }
    throw fromFsError(error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw fail(ErrorCode.NOT_FILE, '不是文件');
    const { size, mtimeMs } = info;
    const name = parseRelative(path).at(-1) ?? '';
    const head = imageType(name) !== null ? null : await readAt(handle, 0, Math.min(SNIFF_BYTES, size));
    const kind = contentKindOf(name, head);
    const end = contentEnd(kind, size);
    const bytes = offset < end ? await readAt(handle, offset, Math.min(CHUNK_BYTES, end - offset)) : Buffer.alloc(0);
    return {
      data: bytes.toString('base64'), offset, size, mtimeMs, kind,
      eof: bytes.length === 0 || offset + bytes.length >= end,
    };
  } catch (error) { throw fromFsError(error); } finally { await handle.close(); }
}
