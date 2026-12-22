import { describe, expect, it } from 'vitest';
import {
  adminCenterShortName,
  CHINA_ADMIN_CENTERS,
  defaultOfflineAdminCenterLookup,
  resolveOriginCoords,
  resolveTripGeometry,
} from '../../src/geo/index.js';
import { prepareStoredTripWithGeometry } from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

describe('内置离线行政区中心回退', () => {
  it('收录省级与地级行政区中心，按全称 / 简称 / 自治州简称查询并返回 approximate', () => {
    expect(CHINA_ADMIN_CENTERS.length).toBeGreaterThanOrEqual(360);
    const changsha = defaultOfflineAdminCenterLookup.lookup({ name: '长沙', type: 'city' });
    expect(changsha).toMatchObject({ name: '长沙市', crs: 'gcj02', precision: 'approximate' });
    expect(changsha?.lat).toBeCloseTo(28.22808, 4);
    expect(changsha?.lng).toBeCloseTo(112.938884, 4);

    expect(defaultOfflineAdminCenterLookup.lookup({ name: '长沙市', type: 'city' })?.name).toBe('长沙市');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '西双版纳', type: 'city' })?.name).toBe('西双版纳傣族自治州');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '西双版纳州', type: 'city' })?.name).toBe('西双版纳傣族自治州');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '博尔塔拉', type: 'city' })?.name).toBe('博尔塔拉蒙古自治州');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '广西', type: 'city' })?.name).toBe('广西壮族自治区');

    // 简称撞名不猜测；具体 POI 不伪造坐标。
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '吉林', type: 'city' })).toBeNull();
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '吉林市', type: 'city' })?.name).toBe('吉林市');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '海南', type: 'city' })).toBeNull();
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '海南州', type: 'city' })?.name).toBe('海南藏族自治州');
    expect(defaultOfflineAdminCenterLookup.lookup({ name: '长沙', type: 'spot' })).toBeNull();
    expect(adminCenterShortName('黔东南苗族侗族自治州')).toBe('黔东南');
  });

  it('出发地没有高德 / 模型未给坐标时回退城市中心点，标记 offline_admin / approximate', async () => {
    const resolved = await resolveOriginCoords(' 长沙 ', null, {
      offlineAdminCenter: defaultOfflineAdminCenterLookup,
    });
    expect(resolved.state).toBe('approximate');
    expect(resolved.coords).toMatchObject({
      crs: 'gcj02',
      precision: 'approximate',
      source: 'offline_admin',
    });
    expect(resolved.coords?.lat).toBeCloseTo(28.22808, 4);
    expect(resolved.coords?.lng).toBeCloseTo(112.938884, 4);

    const trip = {
      v: 1 as const,
      title: '离线回退',
      places: {
        city: { name: '长沙', type: 'city' as const, city: '长沙' },
        spot: { name: '长沙南站', type: 'spot' as const, city: '长沙' },
      },
      days: [{ title: '第一天', steps: [{ id: 's1', place: 'city', slot: 'morning' as const, do: '出发' }] }],
    };
    const geometry = await resolveTripGeometry(trip, null, {
      offlineAdminCenter: defaultOfflineAdminCenterLookup,
    });
    expect(geometry.report.city?.state).toBe('approximate');
    expect(geometry.trip.places.city?.coords).toMatchObject({
      crs: 'gcj02',
      precision: 'approximate',
      source: 'offline_admin',
    });
    expect(geometry.report.spot?.state).toBe('unresolved');
    expect(geometry.trip.places.spot?.coords).toBeUndefined();
  });

  it('持久化准备默认启用内置离线中心：出发地与城市地点补齐，具体 POI 保持未解析', async () => {
    const prepared = await prepareStoredTripWithGeometry(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN, {
      geocoder: null,
      modelCoords: true,
    });
    expect(prepared.origin_state).toBe('approximate');
    expect(prepared.origin_coords).toMatchObject({ crs: 'gcj02', precision: 'approximate' });
    expect(prepared.origin_coords?.lat).toBeCloseTo(28.22808, 4);
    expect(prepared.geometry['changsha-city']?.state).toBe('approximate');
    expect(prepared.trip.places['changsha-city']?.coords).toMatchObject({
      crs: 'gcj02',
      precision: 'approximate',
      source: 'offline_admin',
    });
    expect(prepared.trip.places.senlin?.coords).toBeUndefined();
    expect(prepared.geometry.senlin?.state).toBe('unresolved');

    // 显式传 null 可禁用离线回退。
    const disabled = await prepareStoredTripWithGeometry(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN, {
      geocoder: null,
      modelCoords: true,
      offlineAdminCenter: null,
    });
    expect(disabled.origin_state).toBe('unresolved');
    expect(disabled.origin_coords).toBeNull();
    expect(disabled.trip.places['changsha-city']?.coords).toBeUndefined();
  });
});
