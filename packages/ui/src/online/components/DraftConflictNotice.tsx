/**
 * 版本冲突提示卡：草稿基于旧版本、当前已有更新版本时，解释覆盖关系并切换对比基准。
 * ---------------------------------------------------------------
 * 确认导入页与普通草稿评审共用这一份组件，避免两处样式与文案漂移。
 * 默认保持紧凑：一行说明 + 两个对比基准按钮，不再用大色块占满首屏。
 */
import { Icon } from './Icon.js';
import { SlidingTabList } from './SlidingTabs.js';
import type { DraftCompareTarget } from './DraftReview.js';

/** 版本冲突提示卡属性。 */
export interface DraftConflictNoticeProps {
  baseVersionNo: number;
  currentVersionNo: number;
  compareTarget: DraftCompareTarget;
  onCompareTargetChange: (target: DraftCompareTarget) => void;
}

/** 版本冲突提示卡。 */
export function DraftConflictNotice({
  baseVersionNo,
  currentVersionNo,
  compareTarget,
  onCompareTargetChange,
}: DraftConflictNoticeProps): JSX.Element {
  const currentSelected = compareTarget === 'current';
  const baseSelected = compareTarget === 'base';
  return (
    <section
      className="ta-conflict-card ta-conflict-card--compact"
      role="region"
      aria-label="版本冲突说明"
      data-testid="draft-review-conflict"
    >
      <div className="ta-conflict-card__head">
        <span className="ta-conflict-card__icon" aria-hidden="true">
          !
        </span>
        <div className="ta-conflict-card__copy">
          <div className="ta-conflict-card__title-row">
            <h3 className="ta-conflict-card__title">草稿基于旧版本 v{baseVersionNo}</h3>
            <span className="ta-conflict-card__status">当前正式版本已是 v{currentVersionNo}</span>
          </div>
          <p className="ta-conflict-card__desc">
            采纳后会整份替换当前 v{currentVersionNo}（生成 v{currentVersionNo + 1}），与草稿不同的内容会被覆盖。
          </p>
        </div>
      </div>

      <div className="ta-conflict-compare">
        <SlidingTabList
          activeKey={currentSelected ? 'current' : 'base'}
          className="ta-conflict-options"
          role="tablist"
          aria-label="选择对比基准"
          radius={12}
        >
          <button
            type="button"
            role="tab"
            aria-selected={currentSelected}
            className={
              currentSelected
                ? 'ta-conflict-option ta-conflict-option--on'
                : 'ta-conflict-option'
            }
            data-testid="compare-target-current"
            onClick={() => onCompareTargetChange('current')}
          >
            <span className="ta-conflict-option__mark" aria-hidden="true">
              {currentSelected ? <Icon name="check" size={14} /> : null}
            </span>
            <span className="ta-conflict-option__text">
              <b>当前 v{currentVersionNo}</b>
              <small>看会覆盖什么</small>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={baseSelected}
            className={
              baseSelected ? 'ta-conflict-option ta-conflict-option--on' : 'ta-conflict-option'
            }
            data-testid="compare-target-base"
            onClick={() => onCompareTargetChange('base')}
          >
            <span className="ta-conflict-option__mark" aria-hidden="true">
              {baseSelected ? <Icon name="check" size={14} /> : null}
            </span>
            <span className="ta-conflict-option__text">
              <b>原基准 v{baseVersionNo}</b>
              <small>看草稿原来改了什么</small>
            </span>
          </button>
        </SlidingTabList>
      </div>
    </section>
  );
}

export default DraftConflictNotice;
