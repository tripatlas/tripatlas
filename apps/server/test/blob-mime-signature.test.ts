/**
 * 附件内容魔数校验：各允许 MIME 的最小合法签名、文本 UTF-8/控制字符约束，
 * 以及服务端统一抛出的类型不符错误。
 */
import { describe, expect, it } from 'vitest';

import { assertBlobMimeMatches, matchesBlobMimeSignature } from '../src/blob/mimeSignature.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const HEIC = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypheic'),
  Buffer.alloc(12),
]);

describe('附件内容魔数校验', () => {
  it('接受符合声明类型的图片、PDF 与纯文本', () => {
    expect(matchesBlobMimeSignature('image/png', PNG)).toBe(true);
    expect(matchesBlobMimeSignature('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(
      matchesBlobMimeSignature('image/webp', Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1')),
    ).toBe(true);
    expect(matchesBlobMimeSignature('image/gif', Buffer.from('GIF89a', 'ascii'))).toBe(true);
    expect(matchesBlobMimeSignature('image/heic', HEIC)).toBe(true);
    expect(
      matchesBlobMimeSignature(
        'image/heif',
        Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypmif1heic'), Buffer.alloc(4)]),
      ),
    ).toBe(true);
    expect(matchesBlobMimeSignature('application/pdf', Buffer.from('%PDF-1.7\n', 'ascii'))).toBe(true);
    expect(matchesBlobMimeSignature('text/plain', Buffer.from('行程备注\n第二行\t😀', 'utf8'))).toBe(true);
  });

  it('拒绝内容与声明不符、截断签名、二进制文本与未知类型', () => {
    expect(matchesBlobMimeSignature('image/png', Buffer.from('<script>alert(1)</script>'))).toBe(false);
    expect(matchesBlobMimeSignature('image/jpeg', PNG)).toBe(false);
    expect(matchesBlobMimeSignature('image/webp', Buffer.from('RIFF\x10\x00\x00\x00WAVE', 'latin1'))).toBe(false);
    expect(
      matchesBlobMimeSignature(
        'image/heic',
        Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypavif'), Buffer.alloc(12)]),
      ),
    ).toBe(false);
    expect(matchesBlobMimeSignature('text/plain', Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
    expect(matchesBlobMimeSignature('text/plain', Buffer.from([0xff, 0xfe, 0xfd]))).toBe(false);
    expect(matchesBlobMimeSignature('image/svg+xml', Buffer.from('<svg/>'))).toBe(false);
  });

  it('类型不符时抛出带 reason 的 400 VALIDATION_FAILED', () => {
    expect(() => assertBlobMimeMatches('image/png', Buffer.from('plain text'))).toThrowError(
      /附件内容与声明的类型不符/,
    );
    try {
      assertBlobMimeMatches('image/png', Buffer.from('plain text'));
    } catch (error) {
      expect(error).toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'mime_content_mismatch', mime_type: 'image/png' },
      });
    }
  });
});
