/**
 * 导入问题的界面文案（只输出人话，不暴露内部术语 / 错误码）。
 */
import { actionCanFix, issueKey, type AutoFixActionId, type ImportIssue } from '@tripatlas/core/parser';

/** 去掉文案里可能残留的内部术语。 */
export function sanitizeImportCopy(text: string): string {
  return text
    .replace(/骨架指纹/g, '文件校验信息')
    .replace(/指纹/g, '校验信息')
    .replace(/已降级到\s*P[123]\s*通道处理?/g, '将按普通文件继续处理')
    .replace(/P[123]\s*通道/g, '导入方式')
    .replace(/\bP[123]\b/g, '导入')
    .replace(/\bL[0-3]\b/g, '')
    .replace(/降级通道/g, '导入方式')
    .replace(/契约包?/g, '行程文件')
    .replace(/meta\.travelers/g, '出行人数')
    .replace(/contract_version/g, '文件版本')
    .replace(/renderer_version/g, '模板版本')
    .replace(/count_basis/g, '计价方式')
    .replace(/place_key/g, '地点')
    .replace(/from_key/g, '起点')
    .replace(/to_key/g, '终点')
    .replace(/node_key/g, '行程节点')
    .replace(/day_no/g, '天数')
    .replace(/，?是孤儿口碑/g, '')
    .replace(/原数据保持不变/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .trim();
}

/** 把一条校验问题翻译成用户能看懂的一句话。 */
export function friendlyIssueMessage(issue: ImportIssue): string {
  switch (issue.code) {
    case 'SKELETON_TAMPERED':
      return '这份网页文件可能被改动过，无法确认它是否来自原始模板。';
    case 'SKELETON_FOREIGN':
      return '这份网页文件来自不熟悉的模板版本。';
    case 'SKELETON_VERSION_UNSUPPORTED':
      return '这份行程的文件版本与当前版本不一致。';
    case 'STRUCT_MISSING_FIELD':
      if (issue.location.path.endsWith('/travelers')) {
        return '行程里没有写出行人数，人均花费暂时无法计算。';
      }
      return sanitizeImportCopy(issue.message);
    default:
      return sanitizeImportCopy(issue.message);
  }
}

/** 这条问题的全部选项（推荐动作在前，去重）。 */
export function issueOptions(issue: ImportIssue): Array<{ actionId: AutoFixActionId; recommended: boolean; fixable: boolean }> {
  const seen = new Set<AutoFixActionId>();
  const list: Array<{ actionId: AutoFixActionId; recommended: boolean; fixable: boolean }> = [];
  const push = (actionId: AutoFixActionId, recommended: boolean): void => {
    if (seen.has(actionId)) return;
    seen.add(actionId);
    list.push({ actionId, recommended, fixable: actionCanFix(issue, actionId) });
  };
  if (issue.autoFix) push(issue.autoFix.actionId, actionCanFix(issue, issue.autoFix.actionId));
  for (const alternative of issue.alternatives ?? []) {
    push(alternative.actionId, false);
  }
  // 若默认动作不能真正修复、但存在能修复的备选，把第一个可修复的备选视为推荐。
  if (!list.some((item) => item.recommended)) {
    const firstFixable = list.find((item) => item.fixable);
    if (firstFixable) firstFixable.recommended = true;
  }
  return list;
}

/** 默认预选：推荐动作（可修复项优先）。 */
export function defaultDecisionFor(issue: ImportIssue): AutoFixActionId | undefined {
  const options = issueOptions(issue);
  return options.find((item) => item.recommended)?.actionId ?? options.find((item) => item.fixable)?.actionId;
}

/** 选项的按钮文案（按问题类型给具体说法）。 */
export function friendlyOptionLabel(issue: ImportIssue, actionId: AutoFixActionId): string {
  if (actionId === 'create_placeholder_place') {
    if (issue.code === 'XREF_UNKNOWN_PLACE') return '补上这个地点';
    return '补上缺失的地点，挂上这条口碑';
  }
  if (actionId === 'drop_orphan_rating') return '删掉这条口碑';
  if (actionId === 'keep_as_is') return '原样保留';
  if (actionId === 'ignore_reference') {
    switch (issue.code) {
      case 'XREF_UNKNOWN_PLACE':
        return '从当天安排里移除这个地点引用';
      case 'XREF_ORPHAN_TRANSIT':
        return '删掉没有对应交通段的班线明细';
      case 'XREF_UNKNOWN_BUDGET_DAY':
        return '删掉这条挂错天的预算';
      case 'XREF_UNKNOWN_BUDGET_NODE':
        return '清除这条预算绑定的行程节点';
      case 'XREF_UNKNOWN_MEAL':
        return '移除失效的餐食关联';
      case 'STRUCT_MISSING_BUDGET_ID':
      case 'STRUCT_DUPLICATE_BUDGET_ID':
        return '自动补一个不重复的编号';
      case 'ENUM_INVALID_MEAL_SLOT':
        return '删掉餐次不合法的那一餐';
      default:
        return '按推荐方式处理';
    }
  }
  switch (actionId) {
    case 'map_enum_nearest':
      return '改成最接近的合法选项';
    case 'swap_low_high':
      return '对调两个价格';
    case 'clamp_to_zero':
      return '负数金额改成 0';
    case 'abs_amount':
      return '负数改成正数';
    case 'round_budget_amount':
      return '四舍五入到整元';
    case 'drop_invalid_segment':
      return '删掉起终点缺失的交通段';
    case 'truncate_days':
      return '去掉超出旅行日期的天数';
    case 'use_itinerary_dates':
      return '以行程里的日期为准更新旅行日期';
    case 'use_plan_dates':
      return '按出发日补齐日期';
    case 'infer_count_basis':
      return '自动补上计价方式';
    default:
      return '按推荐方式处理';
  }
}

/** 选项下的一句补充说明。 */
export function friendlyOptionNote(issue: ImportIssue, actionId: AutoFixActionId): string | null {
  if (actionId === 'keep_as_is') return '会按原样保留这条内容，确认导入时会明确列出，不算遗漏。';
  if (actionId === 'create_placeholder_place') return '会按口碑里的地点名补一个地点，口碑就能挂上了。';
  if (issue.code === 'XREF_UNKNOWN_PLACE' && actionId === 'ignore_reference') return '当天安排里不再显示这个找不到的地点。';
  if (issue.code === 'CONTENT_TRANSIT_MISSING_LONGHAUL') return '缺失的班次信息不会阻止导入。';
  return null;
}

/** 把问题映射成建草稿时上报的字段列表。 */
export function fieldsForIssue(issue: ImportIssue): string[] | undefined {
  if (issue.location.day_no !== undefined) return [`days.${issue.location.day_no}`];
  if (issue.location.place_key) return [`places.${issue.location.place_key}`];
  return undefined;
}

/** 这条问题是否提供了“原样保留”选项（只有允许用户确认保留的问题才能这样处理）。 */
export function allowsKeepAsIs(issue: ImportIssue): boolean {
  return issueOptions(issue).some((option) => option.actionId === 'keep_as_is');
}

/** 结果里是否可以真正点选的处理动作（修复动作或明确的“原样保留”）。 */
export function actionableOptions(issue: ImportIssue): Array<{
  actionId: AutoFixActionId;
  recommended: boolean;
  fixable: boolean;
}> {
  return issueOptions(issue).filter((option) => option.fixable || option.actionId === 'keep_as_is');
}

/** 去重后的阻塞问题（同一 `issueKey` 只保留一条）。 */
export function uniqueBlockingIssues(issues: readonly ImportIssue[]): ImportIssue[] {
  const seen = new Set<string>();
  const list: ImportIssue[] = [];
  for (const issue of issues) {
    if (issue.severity !== 'blocking') continue;
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(issue);
  }
  return list;
}
