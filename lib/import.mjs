// 从手上的设备导入文件（设计见 docs/design/phase-9.md 第 4～6 节）：口令、收片、落位、清理。插件里唯一写文件的模块。
// 页面经消息通道申请口令（一个口令只对应一个文件），字节经本机流式服务一片片送来，先写在插件状态目录的半截文件里；
// 收齐、哈希对上以后用硬链接放进目标文件夹：不覆盖已有的，也不会让人看到半份。
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream';
import { ErrorCode, IMPORT_CHUNK, IMPORT_LIMIT, fail } from '../view/protocol.mjs';
import { NAME_BYTES, fileName, isInside, parseRelative, resolveInRoot } from './paths.mjs';

const realFs = { link, lstat, mkdir, open, readdir, readFile, realpath, unlink, writeFile };
const realTimers = { setTimeout, clearTimeout };

// 最后一次写入超过这么久的半截文件和临时文件删掉；定时清理也隔这么久一次。
export const SWEEP_MS = 60 * 60 * 1000;
// 一个名字最多试到的序号。
const TRIES = 1000;
// 一片的正文这么久没有新字节就放弃。
const STALL_MS = 30_000;

// 第 4.2 节的表：错误码 → [状态码, 给人看的话]。
const ERRORS = {
  [ErrorCode.GONE]: [404, '这次导入已经作废'],
  [ErrorCode.FORBIDDEN]: [403, '这个版本的 Coda 不能导入'],
  [ErrorCode.UNSUPPORTED]: [422, '这个文件夹所在的磁盘不支持导入'],
  [ErrorCode.INVALID]: [400, '请求无效'],
  [ErrorCode.TOO_LARGE]: [413, '超过 256 MiB'],
  [ErrorCode.MISMATCH]: [422, '传的时候内容变了'],
  [ErrorCode.TARGET_GONE]: [409, '目标文件夹不在了'],
  [ErrorCode.NO_SPACE]: [507, '磁盘满了'],
  [ErrorCode.DENIED]: [403, '没有权限'],
  [ErrorCode.EXISTS]: [409, '同名的文件太多了'],
  [ErrorCode.IO]: [500, '写入失败'],
};
const failure = (code, message = ERRORS[code][1]) => fail(code, message);
export const unavailable = () => failure(ErrorCode.FORBIDDEN);

// resolveInRoot 和文件系统的错误换成表里的，只在这里换；认不出的是 io_error。
const TRANSLATED = {
  invalid_path: ErrorCode.INVALID, not_found: ErrorCode.TARGET_GONE, not_dir: ErrorCode.TARGET_GONE, outside_root: ErrorCode.TARGET_GONE,
  ENOENT: ErrorCode.TARGET_GONE, ENOTDIR: ErrorCode.TARGET_GONE, ELOOP: ErrorCode.TARGET_GONE, ENAMETOOLONG: ErrorCode.INVALID,
  EACCES: ErrorCode.DENIED, EPERM: ErrorCode.DENIED, EROFS: ErrorCode.DENIED, ENOSPC: ErrorCode.NO_SPACE, EDQUOT: ErrorCode.NO_SPACE,
};
function translate(error) {
  if (error?.protocol && Object.hasOwn(ERRORS, error.code)) return error;
  return failure(Object.hasOwn(TRANSLATED, error?.code) ? TRANSLATED[error.code] : ErrorCode.IO);
}

// 硬链接回这些，是那个盘做不了硬链接。EPERM 在 Linux 上是盘不支持（exFAT、vfat），在 macOS 上是没有权限。
const NO_HARD_LINK = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', ...(process.platform === 'linux' ? ['EPERM'] : [])]);

// 谁能写：只有本人自己的客户端和本插件自己的页面。没有 caller 的是太旧的 Coda，说不出是谁在写。
// friend、delegatedFriend、plugin 没有写进公开的契约，以后变了只改这一处；真正的凭据是口令，这一层是多一道。
const mayWrite = (caller, self) => Boolean(caller) && caller.principal?.owner !== false
  && !caller.friend && !caller.delegatedFriend && (!caller.plugin || caller.plugin === self);

// 重名时的第 n 个名字：序号加在最后一个后缀前面，没有后缀的、.env 这样的加在最后；超过上限从主名末尾按整个字符截短。
export function numbered(name, n) {
  if (n === 1) return name;
  const number = ` ${n}`;
  let dot = name.lastIndexOf('.');
  // 后缀长到连序号都放不下的，当没有后缀。
  if (dot <= 0 || Buffer.byteLength(number + name.slice(dot)) > NAME_BYTES) dot = name.length;
  const tail = number + name.slice(dot), stem = Array.from(name.slice(0, dot));
  while (Buffer.byteLength(stem.join('') + tail) > NAME_BYTES) stem.pop();
  return stem.join('') + tail;
}

const newId = () => randomUUID().replaceAll('-', '');
const tempName = id => `.coda-import-${id}.part`;
const sameFile = (info, known) => info.dev === known.dev && info.ino === known.ino;

// 读一片正文。超过一片就停，回 null；signal 中止、stallMs 里没有新字节就放弃；没收全就断的抛错。
function readBody(req, signal, stallMs, timers) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0, timer = null;
    function settle(error, body) {
      timers.clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      req.off('data', data);
      unwatch();
      if (error) reject(error); else resolve(body);
    }
    const wait = () => {
      timers.clearTimeout(timer);
      timer = timers.setTimeout(() => settle(failure(ErrorCode.IO, '正文停住了')), stallMs);
    };
    function data(chunk) {
      length += chunk.length;
      if (length > IMPORT_CHUNK) return settle(null, null);
      chunks.push(chunk);
      wait();
    }
    const abort = () => settle(failure(ErrorCode.GONE));
    const unwatch = finished(req, error => settle(error, error ? null : Buffer.concat(chunks, length)));
    signal.addEventListener('abort', abort);
    req.on('data', data);
    wait();
  });
}

async function writeAll(handle, data, position) {
  for (let done = 0; done < data.length;) done += (await handle.write(data, done, data.length - done, position + done)).bytesWritten;
}

// stateDir 是插件的状态目录，self 是插件自己的 ID；fs、now、stallMs、timers 给测试换。
export function createImports({ stateDir, self, fs = realFs, now = Date.now, stallMs = STALL_MS, timers = realTimers }) {
  const base = stateDir ? join(stateDir, 'import') : null;
  const halfPath = id => join(base, `${id}.part`);
  const recordPath = id => join(base, `${id}.json`);
  const uploads = new Map(); // 口令 → 这份上传
  const staging = new Set(); // 正在用的临时文件编号，定时清理不碰

  // 同一份上传的事排队做。
  function queue(upload, work) {
    upload.pending++;
    upload.seq++;
    const run = upload.tail.then(work);
    upload.tail = run.catch(() => {}).then(() => { upload.pending--; });
    return run;
  }

  // 一个请求做一步：作废了的不做；做着的时候作废了，出的错一律是 gone。
  const step = (upload, work) => queue(upload, async () => {
    if (upload.dead) throw failure(ErrorCode.GONE);
    try { return await work(); } catch (error) { throw upload.dead ? failure(ErrorCode.GONE) : translate(error); }
  });

  // 没删掉的留给定时清理。
  const removeHalf = id => fs.unlink(halfPath(id)).catch(() => {});

  // 作废立刻生效，正在读的正文不等它读完；半截文件等手上的那一步停下来再删，返回的 Promise 到那时完成。
  function drop(upload) {
    upload.dead = true;
    upload.interrupt.abort();
    uploads.delete(upload.token);
    return queue(upload, () => removeHalf(upload.id));
  }

  // 第一次独占创建（权限按系统默认：落位是硬链接，这就是最后那个文件的权限；状态目录 0700 挡着别人）。
  // 之后只打开已有的：不见了是被清掉了，重新建会留下一段空洞，这份上传作废。
  async function openHalf(upload) {
    if (!upload.created) {
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      const handle = await fs.open(halfPath(upload.id), 'wx+');
      upload.created = true;
      return handle;
    }
    try { return await fs.open(halfPath(upload.id), 'r+'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      drop(upload);
      throw failure(ErrorCode.GONE);
    }
  }

  // 收一片：从读正文到记下收到第几个字节是队列里的一步，后到的 done、重发排在它后面。at 对不上的正文也读掉。
  const receive = (upload, at, req) => step(upload, async () => {
    const body = await readBody(req, upload.interrupt.signal, stallMs, timers);
    if (body === null) throw failure(ErrorCode.TOO_LARGE, '一片超过上限');
    if (upload.failed) throw upload.failed;
    if (upload.placed) return { at: upload.size };
    if (at !== upload.received) return { at: upload.received };
    if (at + body.length > upload.size) throw failure(ErrorCode.TOO_LARGE, '内容比报的大小多');
    const handle = await openHalf(upload);
    try { await writeAll(handle, body, at); } finally { await handle.close(); }
    if (upload.dead) throw failure(ErrorCode.GONE);
    upload.hash.update(body);
    upload.received += body.length;
    return { at: upload.received };
  });

  const finish = (upload, digest) => step(upload, async () => {
    if (upload.failed) throw upload.failed;
    if (upload.placed) return upload.placed;
    if (upload.received < upload.size) return { at: upload.received };
    if (upload.hash.copy().digest('hex') !== digest) {
      upload.failed = failure(ErrorCode.MISMATCH);
      await removeHalf(upload.id);
      throw upload.failed;
    }
    await place(upload);
    return upload.placed;
  });

  async function resolveTarget(root, dir) {
    try {
      const path = await resolveInRoot(root, dir, fs.realpath);
      const info = await fs.lstat(path);
      if (!info.isDirectory()) throw failure(ErrorCode.TARGET_GONE);
      return { path, dev: info.dev, ino: info.ino };
    } catch (error) { throw translate(error); }
  }

  // 目标文件夹里的临时文件是不是自己建的、还在工作目录里：目录和文件都要和记录的一样。
  async function isOurs(record, id) {
    const { root, dir, file } = record;
    if (await fs.realpath(root) !== root || !isInside(root, dir.path) || await fs.realpath(dir.path) !== dir.path) return false;
    const parent = await fs.lstat(dir.path);
    if (!parent.isDirectory() || !sameFile(parent, dir)) return false;
    const info = await fs.lstat(join(dir.path, tempName(id)));
    return info.isFile() && sameFile(info, file);
  }

  // 当场清理和定时清理都走这里。证明是自己的才删；对不上的不碰，只删记录；这次读不了、删不掉的，记录留着下次再清。
  async function removeTemp(id, record) {
    try {
      if (await isOurs(record, id)) await fs.unlink(join(record.dir.path, tempName(id)));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) return;
    }
    await fs.unlink(recordPath(id)).catch(() => {});
  }

  // 一段一段复制半截文件，每段之间看有没有作废。wrote 在每段写完后叫。
  async function copy(upload, out, wrote) {
    const source = await fs.open(halfPath(upload.id), 'r');
    try {
      const buffer = Buffer.allocUnsafe(IMPORT_CHUNK);
      for (let at = 0; at < upload.size;) {
        if (upload.dead) throw failure(ErrorCode.GONE);
        const { bytesRead } = await source.read(buffer, 0, buffer.length, at);
        if (bytesRead === 0) throw failure(ErrorCode.IO);
        await writeAll(out, buffer.subarray(0, bytesRead), at);
        await wrote();
        at += bytesRead;
      }
    } finally { await source.close(); }
  }

  // exFAT、FAT 上空文件共用一个占位的 inode，写进内容才有自己的：照手上这个句柄再认一次，变了就改记录。
  async function identify(id, record, out) {
    const { dev, ino } = await out.stat();
    if (sameFile({ dev, ino }, record.file)) return;
    record.file = { dev, ino };
    await fs.writeFile(recordPath(id), JSON.stringify(record));
  }

  // 跨盘准备：在目标文件夹里独占建一个空文件（不跟随链接），位置记进状态目录，记好了才往里写。
  async function stage(upload, target) {
    const id = newId(), path = join(target.path, tempName(id));
    // 已经作废的，目标文件夹里什么都不建：这次检查和 open 之间不能有 await。
    if (upload.dead) throw failure(ErrorCode.GONE);
    const out = await fs.open(path, 'wx');
    staging.add(id);
    let record = null, ready = false;
    try {
      const { dev, ino } = await out.stat();
      record = { root: upload.root, dir: target, file: { dev, ino } };
      await fs.writeFile(recordPath(id), JSON.stringify(record), { flag: 'wx' });
      await copy(upload, out, () => identify(id, record, out));
      await out.sync();
      await out.close();
      ready = true;
      return { id, path, record };
    } finally {
      if (!ready) {
        if (record) await identify(id, record, out).catch(() => {}); // 第一段写到一半就失败的，也要认得出
        await out.close().catch(() => {});
        if (record) await removeTemp(id, record);
        staging.delete(id);
      }
    }
  }

  // 落位（第 5 节）。成功记在 upload.placed 上。
  async function place(upload) {
    const half = await openHalf(upload);
    let device;
    try {
      const placedAt = new Date(now()); // 修改时间是放进来的时间
      await half.utimes(placedAt, placedAt);
      await half.sync();
      device = (await half.stat()).dev;
    } finally { await half.close(); }

    const target = await resolveTarget(upload.root, upload.dir);
    let cross = target.dev !== device, temp = null;
    try {
      for (let n = 1; n <= TRIES;) {
        const name = numbered(upload.name, n);
        const current = await resolveTarget(upload.root, upload.dir);
        if (current.path !== target.path || !sameFile(current, target)) throw failure(ErrorCode.TARGET_GONE);
        // 跨盘的先备一份：刚核对过目录才建，备完从头再核对。
        if (cross && !temp) { temp = await stage(upload, target); continue; }
        if (temp) {
          const info = await fs.lstat(temp.path);
          if (!info.isFile() || !sameFile(info, temp.record.file)) throw failure(ErrorCode.IO);
        }
        // 这次作废检查和发出硬链接之间不能有 await：发出去的收不回。
        if (upload.dead) throw failure(ErrorCode.GONE);
        try {
          await fs.link(temp ? temp.path : halfPath(upload.id), join(target.path, name));
        } catch (error) {
          if (error.code === 'EEXIST') { n++; continue; }
          if (error.code === 'EXDEV' && !cross) { cross = true; continue; }
          if (!NO_HARD_LINK.has(error.code)) throw error;
          upload.failed = failure(ErrorCode.UNSUPPORTED);
          throw upload.failed;
        }
        // 先记结果，再做任何 await。
        upload.placed = { name, path: upload.dir ? `${upload.dir}/${name}` : name };
        upload.onPlaced();
        return;
      }
      throw failure(ErrorCode.EXISTS);
    } finally {
      // 清理失败不改结果：这两步都不抛错。
      if (temp) {
        await removeTemp(temp.id, temp.record);
        staging.delete(temp.id);
      }
      if (upload.placed || upload.failed) await removeHalf(upload.id);
    }
  }

  // 服务：POST /<口令>?at=<字节> 收一片，POST /<口令>?done=<SHA-256> 落位。所有回答都带跨源头和 by: "import"。
  async function handler(req, res, caller) {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ by: 'import', ...body }));
    };
    const refuse = (error, status = ERRORS[error.code][0]) => send(status, { error: { code: error.code, message: error.message } });
    // 正文没读完就回答的（超长、停住、作废），回完关掉连接，剩下的读了就丢。
    const abandon = () => {
      if (req.readableEnded) return;
      res.setHeader('connection', 'close');
      req.resume();
    };
    try {
      if (req.method !== 'POST') return refuse(failure(ErrorCode.INVALID), 405);
      // 先查是谁、口令认不认得，再读正文。
      if (!mayWrite(caller, self)) return refuse(caller ? failure(ErrorCode.FORBIDDEN, '只有本人能导入') : unavailable());
      const url = new URL(req.url, 'http://x');
      const upload = uploads.get(url.pathname.slice(1));
      if (!upload) return refuse(failure(ErrorCode.GONE));
      const digest = url.searchParams.get('done');
      if (digest !== null) return send(200, await finish(upload, digest));
      const at = url.searchParams.get('at') ?? '';
      if (!/^\d+$/.test(at)) return refuse(failure(ErrorCode.INVALID));
      send(200, await receive(upload, Number(at), req).finally(abandon));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) refuse(translate(error)); // 正文没收全就断了的，回答也送不到
    }
  }

  // 一个视图的上传：同时只有一份。onPlaced 在硬链接成功的那一刻叫。
  function view({ onPlaced = () => {} } = {}) {
    let round = 0, current = null; // 每次作废轮次加一

    function revoke() {
      round++;
      const upload = current;
      current = null;
      return upload ? drop(upload) : Promise.resolve();
    }

    // 发口令：原来的作废。目录解析回来时轮次变了的，不登记、不发。
    async function grant(root, { dir, name, size }) {
      revoke();
      const mine = round;
      const safeName = fileName(name);
      if (!Number.isSafeInteger(size) || size < 0) throw failure(ErrorCode.INVALID);
      if (size > IMPORT_LIMIT) throw failure(ErrorCode.TOO_LARGE);
      let problem = null;
      try { await resolveTarget(root, dir); } catch (error) { problem = error; }
      if (mine !== round) throw failure(ErrorCode.GONE);
      if (problem) throw problem;
      current = {
        token: newId(), id: newId(), root, dir: parseRelative(dir).join('/'), name: safeName, size,
        received: 0, hash: createHash('sha256'), created: false, dead: false, placed: null, failed: null,
        interrupt: new AbortController(),
        tail: Promise.resolve(), pending: 0, seq: 0, onPlaced,
      };
      uploads.set(current.token, current);
      return current.token;
    }

    // 取消：立刻作废，等手上的那一步停下来，回已经放好的（没放是 null）。
    async function cancel(token) {
      const upload = current;
      if (!upload || upload.dead || upload.token !== token) throw failure(ErrorCode.GONE);
      await revoke();
      return upload.placed;
    }

    return { grant, cancel, revoke };
  }

  // 第 6 节的定时清理：状态目录里只认自己起的名字。
  const expired = info => now() - info.mtimeMs > SWEEP_MS;

  // 停住超过 1 小时的上传一起作废；放好了的只删文件，结果留到口令作废。
  async function sweepHalf(id) {
    const upload = [...uploads.values()].find(item => item.id === id), seq = upload?.seq;
    if (!expired(await fs.lstat(halfPath(id)))) return;
    if (upload && (upload.pending || upload.seq !== seq)) return; // 正在用
    if (upload && !upload.placed) await drop(upload); else await removeHalf(id);
  }

  async function sweepRecord(id) {
    if (staging.has(id)) return;
    const path = recordPath(id), info = await fs.lstat(path);
    let record = null;
    try { record = JSON.parse(await fs.readFile(path, 'utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error; // 写到一半的记录认不出临时文件，过期后只删记录
    }
    // 临时文件还在被写的（换版本时旧的模块可能还在复制），按它的时间算。
    const temp = record && await fs.lstat(join(record.dir.path, tempName(id))).catch(() => null);
    if (!expired(info) || (temp && !expired(temp))) return;
    if (record) await removeTemp(id, record); else await fs.unlink(path);
  }

  async function sweep() {
    const entries = await fs.readdir(base).catch(() => []); // 还没导入过就没有这个目录
    for (const entry of entries) {
      const [, id, kind] = /^([0-9a-f]{32})\.(part|json)$/.exec(entry) ?? [];
      if (id) await (kind === 'part' ? sweepHalf(id) : sweepRecord(id)).catch(() => {}); // 清不掉的下次再清
    }
  }

  return { handler, view, sweep };
}
