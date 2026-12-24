/**
 * 行程三方合并：草稿应用、存档恢复预览与冲突选择共用的纯函数。
 *
 * 规则：
 * - 仅一侧相对基线发生变化的字段/节点直接采用该侧结果；
 * - 两侧改成相同结果视为一致；
 * - 两侧对同一字段或节点做出不同修改时记为冲突，由用户显式选择「用草稿」或「用当前」；
 * - 步骤按稳定 id 对齐，地点按 id 对齐；两侧独立新增的内容都保留，按当前在前、草稿在后的确定顺序排列。
 */
import type { Trip, TripDay, TripStep } from '../trip/types.js';

export type MergeChoice = 'draft' | 'current';

export interface TripMergeConflict {
  /** 稳定冲突路径，用作解决选择的键。 */
  path: string;
  /** 便于界面展示的对象类别。 */
  entity: 'day' | 'step' | 'place' | 'trip';
  /** 面向用户的位置说明，如「第 2 天 · 步骤「游湖」· 时段」。 */
  label: string;
  base: unknown;
  current: unknown;
  draft: unknown;
}

export interface TripMergeInput {
  /** 草稿基准；为空表示整份替换草稿（无基线可合并）。 */
  base: Trip | null;
  current: Trip;
  draft: Trip;
  /** 已解决的冲突：未提供的冲突默认暂用当前值，并在 conflicts 中返回。 */
  resolutions?: Record<string, MergeChoice>;
}

export interface TripMergeResult {
  merged: Trip;
  conflicts: TripMergeConflict[];
  /** 合并结果是否与当前行程完全一致。 */
  identicalToCurrent: boolean;
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  title: '标题',
  summary: '决策要点',
  days: '天数安排',
  places: '地点',
  reminders: '提醒',
  extras: '其他费用',
  steps: '步骤顺序',
  do: '安排内容',
  slot: '时段',
  start_time: '开始时间',
  move: '交通',
  mode: '交通方式',
  from: '出发地',
  how: '交通说明',
  duration_min: '耗时',
  cost: '费用',
  category: '类别',
  line: '线路',
  first_last: '首末班',
  ticket_channel: '购票渠道',
  alert: '提示',
  meals: '餐食',
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  text: '内容',
  night: '住宿',
  area: '住宿片区',
  hotel: '酒店',
  reason: '选择理由',
  note: '备注',
  name: '名称',
  type: '类型',
  city: '城市',
  address: '地址',
  open_note: '开放说明',
  coords: '坐标',
  lat: '纬度',
  lng: '经度',
  crs: '坐标系',
  precision: '精度',
  source: '来源',
  ticket: '门票',
  low: '节俭价',
  high: '舒适价',
  basis: '计价口径',
  optional: '可选消费',
  rating: '评价',
  verdict: '建议',
  duration: '游玩时长',
  evidence: '依据',
  risk: '风险',
  tips: '贴士',
  dress: '穿衣',
  food: '吃食',
  getting_there: '到达方式',
  $order: '顺序',
  $item: '整项',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 深度比较（对象键顺序无关）。 */
export function tripValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => tripValuesEqual(item, b[index]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((key) => ao[key] !== undefined);
  const bKeys = Object.keys(bo).filter((key) => bo[key] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => key in bo && tripValuesEqual(ao[key], bo[key]));
}

function lookupDay(trip: Trip | undefined, dayNo: number): TripDay | undefined {
  if (!trip) return undefined;
  return Number.isInteger(dayNo) && dayNo >= 1 ? trip.days[dayNo - 1] : undefined;
}

function lookupStep(trip: Trip | undefined, stepId: string): TripStep | undefined {
  if (!trip) return undefined;
  for (const day of trip.days) {
    const step = day.steps.find((item) => item.id === stepId);
    if (step) return step;
  }
  return undefined;
}

function lookupPlaceName(trip: Trip | undefined, placeId: string): string | undefined {
  const name = trip?.places[placeId]?.name?.trim();
  return name || undefined;
}

function describeConflict(
  path: string,
  base: Trip | null,
  current: Trip,
  draft: Trip,
): { entity: TripMergeConflict['entity']; label: string } {
  const parts = path.split('.');
  const field = parts[parts.length - 1] ?? '';
  const fieldLabel = FIELD_LABELS[field] ?? field;
  if (parts[0] === 'places' && parts[1]) {
    const name =
      lookupPlaceName(current, parts[1]) ?? lookupPlaceName(draft, parts[1]) ?? lookupPlaceName(base ?? undefined, parts[1]) ?? parts[1];
    return {
      entity: 'place',
      label: `地点「${name}」· ${fieldLabel}`,
    };
  }
  if (parts[0] === 'days' && parts[1]) {
    const dayNo = Number(parts[1]);
    const day =
      lookupDay(current, dayNo) ?? lookupDay(draft, dayNo) ?? lookupDay(base ?? undefined, dayNo);
    const dayTitle = day?.title?.trim();
    const dayLabel = `第 ${dayNo} 天${dayTitle ? `「${dayTitle}」` : ''}`;
    if (parts[2] === 'steps' && parts[3]) {
      if (parts[3] === '$order') return { entity: 'step', label: `${dayLabel} · 步骤顺序` };
      const step =
        lookupStep(current, parts[3]) ??
        lookupStep(draft, parts[3]) ??
        lookupStep(base ?? undefined, parts[3]);
      const stepName = step?.do?.trim();
      const stepLabel = stepName ? `步骤「${stepName}」` : `步骤 ${parts[3]}`;
      return {
        entity: 'step',
        label: `${dayLabel} · ${stepLabel}${parts.length > 4 ? ` · ${fieldLabel}` : ''}`,
      };
    }
    return { entity: 'day', label: `${dayLabel}${parts.length > 2 ? ` · ${fieldLabel}` : ''}` };
  }
  return { entity: 'trip', label: fieldLabel };
}

function sameIdSequence(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function idArray(value: unknown): value is Array<Record<string, unknown> & { id: string }> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.id === 'string' &&
        item.id.trim().length > 0,
    )
  );
}

class Merger {
  readonly conflicts: TripMergeConflict[] = [];
  readonly conflictByPath = new Map<string, TripMergeConflict>();

  constructor(
    private readonly base: Trip | null,
    private readonly current: Trip,
    private readonly draft: Trip,
    private readonly resolutions: Record<string, MergeChoice>,
  ) {}

  merge(): Trip {
    return this.mergeValue(this.base ?? undefined, this.current, this.draft, '') as Trip;
  }

  private recordConflict(
    path: string,
    base: unknown,
    current: unknown,
    draft: unknown,
  ): unknown {
    const described = describeConflict(path, this.base, this.current, this.draft);
    const conflict: TripMergeConflict = {
      path,
      entity: described.entity,
      label: described.label,
      base: clone(base),
      current: clone(current),
      draft: clone(draft),
    };
    const existing = this.conflictByPath.get(path);
    if (!existing) {
      this.conflicts.push(conflict);
      this.conflictByPath.set(path, conflict);
    }
    const choice = this.resolutions[path] ?? 'current';
    return clone(choice === 'draft' ? draft : current);
  }

  private mergeValue(
    base: unknown,
    current: unknown,
    draft: unknown,
    path: string,
  ): unknown {
    if (tripValuesEqual(current, draft)) return clone(current);
    if (tripValuesEqual(current, base)) return clone(draft);
    if (tripValuesEqual(draft, base)) return clone(current);

    if (isPlainObject(current) && isPlainObject(draft)) {
      const baseObj = isPlainObject(base) ? base : {};
      return this.mergeObject(baseObj, current, draft, path);
    }
    if (Array.isArray(current) && Array.isArray(draft)) {
      const keyed = idArray(current) && idArray(draft) && (base === undefined || idArray(base));
      if (keyed) return this.mergeKeyedArray(base as Array<Record<string, unknown> & { id: string }> | undefined, current, draft, path);
      if (path === 'days') return this.mergeDays(base as TripDay[] | undefined, current, draft);
      return this.recordConflict(path, base, current, draft);
    }
    return this.recordConflict(path, base, current, draft);
  }

  private mergeObject(
    base: Record<string, unknown>,
    current: Record<string, unknown>,
    draft: Record<string, unknown>,
    path: string,
  ): Record<string, unknown> {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const source of [current, draft, base]) {
      for (const key of Object.keys(source)) {
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
    }
    const output: Record<string, unknown> = {};
    for (const key of keys) {
      const value = this.mergeValue(
        base[key],
        current[key],
        draft[key],
        path ? `${path}.${key}` : key,
      );
      if (value !== undefined) output[key] = value;
    }
    return output;
  }

  private mergeKeyedArray(
    base: Array<Record<string, unknown> & { id: string }> | undefined,
    current: Array<Record<string, unknown> & { id: string }>,
    draft: Array<Record<string, unknown> & { id: string }>,
    path: string,
  ): Array<Record<string, unknown>> {
    const baseMap = new Map((base ?? []).map((item) => [item.id, item]));
    const currentMap = new Map(current.map((item) => [item.id, item]));
    const draftMap = new Map(draft.map((item) => [item.id, item]));
    const ids: string[] = [];
    for (const source of [base ?? [], current, draft]) {
      for (const item of source) {
        if (!ids.includes(item.id)) ids.push(item.id);
      }
    }
    const merged = new Map<string, Record<string, unknown>>();
    for (const id of ids) {
      const value = this.mergeValue(
        baseMap.get(id),
        currentMap.get(id),
        draftMap.get(id),
        `${path}.${id}`,
      );
      if (value !== undefined) merged.set(id, value as Record<string, unknown>);
    }

    const order = this.mergeOrder(base ?? [], current, draft, path, merged);
    return order.map((id) => merged.get(id)).filter((item): item is Record<string, unknown> => Boolean(item));
  }

  private mergeOrder(
    base: Array<{ id: string }>,
    current: Array<{ id: string }>,
    draft: Array<{ id: string }>,
    path: string,
    merged: Map<string, unknown>,
  ): string[] {
    const baseIds = base.map((item) => item.id);
    const currentIds = current.map((item) => item.id);
    const draftIds = draft.map((item) => item.id);
    const baseSet = new Set(baseIds);
    const currentCommon = currentIds.filter((id) => baseSet.has(id));
    const draftCommon = draftIds.filter((id) => baseSet.has(id));
    const currentReordered = !sameIdSequence(currentCommon, baseIds);
    const draftReordered = !sameIdSequence(draftCommon, baseIds);

    let chosen: 'current' | 'draft' | 'base' = 'base';
    if (currentReordered && draftReordered) {
      if (sameIdSequence(currentCommon, draftCommon)) {
        chosen = 'current';
      } else {
        this.recordConflict(
          `${path}.$order`,
          baseIds,
          currentIds,
          draftIds,
        );
        chosen = this.resolutions[`${path}.$order`] === 'draft' ? 'draft' : 'current';
      }
    } else if (currentReordered) {
      chosen = 'current';
    } else if (draftReordered) {
      chosen = 'draft';
    }

    const order: string[] = [];
    const push = (id: string): void => {
      if (merged.has(id) && !order.includes(id)) order.push(id);
    };

    if (chosen === 'current') {
      for (const id of currentIds) push(id);
      for (const id of draftIds) {
        if (!baseSet.has(id)) push(id);
      }
    } else if (chosen === 'draft') {
      for (const id of draftIds) push(id);
      for (const id of currentIds) {
        if (!baseSet.has(id)) push(id);
      }
    } else {
      for (const id of baseIds) push(id);
      for (const id of currentIds) {
        if (!baseSet.has(id)) push(id);
      }
      for (const id of draftIds) {
        if (!baseSet.has(id)) push(id);
      }
      // 两侧共同保留的节点按当前顺序稳定收尾（防止基线中存在已合并的节点遗漏）。
      for (const id of currentIds) push(id);
      for (const id of draftIds) push(id);
    }
    for (const id of merged.keys()) push(id);
    return order;
  }

  private mergeDays(
    base: TripDay[] | undefined,
    current: TripDay[],
    draft: TripDay[],
  ): TripDay[] {
    const baseDays = base ?? [];
    const output: TripDay[] = [];
    const shared = baseDays.length;
    for (let index = 0; index < shared; index += 1) {
      const value = this.mergeValue(
        baseDays[index],
        current[index],
        draft[index],
        `days.${index + 1}`,
      );
      if (value !== undefined) output.push(value as TripDay);
    }
    const currentExtras = current.slice(shared);
    const draftExtras = draft.slice(shared);
    const pushExtra = (day: TripDay): void => {
      const exists = output.some(
        (item) =>
          item.title === day.title &&
          item.note === day.note &&
          tripValuesEqual(item.steps, day.steps),
      );
      if (!exists) output.push(clone(day));
    };
    for (const day of currentExtras) pushExtra(day);
    for (const day of draftExtras) pushExtra(day);
    return output;
  }
}

/**
 * 三方合并草稿与当前行程。
 *
 * 未提供解决选择的冲突会保留在 `conflicts` 中；调用方在写入前必须要求全部解决。
 * 当 `base` 为空时，按整份草稿替换当前行程。
 */
export function mergeTripDraft(input: TripMergeInput): TripMergeResult {
  const { base, current, draft } = input;
  const resolutions = input.resolutions ?? {};
  if (!base) {
    return {
      merged: clone(draft),
      conflicts: [],
      identicalToCurrent: tripValuesEqual(current, draft),
    };
  }
  const merger = new Merger(base, current, draft, resolutions);
  const merged = merger.merge();
  return {
    merged,
    conflicts: merger.conflicts,
    identicalToCurrent: tripValuesEqual(current, merged),
  };
}

/** 列出尚未在 resolutions 中明确选择的冲突路径。 */
export function unresolvedMergeConflicts(
  conflicts: readonly TripMergeConflict[],
  resolutions: Record<string, MergeChoice>,
): TripMergeConflict[] {
  return conflicts.filter((conflict) => !resolutions[conflict.path]);
}
