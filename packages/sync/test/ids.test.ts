import { describe, expect, it } from 'vitest';
import {
  generateUuidV7,
  isValidUuidV7,
  newSyncId,
  SYNC_ID_PREFIXES,
} from '../src/ids';
import { bytesFromRng, mulberry32 } from './helpers';

const FIXED_RANDOM = (): Uint8Array => Uint8Array.from({ length: 16 }, (_, index) => index);

describe('UUIDv7 generation', () => {
  it('lays out timestamp, version and variant bits deterministically', () => {
    const id = generateUuidV7({ nowMs: 0x0123456789ab, randomBytes: FIXED_RANDOM });
    expect(id).toBe('01234567-89ab-7607-8809-0a0b0c0d0e0f');
    expect(isValidUuidV7(id)).toBe(true);
    expect(id).toHaveLength(36);
  });

  it('encodes 48-bit millisecond timestamps in the first 48 bits', () => {
    const id = generateUuidV7({ nowMs: 1_700_000_000_000, randomBytes: FIXED_RANDOM });
    const hex = id.replace(/-/g, '');
    expect(hex.slice(0, 12)).toBe((1_700_000_000_000).toString(16).padStart(12, '0'));
    expect(hex.slice(12, 16)).toMatch(/^7[0-9a-f]{3}$/);
    expect(hex.slice(16, 20)).toMatch(/^[89ab][0-9a-f]{3}$/);
  });

  it('orders generated IDs by timestamp when random bits are equal', () => {
    const earlier = generateUuidV7({ nowMs: 1000, randomBytes: FIXED_RANDOM });
    const later = generateUuidV7({ nowMs: 2000, randomBytes: FIXED_RANDOM });
    expect(earlier < later).toBe(true);
    expect(generateUuidV7({ nowMs: 0, randomBytes: FIXED_RANDOM })).toMatch(/^00000000-0000-7/);
  });

  it('generates unique valid IDs with a seeded random source', () => {
    const rng = mulberry32(42);
    const seen = new Set<string>();
    let nowMs = 1_760_000_000_000;
    for (let i = 0; i < 500; i += 1) {
      nowMs += Math.floor(rng() * 5);
      const id = generateUuidV7({ nowMs, randomBytes: (length) => bytesFromRng(rng, length) });
      expect(isValidUuidV7(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    expect(seen.size).toBe(500);
  });

  it('uses globalThis.crypto by default without requiring randomUUID', () => {
    const id = generateUuidV7({ nowMs: 1_760_000_000_000 });
    expect(isValidUuidV7(id)).toBe(true);
  });

  it('validates version and variant bits separately', () => {
    expect(isValidUuidV7('01234567-89ab-7607-8809-0a0b0c0d0e0f')).toBe(true);
    expect(isValidUuidV7('01234567-89ab-4607-8809-0a0b0c0d0e0f')).toBe(false);
    expect(isValidUuidV7('01234567-89ab-7607-c809-0a0b0c0d0e0f')).toBe(false);
    expect(isValidUuidV7('01234567-89ab-7607-0809-0a0b0c0d0e0f')).toBe(false);
    expect(isValidUuidV7('01234567-89AB-7607-8809-0a0b0c0d0e0f')).toBe(false);
    expect(isValidUuidV7('not-a-uuid')).toBe(false);
    expect(isValidUuidV7(null)).toBe(false);
  });

  it('rejects invalid timestamps and random sources', () => {
    expect(() => generateUuidV7({ nowMs: -1, randomBytes: FIXED_RANDOM })).toThrow(RangeError);
    expect(() => generateUuidV7({ nowMs: 1.5, randomBytes: FIXED_RANDOM })).toThrow(RangeError);
    expect(() => generateUuidV7({ nowMs: 2 ** 48, randomBytes: FIXED_RANDOM })).toThrow(RangeError);
    expect(() => generateUuidV7({ nowMs: 1, randomBytes: () => new Uint8Array(8) })).toThrow(
      RangeError,
    );
  });

  it('generates prefixed sync IDs', () => {
    const id = newSyncId('plan', { nowMs: 1000, randomBytes: FIXED_RANDOM });
    expect(id.startsWith(`${SYNC_ID_PREFIXES.plan}_`)).toBe(true);
    expect(isValidUuidV7(id.slice(SYNC_ID_PREFIXES.plan.length + 1))).toBe(true);
    expect(newSyncId('expense', { nowMs: 1000, randomBytes: FIXED_RANDOM })).toBe(`exp_${id.slice(3)}`);
  });

  it('does not read Date.now when nowMs is injected', () => {
    const original = Date.now;
    Date.now = () => {
      throw new Error('Date.now should not be called');
    };
    try {
      expect(() =>
        generateUuidV7({ nowMs: 1234, randomBytes: FIXED_RANDOM }),
      ).not.toThrow();
    } finally {
      Date.now = original;
    }
  });
});
