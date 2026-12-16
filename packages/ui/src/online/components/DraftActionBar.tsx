/**
 * 草稿评审底部固定操作栏（采纳 / 打回）。
 *
 * 打回分成两个明确动作：
 * - 「只复制回话」：只生成并复制给 AI 的话术，不改变草稿状态；
 * - 「打回并复制回话」：生成话术、调打回接口并复制，明确表示提交打回。
 */
import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { copyText } from '../lib/clipboard.js';
import type { DraftView } from '../types/drafts.js';
import type { TripDiff } from '@tripatlas/shared/edit';

/** 操作栏属性。 */
export interface DraftActionBarProps {
  draft: DraftView;
  diff: TripDiff | null;
  isFirstVersion: boolean;
  busy: boolean;
  expired: boolean;
  onAdopt: () => void;
  onReject: (reply: string) => Promise<void> | void;
  onPreview: () => void;
}

/** 三个快捷原因（点一下即填入「原因」）。 */
const QUICK_REASONS: readonly string[] = ['风格不喜欢', '信息有误', '太赶了'];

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
): string {
  const reasonText = reason.trim() || '（未填写）';
  const expectedText = expected.trim() || '（未填写）';
  return [
    '这版我先不用了。',
    `- 被拒的部分：${rejectedPartsText(diff, isFirstVersion)}`,
    `- 原因：${reasonText}`,
    `- 希望怎么改：${expectedText}`,
    isFirstVersion
      ? '当前还没有行程（首版），麻烦按上面的意见再改一版。'
      : `基准版本 v${draft.base_version_no}，麻烦基于它再改一版。`,
  ].join('\n');
}

/** 底部操作栏。 */
export function DraftActionBar({
  draft,
  diff,
  isFirstVersion,
  busy,
  expired,
  onAdopt,
  onReject,
  onPreview,
}: DraftActionBarProps): JSX.Element {
  const [rejecting, setRejecting] = useState(false);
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

  const summary = isFirstVersion
    ? '首版行程 · 采纳后作为 v1 生效'
    : diff && diff.has_changes
      ? diff.changed_day_nos.length > 0
        ? `改了 ${diff.changed_day_nos.length} 天${draft.issues.length > 0 ? ` · ${draft.issues.length} 项需确认` : ''}`
        : `涉及 ${diff.sections.length} 类内容${draft.issues.length > 0 ? ` · ${draft.issues.length} 项需确认` : ''}`
      : draft.issues.length > 0
        ? `${draft.issues.length} 项需确认`
        : '没有检测到改动';

  const composeReply = (): string => {
    const text = buildRejectReply(draft, diff, isFirstVersion, reason, expected);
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

  return (
    <div className="ta-review-actions" data-testid="draft-action-bar">
      <div className="ta-review-actions__inner">
        <div className="ta-review-actions__summary ta-small" data-testid="draft-action-summary">
          {draft.status === 'rejected'
            ? '已打回：草稿保留，可按回话让 AI 再改一版。'
            : draft.status === 'adopted'
              ? '已采纳。'
              : summary}
        </div>

        <div className="ta-review-actions__buttons">
          <Button size="small" variant="text" onClick={onPreview} data-testid="draft-review-preview">
            看改后预览
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={() => setRejecting((prev) => !prev)}
            disabled={locked && draft.status !== 'rejected'}
            data-testid="draft-review-reject"
            aria-expanded={rejecting}
          >
            {draft.status === 'rejected' ? '查看回话' : '打回'}
          </Button>
          <Button
            size="small"
            variant="contained"
            onClick={onAdopt}
            disabled={locked}
            data-testid="draft-review-adopt"
          >
            {isFirstVersion ? '采纳为首版' : '采纳为新版本'}
          </Button>
        </div>
      </div>

      {rejecting || draft.status === 'rejected' ? (
        <div className="ta-review-reject" data-testid="draft-review-reject-editor">
          {draft.status !== 'rejected' ? (
            <>
              <div className="ta-small" style={{ marginBottom: 6 }}>快捷原因</div>
              <div className="ta-review-reject__quick">
                {QUICK_REASONS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className={reason === item ? 'ta-chip ta-chip--on' : 'ta-chip'}
                    data-testid={`quick-reason-${item}`}
                    onClick={() => setReason(item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
              <div className="ta-review-reject__fields">
                <TextField
                  label="原因"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  size="small"
                  fullWidth
                  placeholder="为什么不用这一版"
                  inputProps={{ 'data-testid': 'reject-reason' }}
                />
                <TextField
                  label="希望怎么改"
                  value={expected}
                  onChange={(event) => setExpected(event.target.value)}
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

          <div className="ta-review-reject__btns">
            {draft.status !== 'rejected' ? (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => void handleCopyOnly()}
                  disabled={busy || submitting}
                  data-testid="reject-copy-only"
                >
                  只复制回话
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
              </>
            ) : null}
            {reply ? (
              <Button
                size="small"
                variant="outlined"
                onClick={() => void handleCopyReply()}
                data-testid="reject-copy"
              >
                {copied ? '已复制' : '复制回话'}
              </Button>
            ) : null}
          </div>

          {reply ? (
            <TextField
              value={reply}
              multiline
              fullWidth
              minRows={5}
              InputProps={{ readOnly: true }}
              inputProps={{ 'data-testid': 'reject-reply' }}
              sx={{ mt: 1.25 }}
            />
          ) : null}
          {draft.status !== 'rejected' ? (
            <p className="ta-muted ta-small ta-review-reject__hint">
              「只复制回话」不会改变草稿状态；「打回并复制回话」会同时把这份草稿标为已打回。
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default DraftActionBar;
