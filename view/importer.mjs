// 导入文件在页面这一侧（设计见 docs/design/phase-9.md 第 3、4.3 节）：排队、申请口令、发片、自动和手动重试、续传、取消、整队作废。
// 不碰 DOM；fetch、消息调用、定时器都从外面传进来。
//
// 一批（batch）：从第一个文件开始排，到全部有结果为止。同一时间只有 items[index] 这一个文件在传。
// 阶段 phase：idle 没有批；running 在传（含等着自动重试）；stopped 停住了；cancelling 等取消的回答；done 有要留着看的结果。
// 轮次 run：取消、整队作废、开始传时加一。每个 await 回来先核对，不是这一轮的一律作废；在途的请求和重试的定时器一并掐掉。
import { ErrorCode, IMPORT_CHUNK, IMPORT_LIMIT, Type, importUrl } from './protocol.mjs';
import { createSha256 } from './sha256.mjs';

export const RETRY_MS = [500, 1000, 2000, 5000, 5000, 10_000]; // 自动重试各等多久，有进展就从头数
export const CHUNK_MS = 60_000;
export const DONE_MS = 120_000;
export const SHOW_MS = 400; // 这么久还没传完才出现进度条

// 页面自己认出的情况，和模块的错误码放在一张表里查。
const OFFLINE = 'offline'; // 没收到回答、回答读不出、超时、平台说等一会儿再试
const REFUSED = 'refused'; // 平台的其余 4xx
const UNREADABLE = 'unreadable'; // 读不到选的文件
const APART = 'apart'; // 两边对不上收到第几个字节

// 页面上写的原因，只在这里查。
const REASONS = {
  [OFFLINE]: '断了',
  [REFUSED]: '传不上去',
  [UNREADABLE]: '读不到这个文件了',
  maybe: '可能已经放好了，看一下列表',
  [ErrorCode.GONE]: '这次导入中断了',
  [ErrorCode.NO_ROOT]: '工作目录现在用不了',
  [ErrorCode.FORBIDDEN]: '这个版本的 Coda 不能导入',
  [ErrorCode.UNSUPPORTED]: '这个文件夹所在的磁盘不支持导入',
  [ErrorCode.INVALID]: '名字不能用',
  [ErrorCode.TOO_LARGE]: '超过 256 MiB',
  [ErrorCode.MISMATCH]: '传的时候内容变了',
  [ErrorCode.TARGET_GONE]: '目标文件夹不在了',
  [ErrorCode.NO_SPACE]: '磁盘满了',
  [ErrorCode.DENIED]: '没有权限',
  [ErrorCode.EXISTS]: '同名的文件太多了',
  [ErrorCode.IO]: '写入失败',
};
// 只和这个文件有关的：记下原因，接着传下一个。
const SKIP = new Set([ErrorCode.UNSUPPORTED, ErrorCode.INVALID, ErrorCode.TOO_LARGE, ErrorCode.MISMATCH, ErrorCode.DENIED, ErrorCode.EXISTS]);
// 自动重试的；timeout 是消息请求自己的超时。
const RETRY = new Set([OFFLINE, ErrorCode.IO, 'timeout']);
const retryStatus = status => status === 404 || status === 408 || status === 409 || status === 429 || status >= 500;

// call(type, fields)：经消息通道问模块；fetch(url, init)：发字节。
// onChange()：state() 变了。notify(text, { warn })：短提示。
// onPlaced(item, batch)：放好了一个。onMaybe(dir)：有一个可能放好了，那一层要刷新。onSettled(batch)：一批传完了（取消、作废的不叫）。
export function createImporter({ call, fetch, timers = globalThis, hasher = createSha256, onChange, notify, onPlaced, onMaybe, onSettled }) {
  let batch = null, phase = 'idle', run = 0;
  let request = null, retryTimer = null, showTimer = null; // 在途请求的 AbortController、自动重试和「0.4 秒后出现」的定时器

  // expanded：app 用来记这一批展开过哪些目标文件夹。next：取消有结果之前又导入的那一批。
  const createBatch = () => ({ items: [], index: 0, placed: [], lines: [], shown: false, group: null, next: null, expanded: new Set() });
  // 一个文件从头传时的状态。token 是当前的口令；chunk 是读出来还没得到确认的那一片；unheard：发过 done 却没听到结果；spent：口令用不了了，手动重试从头传。
  const untouched = () => ({ token: null, at: 0, chunk: null, hash: hasher(), unheard: false, spent: false, tries: 0, retrying: false });

  function halt() {
    run++;
    request?.abort();
    request = null;
    timers.clearTimeout(retryTimer);
  }

  const cancelToken = token => call(Type.IMPORT_CANCEL, { token });

  // 发一个请求给导入服务。回 { body } 或 { code }；heard：模块明确回过（gone 不算）。
  async function post(token, params, body, ms) {
    const controller = request = new AbortController();
    const reply = await new Promise(resolve => {
      const timer = timers.setTimeout(() => controller.abort(), ms);
      const finish = value => { timers.clearTimeout(timer); resolve(value); };
      controller.signal.addEventListener('abort', () => finish(null));
      Promise.resolve()
        .then(() => fetch(importUrl(token, params), { method: 'POST', body, signal: controller.signal }))
        .then(async response => ({ status: response.status, text: await response.text() }))
        .then(finish, () => finish(null));
    });
    if (!reply) return { code: OFFLINE };
    let data = null;
    try { data = JSON.parse(reply.text); } catch { /* 读不出 */ }
    // 带 by 的才是模块说的；不带的是平台，只看状态码。
    if (data?.by === 'import') {
      return data.error ? { code: data.error.code, message: data.error.message, heard: data.error.code !== ErrorCode.GONE } : { body: data, heard: true };
    }
    return { code: reply.status >= 400 && reply.status < 500 && !retryStatus(reply.status) ? REFUSED : OFFLINE };
  }

  function progressed(item) {
    item.tries = 0;
    item.retrying = false;
    onChange();
  }

  // 这个文件往前走一步：申请口令、发一片或发 done。回 { placed }、{ code }，或什么都不回（接着走）。
  async function step(item, alive) {
    if (!item.token) {
      let reply;
      try { reply = await call(Type.IMPORT, { dir: item.dir, name: item.name, size: item.size }); } catch (error) {
        return { code: error.code, message: error.message };
      }
      if (!alive()) return void cancelToken(reply.token).catch(() => {}); // 晚到的口令：发一次取消，不等结果
      item.token = reply.token;
      return progressed(item);
    }
    if (item.at < item.size) {
      const end = Math.min(item.size, item.at + IMPORT_CHUNK);
      if (!item.chunk) {
        // 先读成字节再发（WebKit 往 coda-view: 发 Blob，对方收到的是空的）；确认之前留着，重发用同一份，哈希只喂一次。
        let bytes = null;
        try { bytes = new Uint8Array(await item.file.slice(item.at, end).arrayBuffer()); } catch { /* 读不到 */ }
        if (!alive()) return;
        if (bytes?.length !== end - item.at) return { code: UNREADABLE };
        await item.hash.update(bytes);
        if (!alive()) return;
        item.chunk = bytes;
      }
      const answer = await post(item.token, { at: item.at }, item.chunk, CHUNK_MS);
      if (!alive() || answer.code) return answer;
      if (answer.body.at === end) {
        item.at = end;
        item.chunk = null;
        return progressed(item);
      }
      return { code: answer.body.at === item.at ? OFFLINE : APART }; // 回的是这一片的开头就重发
    }
    item.unheard = true;
    const answer = await post(item.token, { done: item.hash.hex() }, undefined, DONE_MS);
    if (!alive()) return;
    if (answer.heard) item.unheard = false; // 以最后一次 done 为准
    if (answer.code) return answer;
    return typeof answer.body.name === 'string' ? { placed: { name: answer.body.name, path: answer.body.path } } : { code: APART };
  }

  function placed(into, item, result) {
    item.placed = result;
    into.placed.push(item);
    // 模块把名字规范成 NFC：只差规范形式的不算改名。
    if (result.name !== item.name.normalize('NFC')) into.lines.push(`${item.name} 改名为 ${result.name}`);
    onPlaced(item, into);
  }

  function stop(item, reason) {
    phase = 'stopped';
    item.reason = reason;
    item.retrying = false;
    batch.shown = true;
    onChange();
  }

  // 按这一步的结果走：放好了、跳过、从头再来、自动重试、停住。
  async function settleStep(item, result, alive) {
    const { code } = result;
    if (result.placed) {
      batch.index++;
      placed(batch, item, result.placed);
      onChange();
    } else if (code === ErrorCode.GONE || code === APART) {
      if (item.unheard) { // 可能已经放好了，重来会多出一份
        item.spent = true;
        onMaybe(item.dir);
        stop(item, REASONS.maybe);
      } else if (!item.restarted) { // 一个文件自动从头传一次
        Object.assign(item, untouched(), { restarted: true });
        onChange();
      } else {
        item.spent = true;
        stop(item, REASONS[ErrorCode.GONE]);
      }
    } else if (RETRY.has(code)) {
      if (item.tries === RETRY_MS.length) return stop(item, REASONS[code === ErrorCode.IO ? code : OFFLINE]);
      item.retrying = true;
      onChange();
      await new Promise(resolve => { retryTimer = timers.setTimeout(resolve, RETRY_MS[item.tries++]); });
    } else if (SKIP.has(code)) {
      batch.lines.push(`${item.name} ${REASONS[code]}，没有导入`);
      batch.index++;
      onChange();
    } else stop(item, REASONS[code] ?? result.message);
  }

  async function pump() {
    halt();
    const mine = run, alive = () => mine === run;
    phase = 'running';
    onChange();
    while (batch.index < batch.items.length) {
      const item = batch.items[batch.index];
      const result = await step(item, alive);
      if (!alive()) return;
      if (result) await settleStep(item, result, alive);
      if (!alive() || phase === 'stopped') return;
    }
    settle();
  }

  // 一批都有结果了：全好了、没改名的收掉进度只说一声，否则留着逐个写。
  function settle() {
    timers.clearTimeout(showTimer);
    const finished = batch;
    if (finished.lines.length > 0) phase = 'done';
    else {
      const { placed: done } = finished;
      notify(done.length === 1 ? `已导入 ${done[0].placed.name}` : `已导入 ${done.length} 个文件`, { warn: false });
      batch = null;
      phase = 'idle';
    }
    onChange();
    onSettled(finished);
  }

  function start() {
    const mine = batch;
    mine.shown = false;
    if (mine.items.length === 0) return settle(); // 全超了上限
    showTimer = timers.setTimeout(() => { mine.shown = true; onChange(); }, SHOW_MS);
    pump();
  }

  // 取消的结果：已经放好的留着。maybe：没听到回答，那一个可能已经放好了。
  function cancelled(item, { result = null, maybe = false } = {}) {
    const old = batch, { next } = old;
    batch = next;
    phase = 'idle';
    if (result) placed(old, item, result);
    if (maybe) onMaybe(item.dir);
    const text = ['已取消', old.placed.length > 0 && `前 ${old.placed.length} 个已经导入`, maybe && `${item.name} ${REASONS.maybe}`].filter(Boolean).join('，');
    // 有要留着看的（改名、没成的、可能已经放好了）：连这一句一起留到按「好」；后面排着下一批的，接到它的结果最前面。
    const keep = old.lines.length > 0 || maybe;
    if (keep) old.lines.push(text);
    else notify(text, { warn: false });
    if (next) {
      if (keep) next.lines.unshift(...old.lines);
      return start();
    }
    if (keep) {
      batch = old;
      phase = 'done';
    }
    onChange();
  }

  return {
    // 排进 files；group：这一次点菜单定下的 { dir, ... }，其余字段原样带到 onSettled 的 batch.group 上。
    add(files, group) {
      const into = phase === 'cancelling' ? (batch.next ??= createBatch()) : phase === 'running' || phase === 'stopped' ? batch : createBatch();
      into.group = { ...group, items: [] };
      for (const file of files) {
        if (file.size > IMPORT_LIMIT) into.lines.push(`${file.name} ${REASONS[ErrorCode.TOO_LARGE]}，没有导入`);
        else {
          const item = { file, name: file.name, size: file.size, dir: group.dir, restarted: false, ...untouched() };
          into.items.push(item);
          into.group.items.push(item);
        }
      }
      if (phase === 'cancelling') return; // 等取消有了结果再开始：新发口令会把旧的作废，就问不到结果了
      if (into === batch) return onChange();
      batch = into;
      start();
    },

    cancel() {
      if (phase !== 'running' && phase !== 'stopped') return;
      halt();
      timers.clearTimeout(showTimer);
      const item = batch.items[batch.index], mine = run;
      // 还没拿到口令的、口令已经用不了又肯定没放的：直接取消。
      if (!item.token || (item.spent && !item.unheard)) return cancelled(item);
      phase = 'cancelling';
      batch.shown = true;
      onChange();
      cancelToken(item.token).then(
        reply => { if (mine === run) cancelled(item, { result: reply.placed }); },
        // gone：发过 done 的按没听到处理，没发过的就是没放。
        error => { if (mine === run) cancelled(item, { maybe: error.code !== ErrorCode.GONE || item.unheard }); },
      );
    },

    // 从停的地方接着，口令还在就用原来的。
    retry() {
      if (phase !== 'stopped') return;
      const item = batch.items[batch.index];
      if (item.spent) Object.assign(item, untouched());
      item.tries = 0;
      pump();
    },

    // 收掉留着的结果。
    dismiss() {
      if (phase !== 'done') return;
      batch = null;
      phase = 'idle';
      onChange();
    },

    // 换会话、换根目录：整队丢掉。回是不是有没传完的。
    reset() {
      const busy = phase !== 'idle' && phase !== 'done';
      halt();
      timers.clearTimeout(showTimer);
      batch = null;
      phase = 'idle';
      onChange();
      return busy;
    },

    // 底部那条画什么；不用画时是 null。
    state() {
      if (phase === 'done') return { kind: 'results', lines: batch.lines };
      if (!batch?.shown) return null;
      if (phase === 'cancelling') return { kind: 'cancelling' };
      const item = batch.items[batch.index];
      if (!item) return null;
      const about = { name: item.name, percent: item.size ? Math.floor(item.at * 100 / item.size) : 0 };
      if (phase === 'stopped') return { kind: 'stopped', ...about, reason: item.reason, maybe: item.reason === REASONS.maybe };
      return { kind: 'progress', ...about, index: batch.index + 1, total: batch.items.length, dir: item.dir, retrying: item.retrying };
    },
  };
}
