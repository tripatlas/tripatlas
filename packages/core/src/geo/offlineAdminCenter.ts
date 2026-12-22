/**
 * 内置离线行政区中心查询（仅 city / area）：
 * - 覆盖省级与地级行政区中心点（GCJ-02），用于 AI 生成未给出坐标或高德不可用 / 无明确候选时兜底；
 * - 结果固定标记为 approximate / source:'offline_admin'，不会把城市中心冒充具体 POI 的精确坐标；
 * - 只做名称匹配，不猜测相似名；短名冲突（如「吉林」「海南」）按歧义处理返回空。
 */
import type { GeocodeCandidate } from '../ports/geocoder.js';
import type { OfflineAdminCenterLookup } from './resolve.js';
import { CHINA_ADMIN_CENTERS } from './chinaAdminCenters.js';

interface AdminCenterEntry {
  name: string;
  lng: number;
  lat: number;
}

const ETHNIC_SUFFIXES = [
  '维吾尔',
  '柯尔克孜',
  '哈萨克',
  '达斡尔',
  '鄂温克',
  '鄂伦春',
  '塔吉克',
  '乌孜别克',
  '俄罗斯',
  '塔塔尔',
  '朝鲜',
  '土家',
  '景颇',
  '傈僳',
  '哈尼',
  '纳西',
  '拉祜',
  '布依',
  '独龙',
  '普米',
  '布朗',
  '基诺',
  '德昂',
  '阿昌',
  '锡伯',
  '仫佬',
  '毛南',
  '仡佬',
  '撒拉',
  '东乡',
  '保安',
  '裕固',
  '蒙古',
  '苗',
  '侗',
  '彝',
  '白',
  '傣',
  '壮',
  '瑶',
  '羌',
  '黎',
  '水',
  '佤',
  '怒',
  '满',
  '畲',
  '京',
  '回',
  '藏',
] as const;

const PROVINCE_SHORT_NAMES: Readonly<Record<string, string>> = {
  内蒙古自治区: '内蒙古',
  广西壮族自治区: '广西',
  西藏自治区: '西藏',
  宁夏回族自治区: '宁夏',
  新疆维吾尔自治区: '新疆',
  香港特别行政区: '香港',
  澳门特别行政区: '澳门',
};

function stripEthnicSuffixes(value: string): string {
  let current = value;
  for (;;) {
    let matched: string | null = null;
    for (const ethnic of ETHNIC_SUFFIXES) {
      if (current.endsWith(`${ethnic}族`)) {
        matched = `${ethnic}族`;
        break;
      }
      // 自治区 / 自治州名里偶尔省略「族」（如 博尔塔拉蒙古自治州），仅对多字族名生效。
      if (ethnic.length >= 2 && current.endsWith(ethnic)) {
        matched = ethnic;
        break;
      }
    }
    if (!matched) return current;
    const next = current.slice(0, -matched.length);
    if (!next) return current;
    current = next;
  }
}

/** 去掉行政区划后缀，得到常用简称；无法识别时返回去空白后的原名。 */
export function adminCenterShortName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, '');
  if (!name) return '';
  const provinceShort = PROVINCE_SHORT_NAMES[name];
  if (provinceShort) return provinceShort;
  if (name.endsWith('特别行政区')) return name.slice(0, -'特别行政区'.length);
  if (name.endsWith('自治区')) return stripEthnicSuffixes(name.slice(0, -'自治区'.length)) || name;
  if (name.endsWith('省')) return name.slice(0, -1);
  if (name.endsWith('自治州')) return stripEthnicSuffixes(name.slice(0, -'自治州'.length)) || name;
  if (name.endsWith('地区')) return name.slice(0, -'地区'.length);
  if (name.endsWith('盟')) return name.slice(0, -1);
  if (name.endsWith('市')) return name.slice(0, -1);
  return name;
}

function buildIndex(): {
  byFullName: Map<string, AdminCenterEntry>;
  byAlias: Map<string, AdminCenterEntry | null>;
} {
  const byFullName = new Map<string, AdminCenterEntry>();
  const byAlias = new Map<string, AdminCenterEntry | null>();
  const registerAlias = (key: string, entry: AdminCenterEntry): void => {
    if (!key) return;
    const existing = byAlias.get(key);
    if (existing === undefined) {
      byAlias.set(key, entry);
    } else if (existing && (existing.lng !== entry.lng || existing.lat !== entry.lat)) {
      // 简称撞名（如「海南」= 海南省 / 海南藏族自治州，「吉林」= 吉林省 / 吉林市）不猜测。
      byAlias.set(key, null);
    }
  };
  for (const [name, lng, lat] of CHINA_ADMIN_CENTERS) {
    const entry: AdminCenterEntry = { name, lng, lat };
    byFullName.set(name, entry);
    const short = adminCenterShortName(name);
    registerAlias(short, entry);
    if (name.endsWith('自治州') && short) registerAlias(`${short}州`, entry);
  }
  return { byFullName, byAlias };
}

let cachedIndex: ReturnType<typeof buildIndex> | null = null;

function index(): ReturnType<typeof buildIndex> {
  cachedIndex ??= buildIndex();
  return cachedIndex;
}

function findCenter(rawName: string): AdminCenterEntry | null {
  const cleaned = rawName.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  const { byFullName, byAlias } = index();
  const full = byFullName.get(cleaned);
  if (full) return full;
  const alias = byAlias.get(cleaned);
  if (alias) return alias;
  const short = adminCenterShortName(cleaned);
  if (short && short !== cleaned) {
    const fromShort = byAlias.get(short);
    if (fromShort) return fromShort;
  }
  return null;
}

/** 内置离线行政区中心查询：仅响应 city / area，统一返回 approximate 候选。 */
export const defaultOfflineAdminCenterLookup = {
  lookup({ name, type }): GeocodeCandidate | null {
    if (type !== 'city' && type !== 'area') return null;
    const center = findCenter(name);
    if (!center) return null;
    return {
      name: center.name,
      lng: center.lng,
      lat: center.lat,
      crs: 'gcj02',
      precision: 'approximate',
    };
  },
} satisfies OfflineAdminCenterLookup;
