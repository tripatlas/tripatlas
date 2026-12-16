const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 平台无关的 Base64 编码（用于备份内嵌附件，不依赖 Buffer/btoa）。 */
export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : ALPHABET[b2 & 63];
  }
  return out;
}

/** 严格 Base64 解码：非法字符、长度或填充抛错，避免损坏数据被静默恢复。 */
export function decodeBase64(text: string): Uint8Array {
  if (typeof text !== 'string') throw new Error('Base64 内容必须是字符串');
  const clean = text.replace(/\s+/g, '');
  if (clean.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(clean)) throw new Error('Base64 内容格式不正确');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  if (padding > 0 && !/={1,2}$/.test(clean)) throw new Error('Base64 填充格式不正确');
  const body = padding > 0 ? clean.slice(0, -padding) : clean;
  if (body.includes('=')) throw new Error('Base64 填充位置不正确');
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean[i]!;
    const c1 = clean[i + 1]!;
    const c2 = clean[i + 2]!;
    const c3 = clean[i + 3]!;
    const n0 = ALPHABET.indexOf(c0);
    const n1 = ALPHABET.indexOf(c1);
    const n2 = c2 === '=' ? 0 : ALPHABET.indexOf(c2);
    const n3 = c3 === '=' ? 0 : ALPHABET.indexOf(c3);
    if (n0 < 0 || n1 < 0 || n2 < 0 || n3 < 0) throw new Error('Base64 内容格式不正确');
    const triple = (n0 << 18) | (n1 << 12) | (n2 << 6) | n3;
    if (offset < out.length) out[offset++] = (triple >> 16) & 255;
    if (offset < out.length) out[offset++] = (triple >> 8) & 255;
    if (offset < out.length) out[offset++] = triple & 255;
  }
  return out;
}
