/**
 * 平台统一日期字段。
 * ---------------------------------------------------------------
 * 基于 MUI X `DatePicker`，统一中文本地化、日期格式与主题外观，
 * 对外仍只收发 `YYYY-MM-DD` 字符串 —— 表单与接口契约不感知 Dayjs 对象。
 */

import type { ReactNode } from 'react';
import useMediaQuery from '@mui/material/useMediaQuery';
import dayjs, { type Dayjs } from 'dayjs';
import 'dayjs/locale/zh-cn';
import { DatePicker } from '@mui/x-date-pickers/DatePicker';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';
import { zhCN } from '@mui/x-date-pickers/locales';

/** 对外数据格式（与表单 / 接口字段一致）。 */
const ISO_DATE_FORMAT = 'YYYY-MM-DD';

/** 输入框展示格式。 */
const DISPLAY_DATE_FORMAT = 'YYYY年MM月DD日';

/** 与 MUI X DatePicker 判定桌面 / 移动模式的媒体查询保持一致。 */
const DESKTOP_MODE_MEDIA_QUERY = '(pointer: fine)';

/** 中文文案（清除、今天、月份切换等）。 */
const ZH_LOCALE_TEXT = zhCN.components.MuiLocalizationProvider.defaultProps.localeText;

/**
 * 把 `YYYY-MM-DD` 解析为本地日期；非法日期（如 2 月 30 日）返回 null。
 * 不用 `new Date('YYYY-MM-DD')`，避免按 UTC 解析后在西半球显示成前一天。
 */
function parseIsoDate(value: string | undefined): Dayjs | null {
  if (!value) return null;
  const parsed = dayjs(value);
  if (!parsed.isValid() || parsed.format(ISO_DATE_FORMAT) !== value) return null;
  return parsed;
}

/** 平台日期字段属性。 */
export interface PlatformDatePickerProps {
  /** 字段标签。 */
  label: string;
  /** 当前值（`YYYY-MM-DD`，空字符串表示未选）。 */
  value: string;
  /** 值变化回调（清空时传空字符串）。 */
  onChange: (value: string) => void;
  /** 可选下限（`YYYY-MM-DD`，早于该日的日期在日历中置灰）。 */
  min?: string;
  /** 可选上限（`YYYY-MM-DD`，晚于该日的日期在日历中置灰）。 */
  max?: string;
  /** 是否必填。 */
  required?: boolean;
  /** 是否禁用。 */
  disabled?: boolean;
  /** 是否显示错误态。 */
  error?: boolean;
  /** 辅助提示文案。 */
  helperText?: ReactNode;
  /** 透传到原生输入框的测试标识。 */
  testId?: string;
}

/** 平台统一日期字段。 */
export function PlatformDatePicker({
  label,
  value,
  onChange,
  min,
  max,
  required = false,
  disabled = false,
  error = false,
  helperText,
  testId,
}: PlatformDatePickerProps): JSX.Element {
  // 移动端默认的「取消 / 确认」动作栏保留不动；桌面端点选即关闭，补「清除 / 今天」两个快捷动作。
  const isDesktop = useMediaQuery(DESKTOP_MODE_MEDIA_QUERY, { defaultMatches: true });
  return (
    <LocalizationProvider dateAdapter={AdapterDayjs} adapterLocale="zh-cn" localeText={ZH_LOCALE_TEXT}>
      <DatePicker
        label={label}
        value={parseIsoDate(value)}
        onChange={(next) => onChange(next && next.isValid() ? next.format(ISO_DATE_FORMAT) : '')}
        minDate={parseIsoDate(min) ?? undefined}
        maxDate={parseIsoDate(max) ?? undefined}
        format={DISPLAY_DATE_FORMAT}
        disabled={disabled}
        slotProps={{
          ...(isDesktop
            ? {
                actionBar: {
                  actions: required ? (['today'] as const) : (['clear', 'today'] as const),
                  sx: {
                    px: 1.5,
                    pt: 0.5,
                    pb: 1,
                    borderTop: '1px solid',
                    borderColor: 'divider',
                    justifyContent: required ? 'flex-end' : 'space-between',
                  },
                },
              }
            : {}),
          textField: {
            size: 'small',
            fullWidth: true,
            required,
            error,
            helperText,
            inputProps: testId ? { 'data-testid': testId } : undefined,
            sx: {
              '& .MuiInputBase-input': {
                WebkitTapHighlightColor: 'transparent',
              },
            },
          },
        }}
      />
    </LocalizationProvider>
  );
}

export default PlatformDatePicker;
