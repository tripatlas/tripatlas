/**
 * 草稿采纳时的计划日期/天数同步规则（core 纯函数，服务端与本地共用）。
 *
 * 业务口径：行程自身的天数是唯一真源；计划日期是初始/参考信息。
 * 只有用户采纳「天数发生变化」的草稿时，才同步计划：出发日期不变，返回日期按实际天数重算；
 * 计划显式保存了天数（plans.days）时同步为实际天数；没有出发日期的计划不改日期。
 */

/** 计划侧可参与天数计算的字段。 */
export interface PlanDaySyncInput {
  start_date?: string | null;
  end_date?: string | null;
  days?: number | null;
}

/** 草稿评审页提前展示的计划同步说明数据。 */
export interface DraftPlanSync {
  days_before: number;
  days_after: number;
  start_date: string | null;
  end_date_before: string | null;
  end_date_after: string | null;
  /** 计划显式天数（plans.days）是否会被同步。 */
  plan_days_synced: boolean;
  /** 采纳后是否真的会修改计划。 */
  will_update: boolean;
}

/** 采纳时要写回计划的字段补丁。 */
export interface PlanDaySyncPatch {
  end_date?: string;
  days?: number;
}

export interface DraftPlanSyncResult {
  sync: DraftPlanSync;
  patch: PlanDaySyncPatch;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

function cleanDate(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return ISO_DATE_RE.test(trimmed) ? trimmed : null;
}

/** 在 YYYY-MM-DD 上加减天数（UTC，避免时区与夏令时误差）。 */
export function addDaysToIsoDate(date: string, offset: number): string | null {
  const cleaned = cleanDate(date);
  if (!cleaned || !Number.isInteger(offset)) return null;
  const [year, month, day] = cleaned.split('-').map(Number);
  const time = Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1) + offset * DAY_MS;
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString().slice(0, 10);
}

/** 含首尾的日期区间天数；缺日期或区间非法返回 0。 */
export function planDaysFromRange(
  startDate: string | null | undefined,
  endDate: string | null | undefined,
): number {
  const start = cleanDate(startDate);
  const end = cleanDate(endDate);
  if (!start || !end) return 0;
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  return Math.floor((endMs - startMs) / DAY_MS) + 1;
}

/** 计划当前的天数：优先显式 days（与 tripPlanContextFromPlan 一致），其次日期区间，否则 0（未定）。 */
export function planDayCount(plan: PlanDaySyncInput): number {
  const explicit = plan.days;
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0) return explicit;
  return planDaysFromRange(plan.start_date, plan.end_date);
}

/**
 * 计算采纳某份草稿时是否需要同步计划日期/天数。
 *
 * @param plan 当前计划（服务端 PlanRow 或本地 Plan 映射后的字段）
 * @param daysBefore 采纳前的行程天数（当前生效版本；首版草稿可用 planDayCount）
 * @param daysAfter 草稿行程天数
 */
export function computeDraftPlanSync(
  plan: PlanDaySyncInput,
  daysBefore: number,
  daysAfter: number,
): DraftPlanSyncResult {
  const start = cleanDate(plan.start_date);
  const endBefore = cleanDate(plan.end_date);
  const before = Number.isInteger(daysBefore) && daysBefore > 0 ? daysBefore : planDayCount(plan);
  const after = Number.isInteger(daysAfter) && daysAfter > 0 ? daysAfter : 0;
  let endAfter = endBefore;
  const patch: PlanDaySyncPatch = {};
  const daysChanged = after > 0 && before !== after;

  if (daysChanged) {
    if (start) {
      const computed = addDaysToIsoDate(start, after - 1);
      if (computed) {
        endAfter = computed;
        if (computed !== endBefore) patch.end_date = computed;
      }
    }
    if (typeof plan.days === 'number' && plan.days !== after) patch.days = after;
  }

  const willUpdate = patch.end_date !== undefined || patch.days !== undefined;
  return {
    sync: {
      days_before: before,
      days_after: after,
      start_date: start,
      end_date_before: endBefore,
      end_date_after: endAfter,
      plan_days_synced: patch.days !== undefined,
      will_update: willUpdate,
    },
    patch,
  };
}

/** 草稿评审页的提前告知文案；无需同步计划时返回 null。 */
export function describeDraftPlanSync(sync: DraftPlanSync | null | undefined): string | null {
  if (!sync || !sync.will_update || sync.days_after <= 0) return null;
  const daysText =
    sync.days_before <= 0
      ? `行程天数 ${sync.days_after} 天`
      : sync.days_before !== sync.days_after
        ? `行程天数 ${sync.days_before}→${sync.days_after}`
        : `行程天数 ${sync.days_after} 天`;
  const parts: string[] = [];
  if (sync.start_date && sync.end_date_after) {
    if (sync.end_date_before && sync.end_date_before !== sync.end_date_after) {
      parts.push(`计划返回日期 ${sync.end_date_before}→${sync.end_date_after}`);
    } else if (!sync.end_date_before) {
      parts.push(`计划返回日期设为 ${sync.end_date_after}`);
    } else if (sync.plan_days_synced) {
      parts.push(`计划天数同步为 ${sync.days_after}`);
    } else {
      parts.push(`计划返回日期保持 ${sync.end_date_after}`);
    }
  } else if (sync.plan_days_synced) {
    parts.push(`计划天数同步为 ${sync.days_after}`);
  }
  if (parts.length === 0) return null;
  return `${daysText}，${parts.join('，')}，采纳后生效`;
}
