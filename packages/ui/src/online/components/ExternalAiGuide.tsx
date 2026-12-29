/**
 * 外部 AI 交互的公共引导组件：
 * - `ExternalAiSteps`：复制 → 发给 AI → 粘贴回复 / 查看草稿的步骤条；
 * - `ExternalAiScopeChips`：提示词本次携带内容的摘要标签。
 */
import Box from '@mui/material/Box';

/** 步骤引导属性。 */
export interface ExternalAiStepsProps {
  steps: readonly string[];
  /** 当前步骤下标（0 起），用于高亮；缺省不高亮。 */
  active?: number;
  testId?: string;
}

/** 横向步骤条（移动端自动换行）。 */
export function ExternalAiSteps({ steps, active, testId }: ExternalAiStepsProps): JSX.Element {
  return (
    <Box component="ol" className="ta-external-steps" data-testid={testId}>
      {steps.map((step, index) => (
        <Box
          component="li"
          aria-current={active === index ? 'step' : undefined}
          key={`${index}-${step}`}
          className={
            active === index
              ? 'ta-external-steps__item ta-external-steps__item--active'
              : active !== undefined && index < active
                ? 'ta-external-steps__item ta-external-steps__item--done'
                : 'ta-external-steps__item'
          }
          data-testid={testId ? `${testId}-step-${index + 1}` : undefined}
        >
          <span className="ta-external-steps__index">{index + 1}</span>
          <span>{step}</span>
        </Box>
      ))}
    </Box>
  );
}

/** 提示词携带范围标签属性。 */
export interface ExternalAiScopeChipsProps {
  items: readonly string[];
  testId?: string;
}

/** 提示词内容摘要标签（例如：第 2 天 / 3 个地点 / 全部住宿）。 */
export function ExternalAiScopeChips({ items, testId }: ExternalAiScopeChipsProps): JSX.Element | null {
  const visible = items.filter((item) => item.trim() !== '');
  if (visible.length === 0) return null;
  return (
    <div className="ta-external-scope" data-testid={testId}>
      <span className="ta-external-scope__label">本次提示词包含：</span>
      {visible.map((item) => (
        <span key={item} className="ta-chip">
          {item}
        </span>
      ))}
    </div>
  );
}
