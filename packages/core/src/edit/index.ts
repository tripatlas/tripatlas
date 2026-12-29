/**
 * 行程编译视图的差异对比（`@tripatlas/core/edit`）。
 *
 * 行程的编辑已经收口到 `trip/ops.ts`（作者态语义操作），这里只保留
 * 草稿评审页需要的只读视图对比：`diffTrips(before, after)` 与摘要函数。
 */

export {
  diffTrips,
  summarizeTripDiff,
  type DayDiff,
  type DiffLine,
  type DiffLineKind,
  type DiffTarget,
  type DiffTargets,
  type TripDiff,
  type TripDiffSection,
} from './diff.js';
export type { PlaceAttrsPatch, RatingPatch } from './types.js';
export {
  mergeTripDraft,
  unresolvedMergeConflicts,
  tripValuesEqual,
  type MergeChoice,
  type TripMergeConflict,
  type TripMergeInput,
  type TripMergeResult,
} from './merge.js';
export { buildDraftReview, type DraftReviewModel, type ReviewImpact } from './draftReview.js';
