import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  AiConfigView,
  AiJobRecord,
  AiJobResult,
  DraftRecord,
  ExpenseCategory,
  ExpenseRecord,
  ExpenseSettlementView,
  ExpenseSummaryView,
  ImportResult,
  ItineraryBundle,
  ItineraryVersionDetail,
  MemberView,
  PlanSummary,
  PlatformAdapter,
  TemplateRecord,
  WorkspaceApp,
} from '@tripatlas/core';
import { EXPENSE_CATEGORIES } from '@tripatlas/shared/constants';

import { ExpenseAttachments } from './ExpenseAttachments.js';
import { PlanFormFields } from './PlanForm.js';
import { TripMap } from './TripMap.js';
import {
  copyText,
  errorMessage,
  formatShortTime,
  saveTextFile,
  shareText,
  yuan,
} from './uiHelpers.js';

type DetailTab = 'itinerary' | 'expenses' | 'members' | 'drafts' | 'import' | 'ai' | 'export';

const CATEGORIES: readonly ExpenseCategory[] = EXPENSE_CATEGORIES;
const PAYMENT_METHODS = ['未指定', '现金', '微信', '支付宝', '银行卡', '信用卡', '平台代付'] as const;

function sourceLabel(source: string): string {
  switch (source) {
    case 'manual': return '手动';
    case 'import': return '导入';
    case 'legacy': return '旧版';
    case 'ai': return 'AI';
    case 'restore': return '恢复';
    default: return source;
  }
}

function TripPreview({ detail }: { detail: ItineraryVersionDetail }) {
  const placeNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const place of detail.data.places ?? []) map.set(place.key, place.name);
    return map;
  }, [detail]);
  return (
    <div className="ta-trip-preview">
      <p className="ta-muted">
        {detail.data.subtitle || `${detail.data.meta?.origin || '—'} → ${(detail.data.meta?.destinations ?? []).join(' / ') || '—'}`}
      </p>
      {(detail.data.days ?? []).map((day) => (
        <div key={day.day_no} className="ta-day-card">
          <strong>第 {day.day_no} 天{day.date ? ` · ${day.date}` : ''} · {day.title}</strong>
          <div className="ta-day-slots">
            <span>上午：{day.slots?.morning || '—'}</span>
            <span>下午：{day.slots?.afternoon || '—'}</span>
            <span>晚上：{day.slots?.evening || '—'}</span>
          </div>
          {(day.place_keys ?? []).length > 0 && (
            <div className="ta-muted">
              地点：{(day.place_keys ?? []).map((key) => placeNames.get(key) ?? key).join('、')}
            </div>
          )}
          {day.note && <div className="ta-muted">备注：{day.note}</div>}
        </div>
      ))}
      {(detail.data.budget_items ?? []).length > 0 && (
        <div className="ta-muted">
          预算项：{detail.data.budget_items.length} 条，参考上限合计{' '}
          {detail.data.budget_items.reduce((sum, item) => sum + item.high, 0).toFixed(2)} 元
        </div>
      )}
      {detail.phases.length > 0 && (
        <div className="ta-chips">
          {detail.phases.map((phase) => (
            <span key={phase.id} className="ta-chip">{phase.name}（第 {phase.start_day_no}–{phase.end_day_no} 天）</span>
          ))}
        </div>
      )}
    </div>
  );
}

function ItineraryTab({
  app,
  planId,
  onChanged,
}: {
  app: WorkspaceApp;
  planId: string;
  onChanged: () => void;
}) {
  const [bundle, setBundle] = useState<ItineraryBundle | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<ItineraryVersionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [templateName, setTemplateName] = useState('');

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void (async () => {
      try {
        const next = await app.itinerary.getBundle(planId);
        if (cancelled) return;
        setBundle(next);
        const preferredId = next.active?.id || next.versions[0]?.id || '';
        setSelectedId(preferredId);
        setDetail(preferredId ? await app.itinerary.getVersion(planId, preferredId) : null);
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      }
    })();
    return () => { cancelled = true; };
  }, [app, planId]);

  async function selectVersion(versionId: string) {
    setSelectedId(versionId);
    setError(null);
    try {
      setDetail(await app.itinerary.getVersion(planId, versionId));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function restoreVersion(versionId: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const restored = await app.itinerary.restoreVersion(planId, versionId);
      setNotice(`已基于 v${restored.versionNo - 1} 创建新的生效版本 v${restored.versionNo}`);
      await app.itinerary.getBundle(planId).then((next) => {
        setBundle(next);
        setSelectedId(restored.id);
        setDetail(restored);
      });
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteVersion(versionId: string) {
    if (!window.confirm('确定删除这个非生效版本？删除后不可恢复。')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.itinerary.deleteVersion(planId, versionId);
      setSelectedId('');
      setNotice('版本已删除');
      const next = await app.itinerary.getBundle(planId);
      setBundle(next);
      const preferredId = next.active?.id || next.versions[0]?.id || '';
      setSelectedId(preferredId);
      setDetail(preferredId ? await app.itinerary.getVersion(planId, preferredId) : null);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveAsTemplate() {
    if (!templateName.trim()) {
      setError('请填写模板名称');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const template: TemplateRecord = await app.templates.createFromPlan(planId, templateName.trim());
      setTemplateName('');
      setNotice(`已保存为模板「${template.name}」，可在「模板」页查看`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}
      {!bundle ? (
        <p className="ta-muted">加载中…</p>
      ) : bundle.versions.length === 0 ? (
        <div className="ta-empty">
          <p>还没有行程版本。</p>
          <p className="ta-muted">可以在「导入」页粘贴 HTML / JSON / 文本，或在「AI 生成」页生成行程草稿并采纳。</p>
        </div>
      ) : (
        <>
          <div className="ta-row">
            <label className="ta-inline-field">
              查看版本
              <select value={selectedId} onChange={(event) => void selectVersion(event.target.value)}>
                {bundle.versions.map((version) => (
                  <option key={version.id} value={version.id}>
                    v{version.versionNo} · {sourceLabel(version.source)} · {formatShortTime(version.createdAt)} · {version.title}
                    {version.isActive ? '（当前生效）' : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {detail && (
            <div className="ta-card">
              <div className="ta-card-head">
                <div>
                  <strong>{detail.title}</strong>
                  <span className="ta-muted">
                    {' '}v{detail.versionNo} · 来源 {sourceLabel(detail.source)}
                    {detail.importLevel ? ` · ${detail.importLevel}` : ''}
                  </span>
                </div>
                {detail.isActive ? <span className="ta-badge">当前生效</span> : <span className="ta-badge ta-badge-muted">历史版本</span>}
              </div>
              {detail.note && <p className="ta-muted">备注：{detail.note}</p>}
              <p className="ta-muted ta-small">
                保存于 {formatShortTime(detail.createdAt)} · 指纹 {detail.fingerprint.slice(0, 12)} · {detail.dayCount} 天
              </p>
              <TripPreview detail={detail} />
              <TripMap data={detail.data} />
              {!detail.isActive && (
                <div className="ta-actions">
                  <button type="button" className="ta-primary" disabled={busy} onClick={() => void restoreVersion(detail.id)}>
                    恢复为当前生效版本（新建版本）
                  </button>
                  <button type="button" disabled={busy} onClick={() => void deleteVersion(detail.id)}>
                    删除此版本
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="ta-card">
            <h3>存为模板</h3>
            <p className="ta-muted">把当前生效行程保存为本地模板，用于新计划复用。</p>
            <div className="ta-row">
              <input
                value={templateName}
                onChange={(event) => setTemplateName(event.target.value)}
                placeholder="模板名称"
                aria-label="模板名称"
              />
              <button type="button" disabled={busy} onClick={() => void saveAsTemplate()}>
                保存当前生效行程为模板
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

interface ExpenseFormState {
  occurred_on: string;
  category: ExpenseCategory;
  payment_method: (typeof PAYMENT_METHODS)[number];
  payer_id: string;
  amount_yuan: string;
  participants: string[];
  note: string;
}

function todayLocal(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function ExpensesTab({
  app,
  planId,
  platform,
  onChanged,
}: {
  app: WorkspaceApp;
  planId: string;
  platform?: PlatformAdapter;
  onChanged: () => void;
}) {
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([]);
  const [members, setMembers] = useState<MemberView[]>([]);
  const [settlement, setSettlement] = useState<ExpenseSettlementView | null>(null);
  const [summary, setSummary] = useState<ExpenseSummaryView | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ExpenseFormState>({
    occurred_on: todayLocal(),
    category: '餐饮',
    payment_method: '微信',
    payer_id: '',
    amount_yuan: '',
    participants: [],
    note: '',
  });

  const activeMembers = useMemo(() => members.filter((member) => member.status === 'active'), [members]);
  const memberName = useCallback((id: string) => {
    return members.find((member) => member.id === id)?.displayName ?? id;
  }, [members]);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [memberList, expenseList, settlementView, summaryView] = await Promise.all([
        app.members.list(planId),
        app.expenses.list(planId, { includeDeleted: true }),
        app.expenses.settlement(planId),
        app.expenses.summary(planId),
      ]);
      setMembers(memberList);
      setExpenses(expenseList);
      setSettlement(settlementView);
      setSummary(summaryView);
      const active = memberList.filter((member) => member.status === 'active');
      setForm((prev) => {
        const payer = active.some((member) => member.id === prev.payer_id) ? prev.payer_id : (active[0]?.id ?? '');
        const participants = prev.participants.filter((id) => active.some((member) => member.id === id));
        return {
          ...prev,
          payer_id: payer,
          participants: participants.length > 0 ? participants : active.map((member) => member.id),
        };
      });
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app, planId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  function resetForm() {
    setEditingId(null);
    setForm({
      occurred_on: todayLocal(),
      category: '餐饮',
      payment_method: '微信',
      payer_id: activeMembers[0]?.id ?? '',
      amount_yuan: '',
      participants: activeMembers.map((member) => member.id),
      note: '',
    });
  }

  function startEdit(expense: ExpenseRecord) {
    const activeIds = new Set(activeMembers.map((member) => member.id));
    setEditingId(expense.id);
    setNotice(null);
    setForm({
      occurred_on: expense.occurred_on,
      category: expense.category,
      payment_method: PAYMENT_METHODS.includes(expense.payment_method as (typeof PAYMENT_METHODS)[number])
        ? (expense.payment_method as (typeof PAYMENT_METHODS)[number])
        : '未指定',
      payer_id: expense.payer_id,
      amount_yuan: (expense.amount / 100).toFixed(2),
      participants: expense.participants.filter((id) => activeIds.has(id)),
      note: expense.note ?? '',
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const amountYuan = Number(form.amount_yuan);
    if (!Number.isFinite(amountYuan) || amountYuan < 0) {
      setError('请输入有效的金额');
      return;
    }
    const amount = Math.round(amountYuan * 100);
    if (!form.payer_id) {
      setError('请选择付款人（需要先有有效成员）');
      return;
    }
    if (form.participants.length === 0) {
      setError('请至少选择一位分摊成员');
      return;
    }
    setBusy(true);
    try {
      if (editingId) {
        await app.expenses.update(planId, editingId, {
          occurred_on: form.occurred_on,
          category: form.category,
          payment_method: form.payment_method,
          payer_id: form.payer_id,
          amount,
          split_mode: 'equal',
          participants: form.participants,
          note: form.note.trim() ? form.note.trim() : null,
        });
        setNotice('账单已更新');
      } else {
        await app.expenses.create(planId, {
          occurred_on: form.occurred_on,
          category: form.category,
          payment_method: form.payment_method,
          payer_id: form.payer_id,
          amount,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: form.participants,
          ...(form.note.trim() ? { note: form.note.trim() } : {}),
        });
        setNotice('账单已记入');
      }
      resetForm();
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeExpense(expense: ExpenseRecord) {
    if (!window.confirm('确定删除这笔账单？删除后可在“显示已删除”中恢复。')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.expenses.delete(planId, expense.id);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function restoreExpense(expense: ExpenseRecord) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.expenses.restore(planId, expense.id);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const visibleExpenses = showDeleted ? expenses : expenses.filter((expense) => !expense.deletedAt);

  function toggleParticipant(memberId: string) {
    setForm((prev) => ({
      ...prev,
      participants: prev.participants.includes(memberId)
        ? prev.participants.filter((id) => id !== memberId)
        : [...prev.participants, memberId],
    }));
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}

      {settlement && summary && (
        <div className="ta-card">
          <div className="ta-card-head">
            <h3>结算汇总</h3>
            <span className="ta-total">{yuan(settlement.total_cents)} · {settlement.expense_count} 笔</span>
          </div>
          <div className="ta-grid-2">
            <div>
              <h4>分类支出</h4>
              {summary.by_category.length === 0 ? (
                <p className="ta-muted">暂无账单</p>
              ) : (
                <ul className="ta-list">
                  {summary.by_category.map((group) => (
                    <li key={group.key}><span>{group.label}（{group.count} 笔）</span><span>{yuan(group.amount_cents)}</span></li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h4>每人净额（已付 − 应分摊）</h4>
              {settlement.members.length === 0 ? (
                <p className="ta-muted">暂无成员</p>
              ) : (
                <ul className="ta-list">
                  {settlement.members.map((member) => {
                    const net = settlement.settlement.net[member.id] ?? 0;
                    return (
                      <li key={member.id}>
                        <span>{member.displayName}{member.status !== 'active' ? '（已退出）' : ''}</span>
                        <span>{net > 0 ? `应收 ${yuan(net)}` : net < 0 ? `应付 ${yuan(-net)}` : '已结清'}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
          <h4>建议转账</h4>
          {settlement.settlement.transfers.length === 0 ? (
            <p className="ta-muted">无需转账</p>
          ) : (
            <ul className="ta-list">
              {settlement.settlement.transfers.map((transfer, index) => (
                <li key={`${transfer.from}-${transfer.to}-${index}`}>
                  <span>{memberName(transfer.from)} → {memberName(transfer.to)}</span>
                  <span>{yuan(transfer.amount)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="ta-card">
        <div className="ta-card-head">
          <h3>{editingId ? '编辑账单' : '记一笔'}</h3>
          {editingId && <button type="button" onClick={resetForm}>取消编辑</button>}
        </div>
        {activeMembers.length === 0 ? (
          <p className="ta-muted">请先在「成员」页添加有效成员。</p>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="ta-form">
            <div className="ta-grid-2">
              <label>
                消费日期
                <input type="date" value={form.occurred_on} onChange={(event) => setForm({ ...form, occurred_on: event.target.value })} required />
              </label>
              <label>
                金额（元）
                <input
                  inputMode="decimal"
                  value={form.amount_yuan}
                  onChange={(event) => setForm({ ...form, amount_yuan: event.target.value })}
                  placeholder="128.50"
                  required
                />
              </label>
              <label>
                分类
                <select value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value as ExpenseCategory })}>
                  {CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
                </select>
              </label>
              <label>
                支付方式
                <select value={form.payment_method} onChange={(event) => setForm({ ...form, payment_method: event.target.value as ExpenseFormState['payment_method'] })}>
                  {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{method}</option>)}
                </select>
              </label>
              <label>
                付款人
                <select value={form.payer_id} onChange={(event) => setForm({ ...form, payer_id: event.target.value })}>
                  {activeMembers.map((member) => <option key={member.id} value={member.id}>{member.displayName}</option>)}
                </select>
              </label>
              <label>
                备注
                <input value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} placeholder="可选" />
              </label>
            </div>
            <fieldset className="ta-fieldset">
              <legend>均摊成员（默认全员）</legend>
              <div className="ta-checkboxes">
                {activeMembers.map((member) => (
                  <label key={member.id} className="ta-check">
                    <input
                      type="checkbox"
                      checked={form.participants.includes(member.id)}
                      onChange={() => toggleParticipant(member.id)}
                    />
                    {member.displayName}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="ta-actions">
              <button type="submit" className="ta-primary" disabled={busy}>
                {busy ? '保存中…' : editingId ? '保存修改' : '记入账单'}
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="ta-card">
        <div className="ta-card-head">
          <h3>账单明细（{visibleExpenses.length}）</h3>
          <label className="ta-check">
            <input type="checkbox" checked={showDeleted} onChange={(event) => setShowDeleted(event.target.checked)} />
            显示已删除
          </label>
        </div>
        {visibleExpenses.length === 0 ? (
          <p className="ta-muted">暂无账单</p>
        ) : (
          <ul className="ta-record-list">
            {visibleExpenses.map((expense) => (
              <li key={expense.id} className={expense.deletedAt ? 'ta-deleted' : undefined}>
                <div className="ta-record-main">
                  <strong>{expense.category} · {yuan(expense.amount)}{expense.currency && expense.currency !== 'CNY' ? ` ${expense.currency}` : ''}</strong>
                  <span className="ta-muted">
                    {expense.occurred_on} · {expense.payment_method} · 付款人 {memberName(expense.payer_id)}
                    {expense.deletedAt ? ' · 已删除' : ''}
                  </span>
                  {expense.note && <span className="ta-muted">备注：{expense.note}</span>}
                  <span className="ta-small ta-muted">
                    分摊：{Object.entries(expense.shares).filter(([, value]) => value > 0).map(([id, value]) => `${memberName(id)} ${yuan(value)}`).join('，') || '—'}
                  </span>
                  <ExpenseAttachments
                    app={app}
                    planId={planId}
                    expenseId={expense.id}
                    {...(platform ? { platform } : {})}
                    readOnly={Boolean(expense.deletedAt)}
                  />
                </div>
                <div className="ta-record-actions">
                  {expense.deletedAt ? (
                    <button type="button" disabled={busy} onClick={() => void restoreExpense(expense)}>恢复</button>
                  ) : (
                    <>
                      <button type="button" disabled={busy} onClick={() => startEdit(expense)}>编辑</button>
                      <button type="button" disabled={busy} onClick={() => void removeExpense(expense)}>删除</button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function MembersTab({
  app,
  planId,
  onChanged,
}: {
  app: WorkspaceApp;
  planId: string;
  onChanged: () => void;
}) {
  const [members, setMembers] = useState<MemberView[]>([]);
  const [name, setName] = useState('');
  const [role, setRole] = useState<'participant' | 'admin'>('participant');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setError(null);
    try {
      setMembers(await app.members.list(planId));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app, planId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function addMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const member = await app.members.add(planId, { displayName: name, role });
      setName('');
      setNotice(`已添加成员「${member.displayName}」`);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeMember(member: MemberView) {
    if (!window.confirm(`确定将「${member.displayName}」移出计划？其历史账单仍会保留。`)) return;
    setBusy(true);
    setError(null);
    try {
      await app.members.remove(planId, member.id);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(member: MemberView, nextRole: 'participant' | 'admin') {
    setBusy(true);
    setError(null);
    try {
      await app.members.update(planId, member.id, { role: nextRole });
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function transfer(member: MemberView) {
    if (!window.confirm(`确定把所有权转让给「${member.displayName}」？转让后你将成为管理员。`)) return;
    setBusy(true);
    setError(null);
    try {
      await app.members.transferOwnership(planId, member.id);
      setNotice(`已将所有权转让给「${member.displayName}」`);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}
      <div className="ta-card">
        <h3>添加同行成员</h3>
        <p className="ta-muted">本地模式不需要账号或邀请，成员用于记账与分摊；邀请、多人协作与公开分享链接仅在在线服务端模式提供。</p>
        <form onSubmit={(event) => void addMember(event)} className="ta-row">
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="成员称呼" aria-label="成员称呼" required />
          <select value={role} onChange={(event) => setRole(event.target.value as 'participant' | 'admin')} aria-label="成员角色">
            <option value="participant">参与者</option>
            <option value="admin">管理员</option>
          </select>
          <button type="submit" className="ta-primary" disabled={busy}>添加成员</button>
        </form>
      </div>
      <div className="ta-card">
        <h3>成员列表（{members.length}）</h3>
        <ul className="ta-record-list">
          {members.map((member) => (
            <li key={member.id}>
              <div className="ta-record-main">
                <strong>{member.displayName} <span className="ta-badge">{member.role === 'owner' ? '所有者' : member.role === 'admin' ? '管理员' : '参与者'}</span></strong>
                <span className="ta-muted">
                  加入于 {formatShortTime(member.joinedAt)}{member.status !== 'active' ? ' · 已退出' : ''}
                </span>
              </div>
              <div className="ta-record-actions">
                {member.role === 'owner' ? (
                  <span className="ta-muted ta-small">所有者</span>
                ) : (
                  <>
                    {member.role === 'participant' && member.status === 'active' && (
                      <button type="button" disabled={busy} onClick={() => void changeRole(member, 'admin')}>设为管理员</button>
                    )}
                    {member.role === 'admin' && member.status === 'active' && (
                      <button type="button" disabled={busy} onClick={() => void changeRole(member, 'participant')}>设为参与者</button>
                    )}
                    {member.status === 'active' && (
                      <>
                        <button type="button" disabled={busy} onClick={() => void transfer(member)}>转让所有权</button>
                        <button type="button" disabled={busy} onClick={() => void removeMember(member)}>移出</button>
                      </>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function DraftsTab({
  app,
  planId,
  onChanged,
  onGoAi,
}: {
  app: WorkspaceApp;
  planId: string;
  onChanged: () => void;
  onGoAi: () => void;
}) {
  const [drafts, setDrafts] = useState<DraftRecord[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setError(null);
    try {
      setDrafts(await app.drafts.list(planId, 'all'));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app, planId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function adopt(draft: DraftRecord) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const version = await app.drafts.adopt(draft.id);
      setNotice(`已采纳为行程版本 v${version.versionNo}`);
      await reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function reject(draft: DraftRecord) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.drafts.reject(draft.id);
      setNotice('已拒绝该草稿');
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const statusLabel: Record<DraftRecord['status'], string> = { pending: '待处理', adopted: '已采纳', rejected: '已拒绝' };

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}
      {drafts.length === 0 ? (
        <div className="ta-empty">
          <p>暂无 AI 草稿。</p>
          <p className="ta-muted">草稿不会直接改动正式行程，需要你确认后才写入版本。</p>
          <button type="button" onClick={onGoAi}>去生成行程草稿</button>
        </div>
      ) : (
        <ul className="ta-record-list">
          {drafts.map((draft) => {
            const issueCount = Array.isArray(draft.issues) ? draft.issues.length : 0;
            const expanded = expandedId === draft.id;
            return (
              <li key={draft.id} className="ta-draft-item">
                <div className="ta-record-main">
                  <strong>
                    {draft.payload.title || '未命名草稿'}{' '}
                    <span className="ta-badge">{statusLabel[draft.status]}</span>
                  </strong>
                  <span className="ta-muted">
                    创建于 {formatShortTime(draft.createdAt)} · {draft.payload.days?.length ?? 0} 天 · 基线 v{draft.baseVersionNo}
                    {issueCount > 0 ? ` · 校验提示 ${issueCount} 条` : ''}
                  </span>
                  <span className="ta-muted ta-small">来源：{draft.sourceChannel}</span>
                </div>
                <div className="ta-record-actions">
                  <button type="button" onClick={() => setExpandedId(expanded ? null : draft.id)}>
                    {expanded ? '收起' : '查看内容'}
                  </button>
                  {draft.status === 'pending' && (
                    <>
                      <button type="button" className="ta-primary" disabled={busy} onClick={() => void adopt(draft)}>采纳为版本</button>
                      <button type="button" disabled={busy} onClick={() => void reject(draft)}>拒绝</button>
                    </>
                  )}
                </div>
                {expanded && (
                  <div className="ta-draft-preview">
                    <TripPreview
                      detail={{
                        id: draft.id,
                        planId: draft.planId,
                        versionNo: draft.baseVersionNo,
                        source: 'ai',
                        fingerprint: '',
                        contractVersion: draft.payload.contract_version,
                        rendererVersion: draft.payload.renderer_version,
                        isActive: false,
                        createdAt: draft.createdAt,
                        title: draft.payload.title,
                        dayCount: draft.payload.days?.length ?? 0,
                        data: draft.payload,
                        phases: [],
                      }}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ImportTab({
  app,
  planId,
  onChanged,
}: {
  app: WorkspaceApp;
  planId: string;
  onChanged: () => void;
}) {
  const [raw, setRaw] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function doPreview() {
    setError(null);
    setNotice(null);
    try {
      setPreview(app.data.parseImport(raw));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function doImport() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await app.data.importIntoPlan(planId, raw, { ...(note.trim() ? { note: note.trim() } : {}) });
      setNotice(
        `导入成功：已保存为行程版本 v${result.version.versionNo}（${result.level} 级）` +
          (result.mergeWarnings.length > 0 ? `，与计划信息合并提示 ${result.mergeWarnings.length} 条` : ''),
      );
      setPreview(null);
      setRaw('');
      setNote('');
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}
      <div className="ta-card">
        <h3>导入行程（本地解析，不联网）</h3>
        <p className="ta-muted">
          粘贴导出的行程 HTML、TripData JSON、契约包或普通文本。导入后保存为新的行程版本并自动设为当前生效，支持“L0/L1/L2”自动修复与问题提示。
        </p>
        <textarea
          rows={8}
          value={raw}
          onChange={(event) => { setRaw(event.target.value); setPreview(null); }}
          placeholder="在此粘贴 HTML / JSON / 文本…"
          aria-label="导入内容"
        />
        <div className="ta-row">
          <button type="button" onClick={() => void doPreview()} disabled={!raw.trim()}>解析预览</button>
          <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="版本备注（可选）" aria-label="导入备注" />
        </div>
        {preview && (
          <div className="ta-card ta-preview-card">
            <p><strong>{preview.message}</strong></p>
            {preview.summary && <p className="ta-muted">{preview.summary}</p>}
            {preview.issues.length > 0 && (
              <ul className="ta-list">
                {preview.issues.slice(0, 20).map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <span>[{issue.severity}] {issue.code}</span>
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            )}
            {preview.ok && preview.trip && (
              <div>
                <p className="ta-muted">
                  预览：{preview.trip.title} · {preview.trip.days.length} 天 · {preview.trip.places.length} 个地点
                </p>
                <button type="button" className="ta-primary" disabled={busy} onClick={() => void doImport()}>
                  {busy ? '保存中…' : '保存为新的行程版本'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AiTab({
  app,
  planId,
  onChanged,
  onGoDrafts,
}: {
  app: WorkspaceApp;
  planId: string;
  onChanged: () => void;
  onGoDrafts: () => void;
}) {
  const [config, setConfig] = useState<AiConfigView | null>(null);
  const [jobs, setJobs] = useState<AiJobRecord[]>([]);
  const [versions, setVersions] = useState<ItineraryBundle['versions']>([]);
  const [mode, setMode] = useState<'create' | 'edit'>('create');
  const [days, setDays] = useState('');
  const [baseVersionNo, setBaseVersionNo] = useState('');
  const [extra, setExtra] = useState('');
  const [result, setResult] = useState<AiJobResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [configView, jobList, bundle] = await Promise.all([
        app.ai.getConfig(),
        app.ai.listJobs(planId),
        app.itinerary.getBundle(planId),
      ]);
      setConfig(configView);
      setJobs(jobList);
      setVersions(bundle.versions);
      setBaseVersionNo((prev) => {
        if (prev && bundle.versions.some((version) => String(version.versionNo) === prev)) return prev;
        return bundle.active ? String(bundle.active.versionNo) : (bundle.versions[0] ? String(bundle.versions[0].versionNo) : '');
      });
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app, planId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const jobResult = await app.ai.generate(planId, {
        mode,
        ...(mode === 'create' && days.trim() !== '' ? { days: Number(days) } : {}),
        ...(mode === 'edit' && baseVersionNo ? { baseVersionNo: Number(baseVersionNo) } : {}),
        extraRequirements: extra,
        clientMutationId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      });
      setResult(jobResult);
      if (jobResult.job.status === 'succeeded') {
        setExtra('');
        onChanged();
      }
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      <div className="ta-card">
        <h3>AI 生成行程（本机直连模型）</h3>
        {!config?.configured ? (
          <p className="ta-muted">
            尚未配置 AI 服务。请到顶部「设置」中填写服务地址、模型与 API Key（密钥只存系统安全存储，不写入本地数据库或日志）。
          </p>
        ) : (
          <p className="ta-muted">
            当前配置：{config.protocol} · {config.model} · {config.baseUrl} · 密钥 {config.keyHint ?? '已配置'}。
            生成内容先保存为草稿，确认后才会成为正式版本。
          </p>
        )}
        <form onSubmit={(event) => void generate(event)} className="ta-form">
          <div className="ta-row">
            <label className="ta-check">
              <input type="radio" checked={mode === 'create'} onChange={() => setMode('create')} /> 新建行程
            </label>
            <label className="ta-check">
              <input type="radio" checked={mode === 'edit'} onChange={() => setMode('edit')} /> 修改已有行程
            </label>
          </div>
          {mode === 'create' ? (
            <label>
              生成天数（计划已填日期时可留空，1–30 天）
              <input type="number" min={1} max={30} value={days} onChange={(event) => setDays(event.target.value)} placeholder="留空按计划日期推导" />
            </label>
          ) : versions.length === 0 ? (
            <p className="ta-muted">还没有可修改的行程版本，请先使用「新建行程」或导入。</p>
          ) : (
            <label>
              基准版本
              <select value={baseVersionNo} onChange={(event) => setBaseVersionNo(event.target.value)}>
                {versions.map((version) => (
                  <option key={version.id} value={String(version.versionNo)}>
                    v{version.versionNo}{version.isActive ? '（当前生效）' : ''} · {version.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            补充要求
            <textarea rows={3} value={extra} onChange={(event) => setExtra(event.target.value)} placeholder="例如：少走路、多安排当地小吃、预算控制在 5000 元内" />
          </label>
          <div className="ta-actions">
            <button type="submit" className="ta-primary" disabled={busy || !config?.configured || (mode === 'edit' && versions.length === 0)}>
              {busy ? '模型生成中，请稍候…' : '开始生成草稿'}
            </button>
          </div>
        </form>
      </div>

      {result && (
        <div className="ta-card">
          <h3>生成结果</h3>
          {result.job.status === 'succeeded' && result.draft ? (
            <>
              <p className="ta-notice">草稿已生成（{result.draft.payload.days.length} 天），请确认是否采纳。</p>
              <div className="ta-actions">
                <button type="button" className="ta-primary" onClick={onGoDrafts}>前往「草稿」查看并采纳</button>
              </div>
            </>
          ) : (
            <p role="alert" className="ta-error">
              生成失败：{result.job.errorMessage ?? '未知错误'}（{result.job.errorCode ?? 'ERROR'}）
            </p>
          )}
        </div>
      )}

      <div className="ta-card">
        <h3>生成记录（{jobs.length}）</h3>
        {jobs.length === 0 ? (
          <p className="ta-muted">暂无生成记录</p>
        ) : (
          <ul className="ta-list">
            {jobs.map((job) => (
              <li key={job.id}>
                <span>
                  {formatShortTime(job.createdAt)} · {job.mode === 'edit' ? '修改' : '新建'} · {job.model} · {job.status}
                </span>
                <span className="ta-muted">{job.errorMessage ?? (job.draftId ? '已生成草稿' : '—')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ExportTab({
  app,
  planId,
  platform,
}: {
  app: WorkspaceApp;
  planId: string;
  platform?: PlatformAdapter;
}) {
  const [bundle, setBundle] = useState<ItineraryBundle | null>(null);
  const [versionId, setVersionId] = useState('');
  const [html, setHtml] = useState<{ filename: string; content: string; bytes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const next = await app.itinerary.getBundle(planId);
        setBundle(next);
        setVersionId(next.active?.id ?? next.versions[0]?.id ?? '');
      } catch (err) {
        setError(errorMessage(err));
      }
    })();
  }, [app, planId]);

  async function generate() {
    setBusy(true);
    setError(null);
    setNotice(null);
    setHtml(null);
    try {
      const result = await app.data.exportHtml(planId, versionId || undefined);
      setHtml({ filename: result.filename, content: result.html, bytes: result.bytes });
      setNotice(`已生成离线 HTML 快照：${result.filename}（约 ${(result.bytes / 1024).toFixed(1)} KB）`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!html) return;
    try {
      setNotice(await saveTextFile(platform, { name: html.filename, mimeType: 'text/html', content: html.content }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function share() {
    if (!html) return;
    try {
      setNotice(await shareText(platform, { title: html.filename, text: html.content }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div>
      {error && <p role="alert" className="ta-error">{error}</p>}
      {notice && <p className="ta-notice">{notice}</p>}
      <div className="ta-card">
        <h3>导出独立离线 HTML 快照</h3>
        <p className="ta-muted">
          本地模式不创建公开分享链接。导出的 HTML 是独立文件，不依赖任何 TriAtlas 服务端即可打开；文件包含完整行程内容，分享前请确认不含敏感信息。
        </p>
        {!bundle || bundle.versions.length === 0 ? (
          <p className="ta-muted">还没有可导出的行程版本。</p>
        ) : (
          <>
            <label>
              导出版本
              <select value={versionId} onChange={(event) => setVersionId(event.target.value)}>
                {bundle.versions.map((version) => (
                  <option key={version.id} value={version.id}>
                    v{version.versionNo}{version.isActive ? '（当前生效）' : ''} · {version.title}
                  </option>
                ))}
              </select>
            </label>
            <div className="ta-actions">
              <button type="button" className="ta-primary" disabled={busy} onClick={() => void generate()}>
                {busy ? '生成中…' : '生成离线 HTML'}
              </button>
            </div>
          </>
        )}
        {html && (
          <div className="ta-actions">
            <button type="button" onClick={() => void save()}>保存 HTML 文件</button>
            <button type="button" onClick={() => void share()}>系统分享</button>
            <button
              type="button"
              onClick={() => void copyText(html.content, platform).then((ok) => setNotice(ok ? 'HTML 已复制' : '复制失败'))}
            >
              复制 HTML
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function PlanDetail({
  app,
  plan,
  platform,
  onBack,
  onChanged,
}: {
  app: WorkspaceApp;
  plan: PlanSummary;
  platform?: PlatformAdapter;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<DetailTab>('itinerary');
  const [editing, setEditing] = useState(false);

  const tabs: Array<{ id: DetailTab; label: string }> = [
    { id: 'itinerary', label: '行程' },
    { id: 'expenses', label: '账单 / 结算' },
    { id: 'members', label: '成员' },
    { id: 'drafts', label: '草稿' },
    { id: 'import', label: '导入' },
    { id: 'ai', label: 'AI 生成' },
    { id: 'export', label: '导出' },
  ];

  return (
    <div>
      <div className="ta-detail-head">
        <button type="button" onClick={onBack}>← 返回计划列表</button>
        <div className="ta-detail-title">
          <h2>{plan.title}</h2>
          <p className="ta-muted">
            {plan.origin || '未填出发地'} → {plan.destinations.join(' / ') || '未填目的地'}
            {plan.date_from || plan.date_to ? ` · ${plan.date_from ?? '?'} 至 ${plan.date_to ?? '?'}` : ''}
            {' '}· {plan.travelers} 人 · 版本 {plan.itinerary_version_count} 个 · 账单合计 {yuan(plan.expense_total_cents)}
          </p>
        </div>
        <button type="button" onClick={() => setEditing((prev) => !prev)}>{editing ? '收起编辑' : '编辑计划信息'}</button>
      </div>

      {editing && (
        <div className="ta-card">
          <h3>编辑计划信息</h3>
          <PlanFormFields
            initial={plan}
            submitLabel="保存修改"
            onSubmit={async (form) => {
              await app.plans.update(plan.id, form);
              setEditing(false);
              onChanged();
            }}
            onCancel={() => setEditing(false)}
          />
        </div>
      )}

      <div className="ta-tabs" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'ta-tab ta-tab-active' : 'ta-tab'}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'itinerary' && <ItineraryTab app={app} planId={plan.id} onChanged={onChanged} />}
      {tab === 'expenses' && <ExpensesTab app={app} planId={plan.id} platform={platform} onChanged={onChanged} />}
      {tab === 'members' && <MembersTab app={app} planId={plan.id} onChanged={onChanged} />}
      {tab === 'drafts' && (
        <DraftsTab app={app} planId={plan.id} onChanged={onChanged} onGoAi={() => setTab('ai')} />
      )}
      {tab === 'import' && <ImportTab app={app} planId={plan.id} onChanged={onChanged} />}
      {tab === 'ai' && (
        <AiTab app={app} planId={plan.id} onChanged={onChanged} onGoDrafts={() => setTab('drafts')} />
      )}
      {tab === 'export' && <ExportTab app={app} planId={plan.id} platform={platform} />}
    </div>
  );
}
