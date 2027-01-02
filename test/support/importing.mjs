// 导入测试共用的部分：真实临时目录 + 真实 http 服务器 + 可以换掉任一调用的文件系统。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as real from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { createImports } from '../../lib/import.mjs';
import { IMPORT_CHUNK } from '../../view/protocol.mjs';
import { tempDir } from './fake.mjs';

const CALLS = ['link', 'lstat', 'mkdir', 'open', 'readdir', 'readFile', 'realpath', 'unlink', 'writeFile'];

// hooks[名字](原来的调用, ...参数)；测试中途可以往 hooks 里加、删。和真的 fs 一样只回 Promise，抛的错是拒绝。
export function fsWith(hooks) {
  return Object.fromEntries(CALLS.map(name => [name, async (...args) => (hooks[name] ? hooks[name](real[name], ...args) : real[name](...args))]));
}

// 让某个打开的文件的一个方法换掉：match(path) 认文件。
export const onHandle = (match, method, replace) => async (open, path, ...args) => {
  const handle = await open(path, ...args);
  if (match(path)) {
    const original = handle[method].bind(handle);
    handle[method] = (...rest) => replace(original, ...rest);
  }
  return handle;
};

export const failWith = code => Object.assign(new Error(code), { code });
export const isTemp = path => /\/\.coda-import-[0-9a-f]{32}\.part$/.test(path);
export const sha256 = data => createHash('sha256').update(data).digest('hex');
// 不重复的内容：写错位置能看出来。
export const bytes = (length, seed = 1) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed + (i >> 10)) % 251));

// 目录里有什么（没有这个目录算空）。
export const listed = dir => real.readdir(dir).then(names => names.sort(), error => { if (error.code === 'ENOENT') return []; throw error; });

// 假定时器：时间只由测试推进。advance 回这一步里到点了几个。
export function fakeTimers() {
  let time = 0, ids = 0;
  const pending = new Map(); // 编号 → { at, fire }
  return {
    setTimeout(fire, ms) { pending.set(++ids, { at: time + ms, fire }); return ids; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      time += ms;
      const due = [...pending].filter(([, timer]) => timer.at <= time);
      for (const [id, timer] of due) { pending.delete(id); timer.fire(); }
      return due.length;
    },
  };
}

export async function importing(t, { hooks = {}, now, stallMs, timers } = {}) {
  const base = await tempDir(t), root = join(base, 'repo'), state = join(base, 'state'), outside = join(base, 'outside');
  await real.mkdir(join(root, 'dir'), { recursive: true });
  await real.mkdir(outside);
  const imports = createImports({ stateDir: state, self: 'resource-manager', fs: fsWith(hooks), now, stallMs, timers });
  const placed = [];
  const view = imports.view({ onPlaced: () => placed.push(true) });
  const who = { caller: { local: true }, seen: 0, received: 0 };
  // seen：处理函数接手了几个请求（收片的这时已经排上队）。received：服务端一共读到了多少正文字节。
  const server = createServer((req, res) => {
    const emit = req.emit;
    req.emit = (name, ...args) => { // 不另挂 data 监听，免得抢在处理函数前面读走正文
      if (name === 'data') who.received += args[0].length;
      return emit.call(req, name, ...args);
    };
    imports.handler(req, res, who.caller);
    who.seen++;
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const port = server.address().port;

  // 所有回答都要带跨源头和 by: "import"。
  function checked(status, headers, text) {
    assert.equal(headers['access-control-allow-origin'], '*', `${status} 没带跨源头`);
    const body = JSON.parse(text);
    assert.equal(body.by, 'import');
    delete body.by;
    return { status, body, code: body.error?.code, connection: headers.connection };
  }

  async function send(path, { method = 'POST', body } = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/${path}`, { method, body });
    return checked(res.status, Object.fromEntries(res.headers), await res.text());
  }
  const chunk = (token, at, body) => send(`${token}?at=${at}`, { body });
  const done = (token, data) => send(`${token}?done=${sha256(data)}`);

  // 自己控制正文什么时候发、发不发完。answer 是回答（连接被掐了就抛）。
  function raw(path, headers = {}) {
    // 要 keep-alive：客户端自己说用完就关的话，回答里看不出服务端要不要关。
    const req = request({ host: '127.0.0.1', port, path: `/${path}`, method: 'POST', headers: { connection: 'keep-alive', ...headers }, agent: false });
    const answer = new Promise((resolve, reject) => {
      req.on('response', res => {
        let text = '';
        res.on('data', piece => { text += piece; });
        res.on('end', () => { try { resolve(checked(res.statusCode, res.headers, text)); } catch (error) { reject(error); } });
      });
      req.on('error', reject);
    });
    answer.catch(() => {});
    return { req, answer };
  }

  // 一片片发完再 done。
  async function upload(token, data) {
    for (let at = 0; at < data.length; at += IMPORT_CHUNK) {
      const reply = await chunk(token, at, data.subarray(at, at + IMPORT_CHUNK));
      assert.deepEqual(reply.body, { at: Math.min(data.length, at + IMPORT_CHUNK) });
    }
    return done(token, data);
  }

  const grant = (name, data, dir = 'dir', from = view) => from.grant(root, { dir, name, size: data.length });

  return {
    base, root, state, outside, imports, view, placed, who, send, chunk, done, raw, upload, grant,
    url: `http://127.0.0.1:${port}`,
    dir: join(root, 'dir'),
    // 状态目录里剩下的东西。
    left: () => listed(join(state, 'import')),
    read: path => real.readFile(join(root, path)),
  };
}
