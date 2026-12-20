import { describe, expect, it } from 'vitest';
import { lookupGazetteer } from '../../src/trip/index.js';

describe('地名词典解析', () => {
  it('通用短片区名不做反向包含，避免跨城市误命中', () => {
    // 「古城」只有 2 个字，不能因为「大庸古城」包含它就被解析到张家界
    expect(lookupGazetteer('古城', 'area')).toBeUndefined();
    expect(lookupGazetteer('古城')).toBeUndefined();
    expect(lookupGazetteer('古城片区', 'area')).toBeUndefined();
  });

  it('规范名、别名与全名包含仍能正常解析到真实地点', () => {
    expect(lookupGazetteer('天门山', 'spot')?.name).toBe('天门山');
    expect(lookupGazetteer('张家界国家森林公园', 'spot')?.name).toBe('张家界国家森林公园');
    expect(lookupGazetteer('长沙南站', 'station')?.city).toBe('长沙');
  });
});
