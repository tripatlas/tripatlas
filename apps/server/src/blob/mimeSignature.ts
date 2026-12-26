/**
 * 附件内容魔数校验。
 *
 * 客户端声明的 `Content-Type` / `x-blob-mime` 只能作为预期类型，服务端必须检查
 * 实际字节是否与允许的图片、PDF 或纯文本类型一致，避免把任意二进制内容伪装成图片或文本。
 */
import { AppError } from '../lib/errors.js';

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

function ascii(data: Uint8Array, start: number, end: number): string {
  return Buffer.from(data.buffer, data.byteOffset + start, end - start).toString('ascii');
}

function isHeif(data: Uint8Array): boolean {
  if (data.byteLength < 12 || ascii(data, 4, 8) !== 'ftyp') return false;
  const boxSize =
    ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0;
  const boxEnd = boxSize >= 12 ? Math.min(data.byteLength, boxSize) : data.byteLength;
  const majorBrand = ascii(data, 8, 12);
  if (HEIF_BRANDS.has(majorBrand)) return true;
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (HEIF_BRANDS.has(ascii(data, offset, offset + 4))) return true;
  }
  return false;
}

function isPlainText(data: Uint8Array): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code === 0x0a || code === 0x0d || code === 0x09) continue;
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 判断字节内容是否符合给定 MIME 类型的最小合法签名。 */
export function matchesBlobMimeSignature(mimeType: string, data: Uint8Array): boolean {
  const mime = mimeType.trim().toLowerCase();
  if (mime === 'image/jpeg') {
    return data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === 'image/png') {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return data.byteLength >= signature.length && signature.every((byte, index) => data[index] === byte);
  }
  if (mime === 'image/webp') {
    return (
      data.byteLength >= 12 &&
      ascii(data, 0, 4) === 'RIFF' &&
      ascii(data, 8, 12) === 'WEBP'
    );
  }
  if (mime === 'image/gif') {
    if (data.byteLength < 6) return false;
    const signature = ascii(data, 0, 6);
    return signature === 'GIF87a' || signature === 'GIF89a';
  }
  if (mime === 'image/heic' || mime === 'image/heif') return isHeif(data);
  if (mime === 'application/pdf') {
    return data.byteLength >= 5 && ascii(data, 0, 5) === '%PDF-';
  }
  if (mime === 'text/plain') return isPlainText(data);
  return false;
}

/** 校验附件字节与声明类型一致；不一致时抛 400 VALIDATION_FAILED。 */
export function assertBlobMimeMatches(mimeType: string, data: Uint8Array): void {
  if (!matchesBlobMimeSignature(mimeType, data)) {
    throw new AppError(
      400,
      'VALIDATION_FAILED',
      { reason: 'mime_content_mismatch', mime_type: mimeType },
      '附件内容与声明的类型不符',
    );
  }
}
