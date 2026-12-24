// Mac 上的音视频先读完再播（设计 docs/design/phase-5.md 第 3 节）：Mac 的播放器开头一个接一个发很多很小的读取请求，文件在别的电脑上时要等好几秒。
// 用不用这一套由页面决定（view/tab-app.mjs 里那一处）。
import { formatSize } from './format.mjs';
import { mediaOf } from './protocol.mjs';

export const BUFFER_LIMIT = 64 * 1024 * 1024; // 超过这个大小直接用地址
export const BUFFER_MS = 4000; // 读进内存最多花这么久
export const SAMPLE_MS = 500; // 读了这么久才拿速度去估，头一段里有请求本身的延迟

// 给 el 接上内容：读得完的从 blob: 播，读不完的、太大的改用地址。say(text) 显示进度。返回的函数停止读取、释放 blob:。
export function attachBuffered(el, { url, path, size, say }) {
  const abort = new AbortController();
  let settled = false, objectUrl = null, deadline = null;
  const settle = () => { settled = true; clearTimeout(deadline); };
  const direct = () => {
    if (settled) return;
    settle();
    abort.abort();
    say('正在准备播放…');
    el.addEventListener('canplay', () => say(''));
    el.preload = 'auto';
    el.src = url;
  };

  async function read() {
    const began = performance.now();
    deadline = setTimeout(direct, BUFFER_MS); // 估不出速度（一直没有数据来）时靠这一条
    say(`读取中 ${formatSize(0)} / ${formatSize(size)}`);
    const res = await fetch(url, { signal: abort.signal });
    if (!res.ok) return direct();
    const reader = res.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (settled) return;
      if (done) break;
      parts.push(value);
      got += value.length;
      say(`读取中 ${formatSize(got)} / ${formatSize(size)}`);
      const spent = performance.now() - began;
      if (spent >= SAMPLE_MS && got < size && spent * size / got > BUFFER_MS) return direct();
    }
    settle();
    say('');
    objectUrl = URL.createObjectURL(new Blob(parts, { type: mediaOf(path).type }));
    el.preload = 'auto'; // 内容已经在内存里，让第一帧先出来，不是一个黑框
    el.src = objectUrl;
  }

  if (size > BUFFER_LIMIT) direct(); else read().catch(direct);
  return () => {
    settle();
    abort.abort();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}
