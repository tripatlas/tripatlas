/**
 * 地图凭证「高德 / 腾讯二选一」构建期校验。
 */
import { describe, expect, it } from 'vitest';
import { assertMapCredentials } from '../src/mapCredentials';

describe('地图凭证校验', () => {
  it('两者都未配置 → 抛出缺少凭证错误', () => {
    expect(() => assertMapCredentials({})).toThrow(/缺少地图凭证/);
    expect(() => assertMapCredentials({ VITE_AMAP_KEY: '  ', VITE_TENCENT_KEY: '' })).toThrow(
      /缺少地图凭证/,
    );
  });

  it('只配置高德 key → 选择 amap', () => {
    expect(assertMapCredentials({ VITE_AMAP_KEY: ' amap-key ' })).toBe('amap');
  });

  it('只配置腾讯 key → 选择 tencent', () => {
    expect(assertMapCredentials({ VITE_TENCENT_KEY: ' tmap-key ' })).toBe('tencent');
  });

  it('两者同时配置 → 抛出只能二选一错误', () => {
    expect(() =>
      assertMapCredentials({ VITE_AMAP_KEY: 'amap-key', VITE_TENCENT_KEY: 'tmap-key' }),
    ).toThrow(/二选一/);
  });
});
