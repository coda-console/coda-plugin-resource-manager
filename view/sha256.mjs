// 能分段喂的 SHA-256（导入时边传边算整份的哈希）。页面不是安全上下文，没有 crypto.subtle。
const STEP = 256 * 1024; // 一次最多算这么多，中间让出主线程

const K = Int32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);
const INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const W = new Int32Array(64);

// 压缩 data 里从 from 起的 blocks 个 64 字节块。
function compress(state, data, from, blocks) {
  // 按下标读写，不用数组解构：对 Int32Array 解构会让整个函数慢好几倍。
  let a0 = state[0], b0 = state[1], c0 = state[2], d0 = state[3], e0 = state[4], f0 = state[5], g0 = state[6], h0 = state[7];
  for (let at = from, end = from + blocks * 64; at < end; at += 64) {
    for (let i = 0; i < 16; i++) W[i] = (data[at + i * 4] << 24) | (data[at + i * 4 + 1] << 16) | (data[at + i * 4 + 2] << 8) | data[at + i * 4 + 3];
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = a0, b = b0, c = c0, d = d0, e = e0, f = f0, g = g0, h = h0;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
    e0 = (e0 + e) | 0; f0 = (f0 + f) | 0; g0 = (g0 + g) | 0; h0 = (h0 + h) | 0;
  }
  state[0] = a0; state[1] = b0; state[2] = c0; state[3] = d0; state[4] = e0; state[5] = f0; state[6] = g0; state[7] = h0;
}

// 让主线程处理别的事件。不用 setTimeout：浏览器把连着排的定时器拖到至少 4 毫秒，切到后台时更久。
const breathe = () => new Promise(resolve => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(); };
  port2.postMessage(null);
});

// update(bytes)：接着喂一段 Uint8Array，喂完才能喂下一段。hex()：到现在为止的小写十六进制结果，不改状态。
export function createSha256({ pause = breathe } = {}) {
  const state = Int32Array.from(INITIAL), rest = new Uint8Array(64);
  let held = 0, length = 0; // rest 里攒着的字节数、喂过的总字节数

  function feed(data) {
    length += data.length;
    let at = 0;
    if (held > 0) {
      at = Math.min(64 - held, data.length);
      rest.set(data.subarray(0, at), held);
      held += at;
      if (held < 64) return;
      compress(state, rest, 0, 1);
    }
    const blocks = (data.length - at) >> 6;
    compress(state, data, at, blocks);
    at += blocks * 64;
    held = data.length - at;
    rest.set(data.subarray(at));
  }

  return {
    async update(bytes) {
      for (let at = 0; at < bytes.length; at += STEP) {
        if (at > 0) await pause();
        feed(bytes.subarray(at, at + STEP));
      }
    },
    hex() {
      // 补位：0x80、若干 0、8 字节的位长。
      const tail = new Uint8Array(held < 56 ? 64 : 128), view = new DataView(tail.buffer), final = Int32Array.from(state);
      tail.set(rest.subarray(0, held));
      tail[held] = 0x80;
      view.setUint32(tail.length - 8, Math.floor(length / 0x20000000));
      view.setUint32(tail.length - 4, (length << 3) >>> 0);
      compress(final, tail, 0, tail.length / 64);
      return Array.from(final, word => (word >>> 0).toString(16).padStart(8, '0')).join('');
    },
  };
}
