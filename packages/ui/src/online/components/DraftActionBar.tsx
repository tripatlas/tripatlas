/**
 * 草稿评审底部操作栏（采纳 / 打回）。
 *
 * 打回在弹层里完成，分成两个明确动作：
 * - 「仅复制修改意见」：只生成并复制给 AI 的话术，不改变草稿状态；
 * - 「打回并复制回话」：生成话术、调打回接口并复制，明确表示提交打回。
 */
import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { copyText } from '../lib/clipboard.js';
import type { DraftView } from '../types/drafts.js';
import type { TripDiff } from '@tripatlas/core/edit';

/** 操作栏属性。 */
export interface DraftActionBarProps {
  draft: DraftView;
  diff: TripDiff | null;
  isFirstVersion: boolean;
  busy: boolean;
  expired: boolean;
  /** 与当前版本内容一致：不允许再次采纳生成新版本。 */
  noChanges?: boolean;
  onAdopt: () => void;
  onReject: (reply: string) => Promise<void> | void;
  /** 打回失败时显示在弹层里的错误（不藏在背后的页面上）。 */
  rejectError?: string | null;
  /** 打回回话里引用的基准版本文案（冲突时按当前版本对比生成差异）。 */
  replyBaseLabel?: string;
  /** 打开打回弹层时清掉旧错误。 */
  onOpenReject?: () => void;
  /** 兼容旧调用，已不再渲染。 */
  onPreview?: () => void;
}

/** 快捷原因（可多选，点一下加入 / 取消）。 */
const QUICK_REASONS: readonly string[] = ['风格不喜欢', '信息有误', '太赶了', '地点安排不合适', '预算偏高'];

/** 受影响的部分（用于打回话术）。 */
export function rejectedPartsText(diff: TripDiff | null, isFirstVersion: boolean): string {
  if (isFirstVersion) return '整份首版行程';
  const parts: string[] = [];
  for (const dayNo of diff?.changed_day_nos ?? []) parts.push(`第 ${dayNo} 天的安排`);
  for (const section of diff?.sections ?? []) {
    if (section.key === 'meta') continue;
    parts.push(section.label);
  }
  return parts.length > 0 ? parts.join('、') : '整份改动';
}

/**
 * 生成可直接粘贴给 AI 的中文回话。
 *
 * @param draft 草稿
 * @param diff 当前展示的差异
 * @param isFirstVersion 是否首版
 * @param reason 原因（快捷原因或自由填写）
 * @param expected 希望怎么改
 * @returns 回话文本
 */
export function buildRejectReply(
  draft: DraftView,
  diff: TripDiff | null,
  isFirstVersion: boolean,
  reason: string,
  expected: string,
  replyBaseLabel?: string,
): string {
  const reasonText = reason.trim() || '（未填写）';
  const expectedText = expected.trim() || '（未填写）';
  const baseLine = replyBaseLabel?.trim() || `基准版本 v${draft.base_version_no}`;
  return [
    '这版我先不用了。',
    `- 被拒的部分：${rejectedPartsText(diff, isFirstVersion)}`,
    `- 原因：${reasonText}`,
    `- 希望怎么改：${expectedText}`,
    isFirstVersion
      ? '当前还没有行程（首版），麻烦按上面的意见再改一版。'
      : `${baseLine}，麻烦基于它再改一版。`,
  ].join('\n');
}

/** 底部操作栏 + 打回弹层。 */
export function DraftActionBar({
  draft,
  diff,
  isFirstVersion,
  busy,
  expired,
  noChanges = false,
  onAdopt,
  onReject,
  rejectError = null,
  replyBaseLabel,
  onOpenReject,
}: DraftActionBarProps): JSX.Element {
  const [rejecting, setRejecting] = useState(false);
  const [reasons, setReasons] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [expected, setExpected] = useState('');
  const [reply, setReply] = useState(draft.reply ?? '');
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (draft.reply) setReply(draft.reply);
  }, [draft.reply]);

  const editable = draft.status === 'pending' && !expired;
  const locked = busy || submitting || !editable;
  const rejected = draft.status === 'rejected';
  const frozen = draft.status === 'adopted' || draft.status === 'discarded';

  const summary = isFirstVersion
    ? '首版行程 · 采纳后作为 v1 生效'
    : diff && diff.has_changes
      ? diff.changed_day_nos.length > 0
        ? `改了 ${diff.changed_day_nos.length} 天${draft.issues.length > 0 ? ` · ${draft.issues.length} 项需留意` : ''}`
        : `涉及 ${diff.sections.length} 类内容${draft.issues.length > 0 ? ` · ${draft.issues.length} 项需留意` : ''}`
      : draft.issues.length > 0
        ? `${draft.issues.length} 项需留意`
        : '没有检测到改动';

  const adoptLabel = noChanges
    ? '无需采纳'
    : isFirstVersion
      ? '采纳为首版'
      : `采纳为 v${(draft.conflict?.current_version_no ?? draft.base_version_no) + 1}`;

  const toggleReason = (item: string): void => {
    setReasons((prev) => (prev.includes(item) ? prev.filter((entry) => entry !== item) : [...prev, item]));
    setCopied(false);
  };

  const composeReply = (): string => {
    const combined = [...reasons, reason.trim()].filter((item) => item !== '').join('；');
    const text = buildRejectReply(draft, diff, isFirstVersion, combined, expected, replyBaseLabel);
    setReply(text);
    setCopied(false);
    return text;
  };

  const handleCopyOnly = async (): Promise<void> => {
    const text = composeReply();
    const ok = await copyText(text);
    setCopied(ok);
  };

  const handleSubmitReject = async (): Promise<void> => {
    const text = composeReply();
    setSubmitting(true);
    try {
      await copyText(text);
      await onReject(text);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyReply = async (): Promise<void> => {
    const ok = await copyText(reply);
    setCopied(ok);
  };

  const openReject = (): void => {
    if (rejected) {
      onOpenReject?.();
      setRejecting(true);
      return;
    }
    if (locked) return;
    onOpenReject?.();
    setRejecting((prev) => !prev);
  };

  return (
    <>
      <div className="ta-review-actions" data-testid="draft-action-bar">
        <div className="ta-review-actions__inner">
          <div className="ta-review-actions__summary ta-small" data-testid="draft-action-summary">
            {rejected
              ? '已打回：草稿保留，可按回话让 AI 再改一版。'
              : draft.status === 'adopted'
                ? '已采纳。'
                : draft.status === 'discarded'
                  ? '已放弃。'
                  : noChanges
                    ? '与当前版本内容一致，不会生成新版本。'
                    : summary}
          </div>

          <div className="ta-review-actions__buttons">
            {!frozen ? (
              <Button
                size="small"
                variant="outlined"
                onClick={openReject}
                disabled={rejected ? false : locked}
                data-testid="draft-review-reject"
                aria-expanded={rejecting}
              >
                {rejected ? '查看回话' : '打回'}
              </Button>
            ) : null}
            <Button
              size="small"
              variant="contained"
              onClick={onAdopt}
              disabled={locked || noChanges}
              data-testid="draft-review-adopt"
            >
              {adoptLabel}
            </Button>
          </div>
        </div>
      </div>

      {rejecting ? (
        <div
          className="ta-modal-backdrop"
          data-testid="draft-reject-modal"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRejecting(false);
          }}
        >
          <div className="ta-modal ta-reject-sheet" role="dialog" aria-modal="true" aria-label="打回这份草稿">
            <div className="ta-modal__head">
              <b>{rejected ? '给 AI 的回话' : '打回这份草稿'}</b>
              <button
                type="button"
                className="ta-chip"
                onClick={() => setRejecting(false)}
                data-testid="reject-close"
              >
                关闭
              </button>
            </div>

            <div className="ta-modal__body">
              {rejectError ? (
                <div
                  className="ta-notice ta-notice--danger"
                  style={{ marginBottom: 10 }}
                  data-testid="reject-error"
                >
                  {rejectError}
                </div>
              ) : null}
              {!rejected ? (
                <>
                  <div className="ta-small" style={{ marginBottom: 6 }}>快捷原因（可多选）</div>
                  <div className="ta-review-reject__quick">
                    {QUICK_REASONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        className={reasons.includes(item) ? 'ta-chip ta-chip--on' : 'ta-chip'}
                        data-testid={`quick-reason-${item}`}
                        aria-pressed={reasons.includes(item)}
                        onClick={() => toggleReason(item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                  <div className="ta-review-reject__fields">
                    <TextField
                      label="补充原因"
                      value={reason}
                      onChange={(event) => {
                        setReason(event.target.value);
                        setCopied(false);
                      }}
                      size="small"
                      fullWidth
                      placeholder="为什么不用这一版"
                      inputProps={{ 'data-testid': 'reject-reason' }}
                    />
                    <TextField
                      label="希望怎么改"
                      value={expected}
                      onChange={(event) => {
                        setExpected(event.target.value);
                        setCopied(false);
                      }}
                      size="small"
                      fullWidth
                      multiline
                      minRows={2}
                      placeholder="例如：每天最多 3 个地点，晚上不要排活动"
                      inputProps={{ 'data-testid': 'reject-expected' }}
                    />
                  </div>
                </>
              ) : null}

              {!rejected ? (
                <div className="ta-review-reject__btns">
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void handleCopyOnly()}
                    disabled={busy || submitting}
                    data-testid="reject-copy-only"
                  >
                    仅复制修改意见
                  </Button>
                  <Button
                    size="small"
                    variant="contained"
                    color="error"
                    onClick={() => void handleSubmitReject()}
                    disabled={busy || submitting}
                    data-testid="reject-submit"
                  >
                    {submitting ? '提交中…' : '打回并复制回话'}
                  </Button>
                </div>
              ) : null}

              {reply ? (
                <>
                  <TextField
                    value={reply}
                    multiline
                    fullWidth
                    minRows={5}
                    InputProps={{ readOnly: true }}
                    inputProps={{ 'data-testid': 'reject-reply' }}
                    sx={{ mt: 1.25 }}
                  />
                  <div className="ta-review-reject__btns">
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => void handleCopyReply()}
                      data-testid="reject-copy"
                    >
                      {copied ? '已复制' : '复制回话'}
                    </Button>
                  </div>
                </>
              ) : null}

              {!rejected ? (
                <p className="ta-muted ta-small ta-review-reject__hint">
                  「仅复制修改意见」不会改变草稿状态；「打回并复制回话」会同时把这份草稿标为已打回。
                </p>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

export default DraftActionBar;
