/**
 * 本地地名词典（Trip v1 的结构化事实来源之一）。
 *
 * 作用：
 * 1. 回填坐标（GCJ-02），AI 不再输出坐标、也不猜坐标；
 * 2. 规范名称与别名（例如「武陵源国家森林公园」→「张家界国家森林公园」）；
 * 3. 补全城市 / 类型，供预算归类与地图使用。
 *
 * 词典是纯数据、无网络依赖；匹配不到的地点保留无坐标并记为待补全，绝不猜测。
 */

import type { TripPlaceType } from './types.js';

export interface GazetteerEntry {
  /** 规范名称。 */
  name: string;
  /** 别名（含常见错误叫法、口语简称）。 */
  aliases?: string[];
  /** 所属城市。 */
  city: string;
  /** v1 地点类型。 */
  type: TripPlaceType;
  /** GCJ-02 纬度。 */
  lat: number;
  /** GCJ-02 经度。 */
  lng: number;
}

const CITIES: ReadonlyArray<[string, number, number]> = [
  ['北京', 39.9042, 116.4074],
  ['上海', 31.2304, 121.4737],
  ['天津', 39.3434, 117.3616],
  ['重庆', 29.563, 106.5516],
  ['广州', 23.1291, 113.2644],
  ['深圳', 22.5431, 114.0579],
  ['珠海', 22.271, 113.5767],
  ['佛山', 23.0215, 113.1214],
  ['东莞', 23.0207, 113.7518],
  ['成都', 30.5728, 104.0668],
  ['西安', 34.3416, 108.9398],
  ['杭州', 30.2741, 120.1551],
  ['宁波', 29.8683, 121.544],
  ['苏州', 31.2989, 120.5853],
  ['无锡', 31.4912, 120.3119],
  ['南京', 32.0603, 118.7969],
  ['武汉', 30.5928, 114.3055],
  ['长沙', 28.2282, 112.9388],
  ['张家界', 29.1171, 110.4792],
  ['岳阳', 29.3571, 113.1289],
  ['凤凰', 27.9483, 109.5996],
  ['昆明', 25.0389, 102.7183],
  ['大理', 25.6065, 100.2676],
  ['丽江', 26.855, 100.2277],
  ['西双版纳', 22.0074, 100.7979],
  ['景洪', 22.0074, 100.7979],
  ['腾冲', 25.0203, 98.4973],
  ['芒市', 24.4337, 98.5886],
  ['瑞丽', 24.0128, 97.8519],
  ['香格里拉', 27.8297, 99.7065],
  ['三亚', 18.2528, 109.5119],
  ['海口', 20.044, 110.1999],
  ['厦门', 24.4798, 118.0894],
  ['福州', 26.0745, 119.2965],
  ['泉州', 24.8741, 118.6757],
  ['青岛', 36.0671, 120.3826],
  ['济南', 36.6512, 117.1201],
  ['大连', 38.914, 121.6147],
  ['沈阳', 41.8057, 123.4315],
  ['长春', 43.8171, 125.3235],
  ['哈尔滨', 45.8038, 126.5349],
  ['郑州', 34.7466, 113.6254],
  ['洛阳', 34.6197, 112.454],
  ['合肥', 31.8206, 117.2272],
  ['南昌', 28.682, 115.8579],
  ['贵阳', 26.647, 106.6302],
  ['南宁', 22.817, 108.3665],
  ['桂林', 25.2736, 110.29],
  ['北海', 21.4813, 109.1196],
  ['拉萨', 29.652, 91.1721],
  ['乌鲁木齐', 43.8256, 87.6168],
  ['兰州', 36.0611, 103.8343],
  ['西宁', 36.6171, 101.7782],
  ['银川', 38.4872, 106.2309],
  ['呼和浩特', 40.8426, 111.7492],
  ['太原', 37.8706, 112.5489],
  ['石家庄', 38.0428, 114.5149],
  ['温州', 27.9938, 120.6994],
  ['扬州', 32.3942, 119.4129],
  ['黄山', 29.7147, 118.3375],
  ['武夷山', 27.7566, 118.035],
  ['张家口', 40.7676, 114.8863],
  ['承德', 40.951, 117.9634],
  ['秦皇岛', 39.9354, 119.6005],
  ['敦煌', 40.1421, 94.6619],
  ['嘉峪关', 39.7729, 98.2891],
  ['宜昌', 30.6919, 111.2865],
  ['襄阳', 32.009, 112.1226],
  ['汕头', 23.3541, 116.6819],
  ['湛江', 21.2707, 110.3594],
  ['惠州', 23.1115, 114.4152],
  ['常州', 31.8107, 119.9741],
  ['徐州', 34.2044, 117.2858],
  ['烟台', 37.4638, 121.4479],
  ['威海', 37.5131, 122.1201],
  ['绍兴', 30.0303, 120.5802],
  ['嘉兴', 30.746, 120.7555],
  ['湖州', 30.894, 120.0869],
  ['金华', 29.0792, 119.6474],
  ['台州', 28.6564, 121.4208],
  ['赣州', 25.831, 114.935],
  ['景德镇', 29.2688, 117.1784],
  ['九江', 29.705, 116.0019],
  ['遵义', 27.7257, 106.9273],
  ['六盘水', 26.5927, 104.8302],
  ['安顺', 26.2531, 105.9476],
  ['凯里', 26.5662, 107.9812],
  ['柳州', 24.3264, 109.4281],
  ['阳朔', 24.7783, 110.4966],
  ['涠洲岛', 21.0333, 109.1167],
  ['秦皇岛北戴河', 39.835, 119.48],
  ['伊宁', 43.9096, 81.3243],
  ['喀什', 39.4704, 75.9898],
  ['库尔勒', 41.726, 86.1746],
  ['吐鲁番', 42.9513, 89.1895],
  ['林芝', 29.6497, 94.3615],
  ['稻城', 29.0379, 100.2986],
  ['九寨沟', 33.2606, 103.9186],
  ['峨眉山', 29.6013, 103.4844],
  ['乐山', 29.5521, 103.7656],
  ['都江堰', 30.9881, 103.6472],
  ['青城山', 30.9008, 103.5677],
  ['四姑娘山', 31.0798, 102.9006],
  ['海螺沟', 29.5836, 102.0718],
  ['色达', 32.2686, 100.3327],
  ['康定', 30.0507, 101.9608],
  ['丹巴', 30.8786, 101.89],
  ['若尔盖', 33.575, 102.961],
  ['张家界武陵源', 29.345, 110.55],
];

function cityEntries(): GazetteerEntry[] {
  const entries: GazetteerEntry[] = [];
  for (const [name, lat, lng] of CITIES) {
    const canonical = name === '景洪' ? '西双版纳' : name === '张家界武陵源' ? '武陵源区' : name;
    if (entries.some((entry) => entry.name === canonical && entry.type === 'city')) continue;
    entries.push({
      name: canonical,
      aliases: canonical === name ? [] : [name],
      city: canonical === '武陵源区' ? '张家界' : canonical,
      type: 'city',
      lat,
      lng,
    });
  }
  return entries;
}

const SPOTS: GazetteerEntry[] = [
  // 长沙
  { name: '橘子洲', aliases: ['橘子洲头', '橘子洲景区'], city: '长沙', type: 'spot', lat: 28.1941, lng: 112.9576 },
  { name: '岳麓山', aliases: ['岳麓山风景名胜区', '岳麓山景区'], city: '长沙', type: 'spot', lat: 28.1864, lng: 112.9362 },
  { name: '岳麓书院', city: '长沙', type: 'spot', lat: 28.1868, lng: 112.9402 },
  { name: '湖南博物院', aliases: ['湖南省博物馆'], city: '长沙', type: 'spot', lat: 28.2082, lng: 112.9955 },
  { name: '五一广场', city: '长沙', type: 'spot', lat: 28.1955, lng: 112.9754 },
  { name: '太平老街', aliases: ['太平街'], city: '长沙', type: 'spot', lat: 28.1963, lng: 112.9703 },
  { name: '坡子街', city: '长沙', type: 'spot', lat: 28.1931, lng: 112.9713 },
  { name: '文和友', aliases: ['超级文和友', '长沙文和友'], city: '长沙', type: 'food', lat: 28.1918, lng: 112.9730 },
  { name: '长沙南站', aliases: ['长沙南', '长沙南高铁站'], city: '长沙', type: 'station', lat: 28.1495, lng: 113.0655 },
  { name: '长沙站', aliases: ['长沙火车站'], city: '长沙', type: 'station', lat: 28.1952, lng: 113.0088 },
  { name: '长沙黄花国际机场', aliases: ['黄花机场', '长沙黄花机场', '长沙机场'], city: '长沙', type: 'airport', lat: 28.1892, lng: 113.2196 },
  // 张家界
  { name: '张家界西站', aliases: ['张家界西', '张家界西高铁站'], city: '张家界', type: 'station', lat: 29.1392, lng: 110.4232 },
  { name: '张家界站', aliases: ['张家界火车站'], city: '张家界', type: 'station', lat: 29.1213, lng: 110.4812 },
  { name: '张家界荷花国际机场', aliases: ['张家界荷花机场', '张家界机场', '荷花机场'], city: '张家界', type: 'airport', lat: 29.1037, lng: 110.4432 },
  { name: '武陵源区', aliases: ['武陵源', '武陵源城区', '武陵源镇'], city: '张家界', type: 'area', lat: 29.3450, lng: 110.5500 },
  { name: '武陵源标志门', aliases: ['标志门', '吴家峪门票站', '武陵源标志门门票站', '森林公园标志门', '武陵源门票站'], city: '张家界', type: 'area', lat: 29.3417, lng: 110.5476 },
  { name: '张家界国家森林公园', aliases: ['武陵源国家森林公园', '张家界森林公园', '武陵源核心景区', '武陵源风景名胜区', '张家界国家森林公园门票站'], city: '张家界', type: 'spot', lat: 29.3150, lng: 110.4340 },
  { name: '袁家界', city: '张家界', type: 'spot', lat: 29.3283, lng: 110.4442 },
  { name: '杨家界', city: '张家界', type: 'spot', lat: 29.3210, lng: 110.4000 },
  { name: '天子山', aliases: ['天子山景区', '天子山观景台', '天子山贺龙公园'], city: '张家界', type: 'spot', lat: 29.3900, lng: 110.4380 },
  { name: '十里画廊', city: '张家界', type: 'spot', lat: 29.3560, lng: 110.4820 },
  { name: '金鞭溪', aliases: ['金鞭溪大峡谷'], city: '张家界', type: 'spot', lat: 29.3350, lng: 110.4560 },
  { name: '黄石寨', city: '张家界', type: 'spot', lat: 29.3230, lng: 110.4570 },
  { name: '百龙天梯', aliases: ['百龙电梯'], city: '张家界', type: 'spot', lat: 29.3272, lng: 110.4653 },
  { name: '天子山索道', aliases: ['天子山索道下站', '天子山索道上站'], city: '张家界', type: 'spot', lat: 29.3650, lng: 110.4470 },
  { name: '天门山', aliases: ['天门山国家森林公园', '天门山景区'], city: '张家界', type: 'spot', lat: 29.0530, lng: 110.4780 },
  { name: '天门洞', city: '张家界', type: 'spot', lat: 29.0576, lng: 110.4815 },
  { name: '天门山玻璃栈道', aliases: ['玻璃栈道'], city: '张家界', type: 'spot', lat: 29.0552, lng: 110.4770 },
  { name: '天门山索道下站', aliases: ['天门山索道站', '天门山索道'], city: '张家界', type: 'spot', lat: 29.1260, lng: 110.4820 },
  { name: '张家界大峡谷玻璃桥', aliases: ['大峡谷玻璃桥', '张家界大峡谷'], city: '张家界', type: 'spot', lat: 29.3920, lng: 110.6100 },
  { name: '宝峰湖', city: '张家界', type: 'spot', lat: 29.3660, lng: 110.5620 },
  { name: '黄龙洞', city: '张家界', type: 'spot', lat: 29.4040, lng: 110.5900 },
  { name: '溪布街', aliases: ['溪布街美食街', '溪布老街'], city: '张家界', type: 'spot', lat: 29.3453, lng: 110.5488 },
  { name: '大庸古城', aliases: ['大庸府城', '大庸古城景区'], city: '张家界', type: 'spot', lat: 29.1188, lng: 110.4745 },
  { name: '七十二奇楼', city: '张家界', type: 'spot', lat: 29.1310, lng: 110.4620 },
  { name: '土家风情园', aliases: ['张家界土家风情园'], city: '张家界', type: 'spot', lat: 29.1230, lng: 110.4560 },
  { name: '南门口美食街', aliases: ['南门口', '南门口夜市'], city: '张家界', type: 'spot', lat: 29.1195, lng: 110.4825 },
  { name: '十字街', aliases: ['张家界十字街'], city: '张家界', type: 'spot', lat: 29.1168, lng: 110.4790 },
  { name: '张家界市区', aliases: ['永定区', '张家界市中心', '张家界城区'], city: '张家界', type: 'area', lat: 29.1171, lng: 110.4792 },
  { name: '凤凰古城', aliases: ['凤凰'], city: '湘西', type: 'spot', lat: 27.9483, lng: 109.5996 },
  { name: '芙蓉镇', city: '湘西', type: 'spot', lat: 28.7440, lng: 110.0900 },
  // 云南（参考基线）
  { name: '告庄西双景', aliases: ['告庄', '星光夜市', '湄公河星光夜市'], city: '西双版纳', type: 'spot', lat: 22.0085, lng: 100.8035 },
  { name: '曼听公园', city: '西双版纳', type: 'spot', lat: 22.0045, lng: 100.7920 },
  { name: '中科院西双版纳热带植物园', aliases: ['中科院植物园', '西双版纳热带植物园', '植物园'], city: '西双版纳', type: 'spot', lat: 21.9250, lng: 101.2580 },
  { name: '野象谷', aliases: ['野象谷景区'], city: '西双版纳', type: 'spot', lat: 22.1770, lng: 100.8640 },
  { name: '西双版纳嘎洒国际机场', aliases: ['西双版纳机场', '嘎洒机场', '景洪机场'], city: '西双版纳', type: 'airport', lat: 21.9739, lng: 100.7604 },
  { name: '西双版纳站', aliases: ['西双版纳火车站'], city: '西双版纳', type: 'station', lat: 22.0350, lng: 100.7650 },
  { name: '和顺古镇', city: '腾冲', type: 'spot', lat: 24.9960, lng: 98.4520 },
  { name: '腾冲热海', aliases: ['热海景区', '热海'], city: '腾冲', type: 'spot', lat: 24.9370, lng: 98.4420 },
  { name: '腾冲火山地质公园', aliases: ['火山地质公园', '火山公园'], city: '腾冲', type: 'spot', lat: 25.0770, lng: 98.4420 },
  { name: '腾冲驼峰机场', aliases: ['腾冲机场'], city: '腾冲', type: 'airport', lat: 24.9381, lng: 98.4858 },
  { name: '勐焕大金塔', city: '芒市', type: 'spot', lat: 24.4260, lng: 98.5780 },
  { name: '芒市机场', aliases: ['德宏芒市机场'], city: '芒市', type: 'airport', lat: 24.4011, lng: 98.5308 },
  { name: '玉龙雪山', city: '丽江', type: 'spot', lat: 27.1040, lng: 100.1790 },
  { name: '丽江古城', aliases: ['大研古城'], city: '丽江', type: 'spot', lat: 26.8721, lng: 100.2299 },
  { name: '洱海', city: '大理', type: 'spot', lat: 25.7700, lng: 100.2000 },
  { name: '大理古城', city: '大理', type: 'spot', lat: 25.6920, lng: 100.1630 },
  { name: '苍山', city: '大理', type: 'spot', lat: 25.6600, lng: 100.1000 },
];

const ENTRIES: ReadonlyArray<GazetteerEntry> = [...SPOTS, ...cityEntries()];

function normalize(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s()（）【】[\]·・\-—_/\\]/g, '')
    .replace(/景区|风景名胜区|旅游区/g, '');
}

interface IndexedEntry {
  entry: GazetteerEntry;
  names: string[];
}

const INDEX: IndexedEntry[] = ENTRIES.map((entry) => ({
  entry,
  names: [entry.name, ...(entry.aliases ?? [])].map(normalize).filter((name) => name.length > 0),
}));

/** 精确匹配（规范名或别名）。 */
function findExact(needle: string, type?: TripPlaceType): GazetteerEntry | undefined {
  const candidates = INDEX.filter((item) => !type || item.entry.type === type);
  const hit = candidates.find((item) => item.names.includes(needle));
  return hit?.entry;
}

/**
 * 在地名词典中解析地点名。
 * @param name 原始名称
 * @param type 期望类型（只在该类型里找）
 */
export function lookupGazetteer(name: string, type?: TripPlaceType): GazetteerEntry | undefined {
  const needle = normalize(name);
  if (!needle) return undefined;
  const exact = findExact(needle, type);
  if (exact) return exact;
  // 包含匹配：选最长命中，避免「天门山」抢走「天门山索道下站」。
  // 两个方向都要求被包含的一方至少 3 个字：长度 < 3 的别名不参与，长度 < 3 的输入也不做反向包含，
  // 否则「古城」这类通用片区名会被「大庸古城」跨城市吸走。
  let best: { entry: GazetteerEntry; length: number } | undefined;
  for (const item of INDEX) {
    if (type && item.entry.type !== type) continue;
    for (const alias of item.names) {
      if (alias.length < 3) continue;
      const hit =
        (needle.includes(alias) && alias.length >= 3) || (alias.includes(needle) && needle.length >= 3);
      if (hit) {
        if (!best || alias.length > best.length) best = { entry: item.entry, length: alias.length };
      }
    }
  }
  return best?.entry;
}

/** 城市坐标（GCJ-02）。 */
export function lookupCityCoords(city: string): { lat: number; lng: number; canonical: string } | undefined {
  const needle = normalize(city);
  if (!needle) return undefined;
  for (const entry of ENTRIES) {
    if (entry.type !== 'city' && entry.type !== 'area') continue;
    const names = [entry.name, ...(entry.aliases ?? [])].map(normalize);
    if (names.some((name) => name === needle)) {
      return { lat: entry.lat, lng: entry.lng, canonical: entry.name };
    }
  }
  return undefined;
}

/** 词典条目总数（测试与诊断用）。 */
export const GAZETTEER_SIZE = ENTRIES.length;
