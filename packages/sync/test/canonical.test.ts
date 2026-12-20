import { describe, expect, it } from 'vitest';
import {
  CanonicalError,
  VALUE_HASH_DOMAIN,
  canonicalJson,
  canonicalizeValue,
  cloneCanonicalValue,
  compareUtf8,
  computeBaselineOpId,
  computeConflictId,
  computePayloadHash,
  computePreviewHash,
  hashCanonicalValue,
  sha256Bytes,
  sha256HexText,
  sha256Text,
  utf8Encode,
} from '../src/canonical';

describe('canonical SHA-256 and UTF-8', () => {
  it('matches known SHA-256 vectors', () => {
    expect(sha256Text('')).toBe(
      'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Text('abc')).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Text('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      'sha256:248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256HexText('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Bytes(utf8Encode('abc'))).toBe(sha256Text('abc'));
  });

  it('handles multi-block and binary inputs', () => {
    const long = 'a'.repeat(1000);
    const digest = sha256Text(long);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digest).toBe(sha256Bytes(utf8Encode(long)));

    const bytes = new Uint8Array(64);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i;
    expect(sha256Bytes(bytes)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sha256Bytes(new Uint8Array(0))).toBe(sha256Text(''));
  });

  it('encodes UTF-8 including supplementary characters and lone surrogates', () => {
    expect(Array.from(utf8Encode('A'))).toEqual([0x41]);
    expect(Array.from(utf8Encode('é'))).toEqual([0xc3, 0xa9]);
    expect(Array.from(utf8Encode('中'))).toEqual([0xe4, 0xb8, 0xad]);
    expect(Array.from(utf8Encode('😀'))).toEqual([0xf0, 0x9f, 0x98, 0x80]);
    expect(Array.from(utf8Encode('\ud800'))).toEqual([0xef, 0xbf, 0xbd]);
    expect(Array.from(utf8Encode('\udc00x'))).toEqual([0xef, 0xbf, 0xbd, 0x78]);
  });

  it('compares strings by UTF-8 bytes, not UTF-16 code units', () => {
    expect(compareUtf8('a', 'b')).toBeLessThan(0);
    expect(compareUtf8('a', 'a')).toBe(0);
    expect(compareUtf8('ab', 'a')).toBeGreaterThan(0);
    expect(compareUtf8('z', 'é')).toBeLessThan(0);
    // U+E000 (EE 80 80) 在 UTF-8 字节序中早于 U+1F600 (F0 9F 98 80)，但 UTF-16 码元序相反。
    expect(compareUtf8('\uE000', '😀')).toBeLessThan(0);
    expect(compareUtf8('😀', '\uE000')).toBeGreaterThan(0);
  });
});

describe('canonical JSON', () => {
  it('sorts object keys byte-wise UTF-8 and emits compact canonical output', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ z: 1, a: 2, é: 3, '😀': 4, '\uE000': 5 })).toBe(
      '{"a":2,"z":1,"é":3,"\uE000":5,"😀":4}',
    );
    expect(canonicalJson({ nested: { b: true, a: null } })).toBe('{"nested":{"a":null,"b":true}}');
    expect(canonicalJson([3, 1, { b: 2, a: 1 }])).toBe('[3,1,{"a":1,"b":2}]');
  });

  it('matches golden canonical string and value hash', () => {
    const value = { b: 'e\u0301', a: [1, true, null, { z: '中', y: -5 }] };
    const expectedCanonical = '{"a":[1,true,null,{"y":-5,"z":"中"}],"b":"é"}';
    expect(VALUE_HASH_DOMAIN).toBe('tripatlas.sync.value.v1\n');
    expect(canonicalJson(value)).toBe(expectedCanonical);
    expect(hashCanonicalValue(value)).toBe(
      'sha256:e06b79874cf9c411cdc7d49c20aad7d1592668e2a4b904ea1b6dae4ae9649be2',
    );
    expect(hashCanonicalValue(value)).toBe(
      sha256Text(`${VALUE_HASH_DOMAIN}${expectedCanonical}`),
    );
    // 值哈希与其他哈希域隔离。
    expect(hashCanonicalValue(value)).not.toBe(sha256Text(expectedCanonical));
  });

  it('normalizes strings and object keys to NFC', () => {
    expect(canonicalJson({ k: 'e\u0301' })).toBe('{"k":"é"}');
    expect(canonicalJson({ 'e\u0301': 1 })).toBe('{"é":1}');
    expect(canonicalJson({ 'e\u0301': 1 })).toBe(canonicalJson({ 'é': 1 }));
    expect(() => canonicalizeValue({ 'e\u0301': 1, 'é': 2 })).toThrow(CanonicalError);
  });

  it('distinguishes null value from missing key', () => {
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
    expect(canonicalJson({})).toBe('{}');
    expect(hashCanonicalValue({ a: null })).not.toBe(hashCanonicalValue({}));
    expect(() => canonicalizeValue({ a: undefined })).toThrow(CanonicalError);
    expect(() => canonicalizeValue([1, undefined])).toThrow(CanonicalError);
  });

  it('rejects non-canonical numbers', () => {
    for (const bad of [NaN, Infinity, -Infinity, -0, 2 ** 53, -(2 ** 53), 1e21 + 0.5]) {
      expect(() => canonicalizeValue(bad)).toThrow(CanonicalError);
    }
    expect(canonicalizeValue(0)).toBe(0);
    expect(canonicalizeValue(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(canonicalizeValue(Number.MIN_SAFE_INTEGER)).toBe(Number.MIN_SAFE_INTEGER);
  });

  it('canonicalizes finite non-integer numbers deterministically', () => {
    const value = { lat: 28.16212, lng: 113.047511, negative: -1.5, score: 4.8, small: 0.000001 };
    const json = canonicalJson(value);
    expect(json).toBe('{"lat":28.16212,"lng":113.047511,"negative":-1.5,"score":4.8,"small":0.000001}');
    expect(canonicalJson({ tiny: 1e-7 })).toBe('{"tiny":1e-7}');
    expect(JSON.parse(json)).toEqual(value);
    expect(cloneCanonicalValue(canonicalizeValue(value))).toEqual(value);
    expect(hashCanonicalValue(value)).toBe(hashCanonicalValue({ ...value }));
  });

  it('rejects holes, non-plain objects, symbols, functions and bigints', () => {
    const sparse = new Array(2);
    sparse[1] = 1;
    expect(() => canonicalizeValue(sparse)).toThrow(CanonicalError);
    class Custom {
      value = 1;
    }
    for (const bad of [
      new Date(),
      new Map(),
      new Set(),
      new Custom(),
      { fn: () => 1 },
      { sym: Symbol('x') },
      { big: 1n },
      { [Symbol('k')]: 1 },
    ]) {
      expect(() => canonicalizeValue(bad)).toThrow(CanonicalError);
    }
    const withNonEnumerable: Record<string, unknown> = {};
    Object.defineProperty(withNonEnumerable, 'hidden', { value: 1, enumerable: false });
    expect(() => canonicalizeValue(withNonEnumerable)).toThrow(CanonicalError);
    expect(() => canonicalizeValue(undefined)).toThrow(CanonicalError);
  });

  it('rejects lone surrogate strings', () => {
    expect(() => canonicalizeValue('\ud800')).toThrow(CanonicalError);
    expect(() => canonicalizeValue({ '\udc00': 1 })).toThrow(CanonicalError);
    expect(canonicalJson('😀')).toBe('"😀"');
  });

  it('returns a fresh canonical clone sorted by key', () => {
    const input = { b: { y: 1, x: 2 }, a: [1] };
    const canonical = canonicalizeValue(input) as Record<string, unknown>;
    expect(Object.keys(canonical)).toEqual(['a', 'b']);
    expect(Object.keys(canonical['b'] as Record<string, unknown>)).toEqual(['x', 'y']);
    expect(canonical).not.toBe(input);
  });

  it('deep clones canonical values without aliasing nested objects or arrays', () => {
    const source = canonicalizeValue({ b: [1, { c: 2 }], a: 'x' });
    const clone = cloneCanonicalValue(source) as Record<string, unknown>;
    expect(clone).toEqual(source);
    expect(clone).not.toBe(source);
    expect(clone['b']).not.toBe((source as Record<string, unknown>)['b']);
    (clone['b'] as unknown[]).push(9);
    expect((source as Record<string, unknown>)['b']).toEqual([1, { c: 2 }]);
  });
});

describe('domain-separated hashes', () => {
  it('computes conflict ids with sorted opIds and golden value', () => {
    const id = computeConflictId({
      planId: 'plan-1',
      register: 'plan/title',
      opIds: ['op-b', 'op-a'],
    });
    expect(id).toBe('cf_c41c03401741376d222d49de580d476c9d013e8911d3f7f5760ad86186d1d58d');
    expect(id).toMatch(/^cf_[0-9a-f]{64}$/);
    expect(
      computeConflictId({ planId: 'plan-1', register: 'plan/title', opIds: ['op-a', 'op-b'] }),
    ).toBe(id);
    expect(
      computeConflictId({ planId: 'plan-2', register: 'plan/title', opIds: ['op-a', 'op-b'] }),
    ).not.toBe(id);
  });

  it('computes baseline op ids with golden value and session sensitivity', () => {
    const input = {
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId: 'lib-1',
      bindingSessionId: 'sess-1',
      planId: 'plan-1',
      register: 'plan/title',
    };
    const id = computeBaselineOpId(input);
    expect(id).toBe('bo_939cf84190bfea7278d73999dfbcdbccc667cb49be03bfa778ad67506118fd4f');
    expect(id).toMatch(/^bo_[0-9a-f]{64}$/);
    expect(computeBaselineOpId({ ...input, bindingSessionId: 'sess-2' })).not.toBe(id);
    expect(computeBaselineOpId({ ...input, register: 'plan/notes' })).not.toBe(id);
  });

  it('computes payload and preview hashes with sha256 prefix', () => {
    const payloadHash = computePayloadHash({ a: 1, b: 'x' });
    expect(payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(payloadHash).toBe(sha256Text(`tripatlas.sync.payload.v1\n{"a":1,"b":"x"}`));
    const previewHash = computePreviewHash({ ops: [], libraryId: 'lib-1' });
    expect(previewHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computePreviewHash({ ops: [], libraryId: 'lib-2' })).not.toBe(previewHash);
  });
});
