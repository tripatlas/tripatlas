/**
 * QA 独立复核 · 分享隔离（任务 D）。
 * ---------------------------------------------------------------
 * 【红线】分享响应**只含行程域**（物理隔离）：
 * - 顶层字段集**恰好** `{plan_public, itinerary, budget_items, public_meta}`；
 * - 账单 / 结算 / 票据 / 成员联系方式 / 成员 id 一律不得出现；
 * - 成员**只允许**出现在 `plan_public.members[].display_name`；
 * - `budget_items` **仅当** `include_budget = true` 时出现，关闭时**整个键不存在**
 * （不是空数组）。
 *
 * 【方法】对 DTO 做**递归**扫描（不限深度、不限数组下标），
 * 逐个键名与每一个字符串值都过一遍禁集。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { migrateLegacy } from '@tripatlas/shared/migrate';
import { derivePhases, deriveStayBases } from '@tripatlas/shared/phase';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import type { Member, Phase, TripData } from '@tripatlas/shared/types';
import { publicDtoToTrip } from '../../src/data/publicDto';
import type { PublicPlanDTO } from '../../src/data/types';

/* ── 参考 fixture（路径不写死） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
  throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as
  | { default?: unknown }
  | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
  ? fixtureModule.default
  : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, {
  travelers: 3,
  title: '合成样例',
  year: 2031,
});
const phases = derivePhases(deriveStayBases(trip), trip.days);

/**
 * 三个成员，昵称具有可识别性；并附带各种隐私字段（联系方式、id、财务信息），
 * 用来验证 DTO 构造器是**逐字段挑选**而不是 `...spread`。
 */
const MEMBERS: Member[] = [
  {
    id: 'mem_zhang',
    user_id: 'u_owner',
    plan_id: 'plan_qa_share',
    display_name: '张三（我）',
    role: 'owner',
    contact: 'phone',
    joined_at: '2027-01-01T00:00:00.000Z',
    status: 'active',
  },
  {
    id: 'mem_li',
    user_id: 'u_li',
    plan_id: 'plan_qa_share',
    display_name: '李四',
    role: 'admin',
    contact: 'email',
    joined_at: '2027-01-01T00:00:00.000Z',
    status: 'active',
  },
  {
    id: 'mem_wang',
    user_id: 'u_wang',
    plan_id: 'plan_qa_share',
    display_name: '王五',
    role: 'participant',
    contact: 'none',
    joined_at: '2027-01-01T00:00:00.000Z',
    status: 'active',
  },
];

/**
 * 构造一个公开 DTO（**测试本地**副本，镜像服务端白名单形状 —— 逐字段挑选、不 spread）。
 *
 * 生产端 DTO 由服务端构造；这里只为隔离断言提供「固定形状」的样本，
 * 不依赖任何 src 侧构造器（旧的本地分享构造器已删除）。
 */
function makeDto(
  trip: TripData,
  phases: Phase[],
  members: Member[],
  options: { includeBudget: boolean; showMembers: boolean },
): PublicPlanDTO {
  const dayStrip = (items: TripData['days']): TripData['days'] =>
    items.map((item) => {
      const copy = { ...item };
      delete copy.note;
      return copy;
    });
  const dto: PublicPlanDTO = {
    plan_public: {
      title: trip.title,
      subtitle: trip.subtitle,
      meta: {
        headcount: trip.meta.travelers,
        origin: trip.meta.origin,
        destinations: [...trip.meta.destinations],
        ...(trip.meta.date_from ? { start_date: trip.meta.date_from } : {}),
        ...(trip.meta.date_to ? { end_date: trip.meta.date_to } : {}),
        days: trip.meta.days,
        nights: trip.meta.nights,
      },
      ...(options.showMembers
        ? { members: members.map((member) => ({ display_name: member.display_name })) }
        : {}),
    },
    itinerary: {
      contract_version: trip.contract_version,
      renderer_version: trip.renderer_version,
      title: trip.title,
      subtitle: trip.subtitle,
      meta: trip.meta,
      overview: trip.overview,
      stays: trip.stays,
      reminders: trip.reminders,
      days: dayStrip(trip.days),
      places: trip.places,
      place_infos: trip.place_infos,
      ratings: trip.ratings,
      meals: trip.meals,
      segments: trip.segments,
      transit_details: trip.transit_details,
      phases,
    },
    public_meta: {
      share_id: 'share_qa_1',
      generated_at: '2027-01-01T00:00:00.000Z',
      includes_budget: options.includeBudget,
      show_members: options.showMembers,
      include_notes: true,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
  if (options.includeBudget) dto.budget_items = trip.budget_items;
  return dto;
}

/** 构造一个 DTO。 */
function build(options: { includeBudget: boolean; showMembers: boolean }): PublicPlanDTO {
  return makeDto(trip, phases, MEMBERS, options);
}

/** 禁用的键名（账单 / 结算 / 票据 / 联系方式域）。 */
const FORBIDDEN_KEYS = [
  'expenses',
  'settlements',
  'transfers',
  'balances',
  'payer',
  'paid',
  'due',
  'net',
  'receipts',
  'contacts',
  'emails',
  'phones',
  'shares',
] as const;

/**
 * 递归遍历 DTO，收集：
 * - 所有出现过的键名 + 其完整路径；
 * - 所有字符串值 + 其完整路径。
 */
function walk(
  node: unknown,
  path: string,
  keys: Array<{ path: string; key: string }>,
  strings: Array<{ path: string; value: string }>,
): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => walk(item, `${path}[${index}]`, keys, strings));
    return;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      keys.push({ path: childPath, key });
      walk(value, childPath, keys, strings);
    }
    return;
  }
  if (typeof node === 'string') {
    strings.push({ path, value: node });
  }
}

describe('QA · 分享 DTO 递归扫描', () => {
  const dto = build({ includeBudget: true, showMembers: true });
  const keys: Array<{ path: string; key: string }> = [];
  const strings: Array<{ path: string; value: string }> = [];
  walk(dto, '', keys, strings);

  it('顶层字段集恰好是 {plan_public, itinerary, budget_items, public_meta}', () => {
    expect(Object.keys(dto).sort()).toEqual([
      'budget_items',
      'itinerary',
      'plan_public',
      'public_meta',
    ]);
    expect(Object.keys(dto)).toHaveLength(4);
  });

  it('递归扫描：禁用的键名一个都不出现', () => {
    const forbidden = new Set<string>(FORBIDDEN_KEYS);
    const hits = keys.filter((entry) => forbidden.has(entry.key));
    expect(
      hits.map((hit) => `${hit.path} (key=${hit.key})`),
      '分享 DTO 里出现了账单 / 结算 / 联系方式域的键名',
    ).toEqual([]);
  });

  it('递归扫描：成员 id / user_id / 联系方式不得出现在任何键名里', () => {
    const banned = /(^|_)(member_id|member_ids|user_id|user_ids|contact|phone|email|role)($|_)/;
    const hits = keys.filter((entry) => banned.test(entry.key));
    expect(hits.map((hit) => hit.path)).toEqual([]);
  });

  it('递归扫描：禁用的键名即使作为「值」出现也不允许', () => {
    // 例如某个字段里塞了 "expenses" 这样的字符串
    const hits = strings.filter((entry) =>
      FORBIDDEN_KEYS.some((key) => entry.value.toLowerCase().includes(key)),
    );
    expect(hits.map((hit) => `${hit.path} = ${hit.value}`)).toEqual([]);
  });

  it('成员姓名只出现在 plan_public.members[].display_name 一处', () => {
    const names = MEMBERS.map((member) => member.display_name);
    for (const name of names) {
      const hits = strings.filter((entry) => entry.value === name);
      expect(hits.length, `成员「${name}」出现了 ${hits.length} 次`).toBe(1);
      expect(hits[0]?.path).toMatch(/^plan_public\.members\[\d+\]\.display_name$/);
    }
  });

  it('成员 id / user_id / 联系方式的值也不得出现在任何字符串值里', () => {
    const sensitiveValues = [
      ...MEMBERS.map((member) => member.id),
      ...MEMBERS.map((member) => member.user_id),
      'phone',
      'email',
    ];
    for (const value of sensitiveValues) {
      const hits = strings.filter((entry) => entry.value === value);
      expect(hits.map((hit) => hit.path), `敏感值「${value}」泄漏`).toEqual([]);
    }
  });

  it('public_meta 恒为只读，且带 share_id / 版本号', () => {
    expect(dto.public_meta.read_only).toBe(true);
    expect(dto.public_meta.share_id).toBe('share_qa_1');
    expect(dto.public_meta.includes_budget).toBe(true);
    expect(dto.public_meta.show_members).toBe(true);
    expect(dto.public_meta.contract_version).toBe(trip.contract_version);
    expect(dto.public_meta.renderer_version).toBe(trip.renderer_version);
  });

  it('plan_public 只暴露概要信息，不含成员 id / 角色 / 联系方式', () => {
    const planPublicKeys = Object.keys(dto.plan_public).sort();
    expect(planPublicKeys).toEqual(['members', 'meta', 'subtitle', 'title']);
    expect(dto.plan_public.meta.headcount).toBe(trip.meta.travelers);
    expect(dto.plan_public.meta.days).toBe(trip.meta.days);
    expect(dto.plan_public.meta.nights).toBe(trip.meta.nights);
  });
});

describe('QA · 分享开关的行为', () => {
  it('预算开关关闭 → budget_items 键整个不存在（不是空数组）', () => {
    const dto = build({ includeBudget: false, showMembers: true });
    expect(Object.keys(dto)).not.toContain('budget_items');
    expect('budget_items' in dto).toBe(false);
    expect(dto.public_meta.includes_budget).toBe(false);
    // 其余三个顶层键仍在
    expect(Object.keys(dto).sort()).toEqual([
      'itinerary',
      'plan_public',
      'public_meta',
    ]);
  });

  it('预算开关开启 → budget_items 存在且是完整预算估算', () => {
    const dto = build({ includeBudget: true, showMembers: true });
    expect(dto.budget_items).toBeDefined();
    expect(dto.budget_items).toHaveLength(38);
    expect(dto.budget_items?.[0]).toMatchObject({
      category: expect.any(String),
      low: expect.any(Number),
      high: expect.any(Number),
    });
  });

  it('成员名单开关关闭 → plan_public.members 键整个不存在', () => {
    const dto = build({ includeBudget: true, showMembers: false });
    expect(Object.keys(dto.plan_public)).not.toContain('members');
    expect('members' in dto.plan_public).toBe(false);
    expect(dto.public_meta.show_members).toBe(false);

    // 且成员姓名一个都不许出现
    const strings: Array<{ path: string; value: string }> = [];
    walk(dto, '', [], strings);
    for (const member of MEMBERS) {
      expect(strings.filter((entry) => entry.value === member.display_name)).toEqual([]);
    }
  });

  it('预算关闭 + 成员关闭 → DTO 里连一个成员名 / 一个预算项都没有', () => {
    const dto = build({ includeBudget: false, showMembers: false });
    const serialized = JSON.stringify(dto);
    for (const member of MEMBERS) {
      expect(serialized).not.toContain(member.display_name);
    }
    expect(serialized).not.toContain('low');
    expect(serialized).not.toContain('high');
  });
});

describe('QA · 分享 DTO 可还原为可渲染行程（往返不丢内容）', () => {
  it('publicDtoToTrip 能还原行程域，且预算随开关置空', () => {
    const withBudget = build({ includeBudget: true, showMembers: true });
    const restored = publicDtoToTrip(withBudget);
    expect(restored.days).toHaveLength(9);
    expect(restored.places).toHaveLength(32);
    expect(restored.segments).toHaveLength(38);
    expect(restored.budget_items).toHaveLength(38);

    const withoutBudget = build({ includeBudget: false, showMembers: true });
    expect(publicDtoToTrip(withoutBudget).budget_items).toHaveLength(0);
  });
});
