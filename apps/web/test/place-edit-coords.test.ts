import { describe, expect, it } from 'vitest';
import type { Trip, TripPlace } from '@tripatlas/core';
import type { Place } from '@tripatlas/core/types';
import {
  PLACE_GEO_STATUS_LABELS,
  opForAttrsPatch,
  placeAttrTextFields,
  placeGeoStatus,
  toAttrsPatch,
} from '@tripatlas/ui/online';

const legacyPlace: Place = {
  key: 'p1',
  name: '天门山',
  type: 'spot',
  lat: 29.117,
  lng: 110.479,
  crs: 'gcj02',
};

function tripWith(place: TripPlace): Trip {
  return {
    v: 1,
    title: '编辑坐标测试',
    places: { p1: place },
    days: [{ title: '第一天', steps: [{ id: 's1', place: 'p1', slot: 'morning', do: '游览' }] }],
  };
}

describe('地点编辑栏 · 手动补点与清除', () => {
  it('属性字段描述包含纬度 / 经度输入', () => {
    const fields = placeAttrTextFields(legacyPlace);
    expect(fields.map((field) => field.key)).toContain('lat');
    expect(fields.map((field) => field.key)).toContain('lng');
    expect(fields.find((field) => field.key === 'lat')?.value).toBe('29.117');
    expect(fields.find((field) => field.key === 'lng')?.value).toBe('110.479');
  });

  it('修改单维坐标时带上另一维，空输入生成清除整组坐标的 patch', () => {
    expect(toAttrsPatch('lat', '30.5', legacyPlace)).toEqual({ lat: 30.5, lng: 110.479 });
    expect(toAttrsPatch('lng', '', legacyPlace)).toEqual({ lat: undefined, lng: undefined });
    expect(toAttrsPatch('lat', 'abc', legacyPlace)).toBeNull();
    expect(toAttrsPatch('lat', '29.117', legacyPlace)).toBeNull();
  });

  it('补点写入人工坐标，清空坐标生成 coords: null，非法输入拒绝', () => {
    const place: TripPlace = { name: '天门山', type: 'spot', city: '张家界' };
    const op = opForAttrsPatch(tripWith(place), 'p1', { lat: 29.12, lng: 110.48 });
    expect(op).toMatchObject({
      op: 'updatePlace',
      place_id: 'p1',
      patch: { coords: { lat: 29.12, lng: 110.48, crs: 'gcj02', precision: 'exact', source: 'manual' } },
    });
    const clear = opForAttrsPatch(tripWith(place), 'p1', { lat: undefined, lng: undefined });
    expect(clear).toMatchObject({ op: 'updatePlace', place_id: 'p1', patch: { coords: null } });
    expect(() => opForAttrsPatch(tripWith(place), 'p1', { lat: 29.12 })).toThrow(/需要同时提供纬度和经度/);
  });

  it('地点定位状态优先取视图 geo_status，缺省按坐标推断并展示中文标签', () => {
    expect(placeGeoStatus({ ...legacyPlace, geo_status: 'approximate' })).toBe('approximate');
    expect(placeGeoStatus(legacyPlace)).toBe('exact');
    expect(placeGeoStatus({ ...legacyPlace, geo_status: undefined, lat: undefined, lng: undefined })).toBe(
      'unresolved',
    );
    expect(PLACE_GEO_STATUS_LABELS.exact).toContain('精确');
    expect(PLACE_GEO_STATUS_LABELS.approximate).toContain('近似');
    expect(PLACE_GEO_STATUS_LABELS.unresolved).toContain('未定位');
  });
});
