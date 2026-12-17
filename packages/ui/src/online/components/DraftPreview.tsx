/**
 * 草稿预览（兼容导出名）：委托给轻量只读行程视图。
 * 不挂 TripSurface、不生成导出 HTML。
 */
import { DraftItineraryView } from './DraftItineraryView.js';
import type { TripData } from '@tripatlas/core/types';

export interface DraftPreviewProps {
  payload: TripData;
  beforePayload: TripData | null;
  beforeLabel: string;
  showCompare: boolean;
  isFirstVersion: boolean;
  missingBeforeText?: string;
  changedDayNos: readonly number[];
  activeDay: number | null;
  focusKey?: number;
  onActiveDayChange: (dayNo: number | null) => void;
}

export function DraftPreview({
  payload,
  beforePayload,
  beforeLabel,
  showCompare,
  isFirstVersion,
  missingBeforeText,
  changedDayNos,
  activeDay,
  focusKey = 0,
  onActiveDayChange,
}: DraftPreviewProps): JSX.Element {
  return (
    <DraftItineraryView
      payload={payload}
      beforePayload={beforePayload}
      beforeLabel={beforeLabel}
      showCompare={!isFirstVersion && showCompare}
      missingBeforeText={
        isFirstVersion ? '首版内容，仅展示这份行程' : missingBeforeText ?? '改前版本暂不可用，只能查看改后内容。'
      }
      changedDayNos={changedDayNos}
      activeDay={activeDay}
      focusKey={focusKey}
      onActiveDayChange={onActiveDayChange}
    />
  );
}

export default DraftPreview;
