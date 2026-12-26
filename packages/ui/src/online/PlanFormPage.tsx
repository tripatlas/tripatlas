/**
 * 新建计划（**只要一个名称**）。
 * ---------------------------------------------------------------
 * 设计取舍：
 * - 建计划是**最低门槛的动作** —— 用户此刻脑子里只有一个名字（「五一婺源三日」），
 * 不该先被「出发地 / 日期 / 人数 / 偏好」拦住；
 * - 创建成功后**直接进入「资料补充」页**（`/plans/:id/profile`），
 * 那里可以一次填完，也可以跳过，随时从计划卡片的「⋯ → 补充资料」回来；
 * - 只填名称时，日期为空 → 行程按「日期待定」处理（不编造日期）。
 */

import { useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { useOnlineServices, type OnlinePlanForm } from './services.js';
import { navigateBackToTarget } from './lib/navigation.js';

/** 只填名称时的最小表单（其余字段留空，由「资料补充」页补）。 */
function minimalForm(title: string): OnlinePlanForm {
  return {
    title,
    origin: '',
    destinations: [],
    travelers: 1,
    preferences: [],
    accommodation_standard: '',
    member_roles: [],
    notes: '',
  };
}

/** 新建计划页。 */
export function PlanFormPage(): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 同步锁：连续点击或回车在 React 重渲染禁用按钮前仍可能重入，必须用 ref 立即挡住。
  const submittingRef = useRef(false);

  const trimmed = title.trim();

  const handleCreate = async (): Promise<void> => {
    if (submittingRef.current) return;
    if (!trimmed) {
      setError('先给这趟旅行起个名字');
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const plan = await services.plans.createPlan(minimalForm(trimmed));
      navigate(`/plans/${encodeURIComponent(plan.id)}/profile`, {
        replace: true,
        state: { profileReturnTo: '/plans' },
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="ta-page" style={{ maxWidth: 520, paddingTop: 24 }}>
      <h1 className="ta-pagehead__title" style={{ fontSize: 24, marginBottom: 6 }}>
        新建计划
      </h1>
      <p className="ta-pagehead__sub" style={{ marginBottom: 20 }}>
        先起个名字就行。出发地、日期、人数这些，下一步再补。
      </p>

      <div className="ta-card" style={{ padding: 20 }}>
        <TextField
          label="计划名称"
          placeholder="例：五一婺源三日"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            // 输入法组词确认的回车不是提交；229 为部分输入法的兼容键码。
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              void handleCreate();
            }
          }}
          fullWidth
          autoFocus
          inputProps={{ 'data-testid': 'wizard-title', maxLength: 40 }}
        />
        {error ? (
          <div className="ta-notice ta-notice--danger" style={{ marginTop: 12 }}>
            {error}
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
          <Button
            variant="contained"
            size="large"
            disabled={busy || trimmed.length === 0}
            onClick={() => void handleCreate()}
            data-testid="wizard-submit"
            sx={{ minHeight: 44 }}
          >
            {busy ? '创建中…' : '创建并补充资料'}
          </Button>
          <Button
            variant="text"
            onClick={() => navigateBackToTarget(navigate, location, '/plans')}
            data-testid="wizard-cancel"
          >
            取消
          </Button>
        </div>
      </div>

      <p className="ta-muted ta-small" style={{ marginTop: 14, lineHeight: 1.7 }}>
        计划里不会预置任何行程或账单 —— 行程内容由你通过「生成行程」生成，
        或导入行程 JSON；账单由你自己记。
      </p>
    </div>
  );
}

export default PlanFormPage;
