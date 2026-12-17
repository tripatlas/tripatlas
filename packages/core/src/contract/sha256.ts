/**
 * 纯 JS SHA-256（骨架 Manifest 与指纹算法）。
 * ---------------------------------------------------------------
 * 为什么不用 `crypto.subtle`：
 * - `crypto.subtle` 在 `file://` 与移动端 `capacitor://` 协议下不可用；
 * - `crypto.subtle.digest` 是**异步**的，会把指纹计算变成异步链路。
 * 因此本包内实现一份**同步、纯函数、无依赖**的 SHA-256，
 * 保证「同样的输入永远得到同样的指纹」，且浏览器端 / Node 端结果一致。
 */

/** SHA-256 轮常量（K[i]，前 64 个素数立方根的小数部分）。 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** 32 位循环右移。 */
function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** UTF-8 编码（浏览器与 Node 均有 `TextEncoder`）。 */
function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * 计算 SHA-256 并返回小写十六进制。
 * @param text 任意 UTF-8 文本
 * @returns 64 位十六进制字符串
 */
export function sha256Hex(text: string): string {
  return sha256Bytes(utf8Bytes(text));
}

/**
 * 计算任意字节序列的 SHA-256 并返回小写十六进制。
 * @param bytes 原始字节（附件内容等）
 * @returns 64 位十六进制字符串
 */
export function sha256Bytes(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;

  // 填充：追加 0x80，补 0 到 56 (mod 64)，再写 64 位大端长度。
  const withOne = bytes.length + 1;
  const zeroPad = ((56 - (withOne % 64)) + 64) % 64;
  const totalLength = withOne + zeroPad + 8;
  const buffer = new Uint8Array(totalLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;

  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  buffer[totalLength - 8] = (high >>> 24) & 0xff;
  buffer[totalLength - 7] = (high >>> 16) & 0xff;
  buffer[totalLength - 6] = (high >>> 8) & 0xff;
  buffer[totalLength - 5] = high & 0xff;
  buffer[totalLength - 4] = (low >>> 24) & 0xff;
  buffer[totalLength - 3] = (low >>> 16) & 0xff;
  buffer[totalLength - 2] = (low >>> 8) & 0xff;
  buffer[totalLength - 1] = low & 0xff;

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const p = offset + i * 4;
      w[i] =
        (((buffer[p] ?? 0) << 24) |
          ((buffer[p + 1] ?? 0) << 16) |
          ((buffer[p + 2] ?? 0) << 8) |
          (buffer[p + 3] ?? 0)) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15] ?? 0;
      const y = w[i - 2] ?? 0;
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }

    let a = h[0] ?? 0;
    let b = h[1] ?? 0;
    let c = h[2] ?? 0;
    let d = h[3] ?? 0;
    let e = h[4] ?? 0;
    let f = h[5] ?? 0;
    let g = h[6] ?? 0;
    let hh = h[7] ?? 0;

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + s1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = ((h[0] ?? 0) + a) >>> 0;
    h[1] = ((h[1] ?? 0) + b) >>> 0;
    h[2] = ((h[2] ?? 0) + c) >>> 0;
    h[3] = ((h[3] ?? 0) + d) >>> 0;
    h[4] = ((h[4] ?? 0) + e) >>> 0;
    h[5] = ((h[5] ?? 0) + f) >>> 0;
    h[6] = ((h[6] ?? 0) + g) >>> 0;
    h[7] = ((h[7] ?? 0) + hh) >>> 0;
  }

  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += (h[i] ?? 0).toString(16).padStart(8, '0');
  }
  return out;
}
