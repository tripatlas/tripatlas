import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  AiConfigView,
  AiConnectionTestView,
  AiProtocol,
  PlatformAdapter,
  WorkspaceApp,
  WorkspaceInfo,
} from '@tripatlas/core';

import { useConfirm } from './ConfirmDialog.js';
import { copyText, errorMessage, formatShortTime, saveTextFile, shareText } from './uiHelpers.js';

const PROTOCOLS: Array<{ value: AiProtocol; label: string }> = [
  { value: 'openai_chat', label: 'OpenAI 兼容（OpenRouter / OpenAI Chat Completions）' },
  { value: 'anthropic_messages', label: 'Anthropic Messages' },
  { value: 'gemini_generate', label: 'Gemini generateContent' },
];

export function SettingsView({
  app,
  workspace,
  platform,
  syncAvailable = false,
  onOpenSyncCenter,
  onWorkspaceChanged,
  onDataReplaced,
}: {
  app: WorkspaceApp;
  workspace: WorkspaceInfo | null;
  platform?: PlatformAdapter;
  syncAvailable?: boolean;
  onOpenSyncCenter?: () => void;
  onWorkspaceChanged: () => void;
  onDataReplaced: () => Promise<void>;
}) {
  const [name, setName] = useState(workspace?.name ?? '');
  const [config, setConfig] = useState<AiConfigView | null>(null);
  const [protocol, setProtocol] = useState<AiProtocol>('openai_chat');
  const [baseUrl, setBaseUrl] = useState('https://openrouter.ai/api/v1');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [testResult, setTestResult] = useState<AiConnectionTestView | null>(null);
  const [backupJson, setBackupJson] = useState('');
  const [backupName, setBackupName] = useState('');
  const [restoreText, setRestoreText] = useState('');
  const [restoreConfirm, setRestoreConfirm] = useState(false);
  const [deleteStage, setDeleteStage] = useState<0 | 1 | 2>(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();

  const reloadConfig = useCallback(async () => {
    try {
      const view = await app.ai.getConfig();
      setConfig(view);
      setProtocol(view.configured || view.baseUrl ? view.protocol : 'openai_chat');
      if (view.baseUrl) setBaseUrl(view.baseUrl);
      if (view.model) setModel(view.model);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app]);

  useEffect(() => {
    void reloadConfig();
  }, [reloadConfig]);

  useEffect(() => {
    if (workspace?.name) setName(workspace.name);
  }, [workspace?.name]);

  async function renameWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await app.workspace.rename(name);
      setName(updated.name);
      setNotice('空间名称已更新');
      onWorkspaceChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveAi(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    setTestResult(null);
    try {
      const saved = await app.ai.saveConfig({
        protocol,
        baseUrl,
        model,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setConfig(saved);
      setApiKey('');
      setNotice('AI 配置已保存；密钥已写入系统安全存储或注入的密钥存储，不进入本地数据库。');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeAi() {
    const ok = await confirm({
      message: '确定删除 AI 配置及已保存的密钥？',
      confirmLabel: '删除配置',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.ai.removeConfig();
      setConfig(null);
      setApiKey('');
      setTestResult(null);
      setNotice('AI 配置与密钥已删除');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function testAi() {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await app.ai.testConnection({
        protocol,
        baseUrl,
        model,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setTestResult(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function exportBackup() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await app.data.exportBackup();
      setBackupJson(result.json);
      setBackupName(result.filename);
      setNotice(`已生成备份快照 ${result.filename}（约 ${(result.json.length / 1024).toFixed(1)} KB），包含计划、行程版本、账单、收据附件、成员、模板、草稿与配置。`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveBackup() {
    if (!backupJson) return;
    try {
      setNotice(await saveTextFile(platform, { name: backupName || 'tripatlas-backup.json', mimeType: 'application/json', content: backupJson }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function shareBackup() {
    if (!backupJson) return;
    try {
      setNotice(await shareText(platform, { title: backupName || 'tripatlas-backup.json', text: backupJson }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function restoreBackup() {
    if (!restoreConfirm) {
      setError('请先勾选确认：恢复会替换当前全部本地数据');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await app.data.restoreBackup(restoreText);
      setRestoreText('');
      setRestoreConfirm(false);
      setNotice(`恢复完成：${result.plans} 个计划、${result.versions} 个行程版本、${result.expenses} 笔账单、${result.attachments ?? 0} 个附件。`);
      await onDataReplaced();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteAll() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await app.workspace.deleteAllData();
      setDeleteStage(0);
      setBackupJson('');
      setNotice('全部本地数据已删除，空间已重置为空。');
      await onDataReplaced();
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
        <h3>本地工作空间</h3>
        <p className="ta-muted">
          当前空间：{workspace?.name ?? '…'}（{workspace?.mode === 'local' ? '本地单用户模式' : '—'}）
          {workspace ? ` · 创建于 ${formatShortTime(workspace.createdAt)}` : ''}
        </p>
        <p className="ta-muted ta-small">
          本地模式不连接任何 TriAtlas 服务端，不需要账号登录；数据保存在本机 SQLite，只有地图、AI 等外部服务会按需联网。
        </p>
        <form onSubmit={(event) => void renameWorkspace(event)} className="ta-row">
          <input value={name} onChange={(event) => setName(event.target.value)} aria-label="空间名称" placeholder="空间名称" required />
          <button type="submit" disabled={busy}>重命名空间</button>
        </form>
      </div>

      {syncAvailable && onOpenSyncCenter && (
        <div className="ta-card" data-testid="settings-sync-card">
          <h3>账号同步（自有计划库）</h3>
          <p className="ta-muted">
            登录只建立账号连接，不会上传、下载或改变本地空间；需要显式确认“合并此空间并开启同步”才会绑定账号计划库。
            支持绑定预览、同步状态、设备管理、冲突解决、解除绑定与单独确认的移除本机副本；未绑定时本地功能与界面保持原样。
          </p>
          <div className="ta-actions">
            <button type="button" className="ta-primary" onClick={onOpenSyncCenter} data-testid="settings-sync-entry">
              打开同步与账号管理
            </button>
          </div>
        </div>
      )}

      <div className="ta-card">
        <h3>AI 服务配置</h3>
        <p className="ta-muted">
          支持任意 OpenAI 兼容接口（如 OpenRouter 免费模型）、Anthropic Messages 与 Gemini generateContent。
          API Key 仅保存在系统安全存储（或注入的安全密钥存储）中，不写入本地数据库、页面存储或日志。
        </p>
        {config && (
          <p className="ta-muted ta-small">
            当前状态：{config.configured ? `已配置 · ${config.model} · 密钥 ${config.keyHint ?? '已保存'}` : '尚未完成配置'}
            {config.updatedAt ? ` · 更新于 ${formatShortTime(config.updatedAt)}` : ''}
          </p>
        )}
        <form onSubmit={(event) => void saveAi(event)} className="ta-form">
          <label>
            协议
            <select value={protocol} onChange={(event) => setProtocol(event.target.value as AiProtocol)}>
              {PROTOCOLS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label>
            服务地址（Base URL）
            <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://openrouter.ai/api/v1" required />
          </label>
          <label>
            模型
            <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="例如：nvidia/nemotron-3.5-super-vl:free" required />
          </label>
          <label>
            API Key（留空表示保留已保存的密钥）
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={config?.keyHint ? `已保存 ${config.keyHint}，留空不修改` : 'sk-…'}
            />
          </label>
          <div className="ta-actions">
            <button type="submit" className="ta-primary" disabled={busy}>{busy ? '保存中…' : '保存配置'}</button>
            <button type="button" disabled={busy} onClick={() => void testAi()}>测试连接</button>
            {config?.configured && (
              <button type="button" disabled={busy} onClick={() => void removeAi()}>删除配置与密钥</button>
            )}
          </div>
        </form>
        {testResult && (
          <p className={testResult.ok ? 'ta-notice' : 'ta-error'}>
            {testResult.ok ? '连接成功' : '连接失败'} · 状态 {testResult.status ?? '无'} · {testResult.latencyMs} ms · {testResult.detail}
          </p>
        )}
      </div>

      <div className="ta-card">
        <h3>备份与恢复</h3>
        <p className="ta-muted">
          备份是包含计划、行程版本、成员、账单、收据附件文件、模板、草稿与 AI 非密钥配置的一致快照（JSON）。AI 密钥不进入备份，请在换机后重新填写。
          恢复会整库替换当前本地数据并同步还原附件文件，请先导出当前数据的备份。
        </p>
        <div className="ta-actions">
          <button type="button" className="ta-primary" disabled={busy} onClick={() => void exportBackup()}>
            {busy ? '处理中…' : '生成备份快照'}
          </button>
        </div>
        {backupJson && (
          <>
            <div className="ta-actions">
              <button type="button" onClick={() => void saveBackup()}>保存备份文件</button>
              <button type="button" onClick={() => void shareBackup()}>系统分享备份</button>
              <button type="button" onClick={() => void copyText(backupJson, platform).then((ok) => setNotice(ok ? '备份 JSON 已复制' : '复制失败'))}>
                复制备份 JSON
              </button>
            </div>
            <textarea rows={4} readOnly value={backupJson} aria-label="备份内容预览" />
          </>
        )}
        <h4>从备份恢复</h4>
        <textarea
          rows={4}
          value={restoreText}
          onChange={(event) => setRestoreText(event.target.value)}
          placeholder="粘贴备份 JSON 内容…"
          aria-label="恢复备份内容"
        />
        <label className="ta-check">
          <input type="checkbox" checked={restoreConfirm} onChange={(event) => setRestoreConfirm(event.target.checked)} />
          我确认恢复会替换当前全部本地数据（建议先导出当前备份）
        </label>
        <div className="ta-actions">
          <button type="button" disabled={busy || !restoreText.trim()} onClick={() => void restoreBackup()}>
            从备份恢复
          </button>
        </div>
      </div>

      <div className="ta-card ta-danger-card">
        <h3>删除本地空间数据</h3>
        <p className="ta-muted">
          删除会永久清空当前本地空间内的所有计划、行程、账单、收据附件、成员、模板与草稿，且不可恢复。卸载应用或清除应用数据前，请先在下方完成备份导出。
        </p>
        {deleteStage === 0 && (
          <button type="button" onClick={() => { setDeleteStage(1); setNotice(null); }}>删除全部本地数据…</button>
        )}
        {deleteStage === 1 && (
          <div className="ta-confirm-box">
            <p><strong>第一次确认：</strong>确定要删除当前本地空间内的全部数据吗？</p>
            <div className="ta-actions">
              <button type="button" onClick={() => setDeleteStage(2)}>继续删除</button>
              <button type="button" onClick={() => setDeleteStage(0)}>取消</button>
            </div>
          </div>
        )}
        {deleteStage === 2 && (
          <div className="ta-confirm-box ta-confirm-final">
            <p><strong>最终确认：</strong>此操作不可撤销。若尚未备份，请先取消并导出备份。</p>
            <div className="ta-actions">
              <button type="button" className="ta-danger" disabled={busy} onClick={() => void deleteAll()}>
                {busy ? '删除中…' : '确认永久删除（不可恢复）'}
              </button>
              <button type="button" disabled={busy} onClick={() => setDeleteStage(0)}>取消</button>
            </div>
          </div>
        )}
      </div>
      {dialog}
    </div>
  );
}
