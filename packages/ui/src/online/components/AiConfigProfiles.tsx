/**
 * 多组 AI 配置管理（个人云端、本地个人、平台管理员共用）。
 *
 * 同范围内最多启用一组；新配置默认不启用；启用一组会由服务端原子关闭其余组。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type InputHTMLAttributes } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import {
  AI_CATALOG_REFRESH_MAX_HOURS,
  AI_CATALOG_REFRESH_MIN_HOURS,
  AI_PROTOCOL_LABELS,
  createAiCatalog,
  getBundledAiCatalog,
  type AiProtocol,
} from '@tripatlas/core/ai';
import type {
  AiCatalogAutoRefreshInput,
  AiCatalogView,
  AiConfigProfileInput,
  AiConfigProfileView,
  AiConfigTestInput,
  AiConnectionTestView,
  AiModelOption,
  AiModelsInput,
  PlatformAiSettingsInput,
  PlatformAiSettingsView,
} from '../types/ai.js';
import { formatDateTime } from '../lib/date.js';
import { AiCatalogMaintenance } from './AiCatalogMaintenance.js';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  aiGenerationInputFromForm,
  validateAiGenerationForm,
  type AiFormValue,
} from './AiConfigFields.js';

const EMPTY_FORM: AiFormValue = {
  protocol: 'openai_chat',
  base_url: '',
  model: '',
  api_key: '',
  ...DEFAULT_AI_FORM_GENERATION,
};

export interface AiConfigProfilesAdapter {
  list: () => Promise<AiConfigProfileView[]>;
  create: (input: AiConfigProfileInput) => Promise<AiConfigProfileView>;
  update: (id: string, input: AiConfigProfileInput) => Promise<AiConfigProfileView>;
  remove: (id: string) => Promise<void>;
  enable: (id: string) => Promise<unknown>;
  disable: (id: string) => Promise<unknown>;
  test: (input: AiConfigTestInput) => Promise<AiConnectionTestView>;
  listModels: (input: AiModelsInput) => Promise<AiModelOption[]>;
  getSettings?: () => Promise<PlatformAiSettingsView>;
  saveSettings?: (input: PlatformAiSettingsInput) => Promise<PlatformAiSettingsView>;
  /** 读取服务端当前模型目录（离线 / 本地模式可不提供，使用随包内置目录）。 */
  getCatalog?: () => Promise<AiCatalogView>;
  /** 触发一次在线更新（仅平台管理员 / 超管提供）。 */
  refreshCatalog?: () => Promise<AiCatalogView>;
  /** 保存自动更新配置（仅平台管理员 / 超管提供）。 */
  saveCatalogAutoRefresh?: (input: AiCatalogAutoRefreshInput) => Promise<AiCatalogView>;
}

export interface AiConfigProfilesProps {
  adapter: AiConfigProfilesAdapter;
  scope: 'personal' | 'platform';
  testIdPrefix: string;
}

function formFromProfile(profile: AiConfigProfileView): AiFormValue {
  return {
    protocol: profile.protocol ?? 'openai_chat',
    base_url: profile.base_url,
    model: profile.model,
    api_key: '',
    reasoning_effort: profile.reasoning_effort,
    max_tokens_mode: profile.max_tokens_mode,
    max_tokens: profile.max_tokens === null ? '' : String(profile.max_tokens),
    timeout_mode: profile.timeout_mode,
    timeout_seconds: profile.timeout_seconds === null ? '' : String(profile.timeout_seconds),
  };
}

function snapshotOf(form: AiFormValue, name: string, enabled: boolean): string {
  return JSON.stringify({
    name: name.trim(),
    enabled,
    protocol: form.protocol,
    base_url: form.base_url.trim(),
    model: form.model.trim(),
    reasoning_effort: form.reasoning_effort,
    max_tokens_mode: form.max_tokens_mode,
    max_tokens: form.max_tokens_mode === 'custom' ? form.max_tokens : '',
    timeout_mode: form.timeout_mode,
    timeout_seconds: form.timeout_mode === 'custom' ? form.timeout_seconds : '',
  });
}

export function AiConfigProfiles({ adapter, scope, testIdPrefix }: AiConfigProfilesProps): JSX.Element {
  const prefix = testIdPrefix;
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const [profiles, setProfiles] = useState<AiConfigProfileView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<AiFormValue>(EMPTY_FORM);
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [dailyLimit, setDailyLimit] = useState('10');
  const [maxConcurrency, setMaxConcurrency] = useState('1');
  const [geocodeDuringGeneration, setGeocodeDuringGeneration] = useState(false);
  const [geocodingProviders, setGeocodingProviders] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiConnectionTestView | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [catalogView, setCatalogView] = useState<AiCatalogView | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogRefreshing, setCatalogRefreshing] = useState(false);
  const [catalogSaving, setCatalogSaving] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [autoIntervalHours, setAutoIntervalHours] = useState('24');

  const selected = useMemo(
    () => profiles.find((item) => item.id === selectedId) ?? null,
    [profiles, selectedId],
  );

  const applyProfile = useCallback((profile: AiConfigProfileView | null): void => {
    const nextForm = profile ? formFromProfile(profile) : EMPTY_FORM;
    const nextName = profile?.name ?? '';
    const nextEnabled = profile?.enabled ?? false;
    setForm(nextForm);
    setName(nextName);
    setEnabled(nextEnabled);
    setSavedSnapshot(profile ? snapshotOf(nextForm, nextName, nextEnabled) : '');
  }, []);

  const load = useCallback(async (preferId?: string): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const current = adapterRef.current;
      const list = await current.list();
      setProfiles(list);
      let target = preferId ? list.find((item) => item.id === preferId) : undefined;
      if (!target && preferId === undefined) {
        target = list.find((item) => item.enabled) ?? list[0];
      }
      if (!target && list.length > 0) target = list[0];
      setSelectedId(target ? target.id : null);
      applyProfile(target ?? null);
      if (current.getSettings) {
        const settings = await current.getSettings();
        setDailyLimit(String(settings.daily_limit));
        setMaxConcurrency(String(settings.max_concurrency));
        const providers = settings.geocoding_providers ?? [];
        setGeocodingProviders(providers);
        setGeocodeDuringGeneration(providers.length > 0 && settings.geocode_during_generation === true);
      }
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [applyProfile]);

  useEffect(() => {
    void load();
  }, [load]);

  const applyCatalogView = useCallback((view: AiCatalogView, syncAuto = true): void => {
    setCatalogView(view);
    if (syncAuto) {
      setAutoEnabled(view.meta.autoRefresh.enabled);
      setAutoIntervalHours(String(view.meta.autoRefresh.intervalHours));
    }
  }, []);

  // 模型目录是配置项的辅助能力：读取失败不阻塞配置管理，继续使用随包内置目录。
  useEffect(() => {
    const getCatalog = adapterRef.current.getCatalog;
    if (!getCatalog) return;
    let cancelled = false;
    setCatalogLoading(true);
    void getCatalog()
      .then((view) => {
        if (cancelled) return;
        applyCatalogView(view);
        setCatalogError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCatalogError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyCatalogView]);

  const activeCatalog = useMemo(() => {
    if (!catalogView) return getBundledAiCatalog();
    try {
      return createAiCatalog(catalogView.catalog);
    } catch {
      return getBundledAiCatalog();
    }
  }, [catalogView]);

  const handleRefreshCatalog = async (): Promise<void> => {
    const refresh = adapterRef.current.refreshCatalog;
    if (!refresh) return;
    setCatalogRefreshing(true);
    setCatalogError(null);
    setCatalogNotice(null);
    try {
      const view = await refresh();
      applyCatalogView(view, false);
      setCatalogNotice(`模型目录已更新：${view.meta.providers} 个服务商、${view.meta.models} 个模型。`);
    } catch (cause) {
      setCatalogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCatalogRefreshing(false);
    }
  };

  const handleSaveAutoRefresh = async (): Promise<void> => {
    const save = adapterRef.current.saveCatalogAutoRefresh;
    if (!save) return;
    const hours = Number(autoIntervalHours);
    if (
      !Number.isInteger(hours) ||
      hours < AI_CATALOG_REFRESH_MIN_HOURS ||
      hours > AI_CATALOG_REFRESH_MAX_HOURS
    ) {
      setCatalogNotice(null);
      setCatalogError(
        `自动更新间隔需为 ${AI_CATALOG_REFRESH_MIN_HOURS}–${AI_CATALOG_REFRESH_MAX_HOURS} 之间的整数小时。`,
      );
      return;
    }
    setCatalogSaving(true);
    setCatalogError(null);
    setCatalogNotice(null);
    try {
      const view = await save({ enabled: autoEnabled, intervalHours: hours });
      applyCatalogView(view);
      setCatalogNotice(
        view.meta.autoRefresh.enabled
          ? `自动更新已开启：每 ${view.meta.autoRefresh.intervalHours} 小时更新一次。`
          : '自动更新已关闭，目录仅在手动更新或重启加载缓存时变化。',
      );
    } catch (cause) {
      setCatalogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCatalogSaving(false);
    }
  };

  const selectProfile = (profile: AiConfigProfileView): void => {
    setSelectedId(profile.id);
    applyProfile(profile);
    setNotice(null);
    setError(null);
    setTestResult(null);
  };

  const startCreate = (): void => {
    setSelectedId(null);
    applyProfile(null);
    setNotice(null);
    setError(null);
    setTestResult(null);
  };

  const updateForm = (patch: Partial<AiFormValue>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
    setTestResult(null);
    setNotice(null);
    setError(null);
  };

  const validate = (needKey: boolean): string | null => {
    if (!form.base_url.trim()) return '请填写 Base URL。';
    if (!form.model.trim()) return '请填写模型名称。';
    if (needKey && !form.api_key.trim()) return '请填写 API Key。';
    const generationError = validateAiGenerationForm(form);
    if (generationError) return generationError;
    if (scope === 'platform') {
      const daily = Number(dailyLimit);
      if (!Number.isInteger(daily) || daily < 1 || daily > 100) return '每人每日次数必须是 1–100 的整数。';
      const concurrency = Number(maxConcurrency);
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) return '每人并发上限必须是 1–5 的整数。';
    }
    return null;
  };

  const handleSave = async (): Promise<void> => {
    const validation = validate(!selected?.has_key);
    if (validation) {
      setError(validation);
      return;
    }
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const payload: AiConfigProfileInput = {
        ...(name.trim() ? { name: name.trim() } : {}),
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
      };
      const saved = selected ? await adapter.update(selected.id, payload) : await adapter.create(payload);
      if (enabled !== saved.enabled) {
        if (enabled) await adapter.enable(saved.id);
        else await adapter.disable(saved.id);
      }
      await load(saved.id);
      setTestResult(null);
      if (scope === 'platform') {
        setNotice(enabled ? '已保存并启用平台 AI 配置。' : '已保存；平台 AI 当前未启用。');
      } else {
        setNotice(enabled ? '已保存并启用个人 AI 配置。' : '已保存；配置当前未启用。');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (next: boolean): Promise<void> => {
    if (!selected) {
      setEnabled(next);
      setNotice(null);
      setError(null);
      return;
    }
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      if (next) await adapter.enable(selected.id);
      else await adapter.disable(selected.id);
      await load(selected.id);
      setNotice(next ? '已启用该配置。' : '已停用该配置。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    if (!form.base_url.trim() || !form.model.trim() || (!selected?.has_key && !form.api_key.trim())) {
      setError(!selected?.has_key && !form.api_key.trim() ? '请填写 API Key。' : '请先填写 Base URL 和模型。');
      return;
    }
    setBusy(true);
    setNotice(null);
    setError(null);
    setTestResult(null);
    try {
      const result = await adapter.test({
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
        ...(selected ? { config_id: selected.id } : {}),
      });
      setTestResult(result);
      if (selected?.has_key && !form.api_key.trim()) {
        try {
          const latest = (await adapter.list()).find((profile) => profile.id === selected.id);
          if (latest) {
            setProfiles((current) => current.map((profile) =>
              profile.id === selected.id ? { ...profile, last_test: latest.last_test } : profile,
            ));
          }
        } catch {
          // 最近测试时间只是附加信息。
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (): Promise<void> => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await adapter.remove(selected.id);
      setConfirmRemove(false);
      setTestResult(null);
      setNotice('已删除该 AI 配置。');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirmRemove(false);
    } finally {
      setBusy(false);
    }
  };

  const validatePlatformSettings = (): string | null => {
    const daily = Number(dailyLimit);
    if (!Number.isInteger(daily) || daily < 1 || daily > 100) return '每人每日次数必须是 1–100 的整数。';
    const concurrency = Number(maxConcurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) return '每人并发上限必须是 1–5 的整数。';
    return null;
  };

  const savePlatformSettings = async (
    nextGeocode: boolean,
    successNotice: string,
  ): Promise<void> => {
    if (scope !== 'platform' || !adapter.saveSettings) return;
    const validation = validatePlatformSettings();
    if (validation) {
      setSettingsNotice(null);
      setSettingsError(validation);
      return;
    }
    setSettingsBusy(true);
    setSettingsNotice(null);
    setSettingsError(null);
    try {
      const saved = await adapter.saveSettings({
        daily_limit: Number(dailyLimit),
        max_concurrency: Number(maxConcurrency),
        geocode_during_generation: geocodingProviders.length > 0 && nextGeocode,
      });
      setDailyLimit(String(saved.daily_limit));
      setMaxConcurrency(String(saved.max_concurrency));
      setGeocodeDuringGeneration(geocodingProviders.length > 0 && saved.geocode_during_generation === true);
      setSettingsNotice(successNotice);
    } catch (cause) {
      setSettingsError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSettingsBusy(false);
    }
  };

  const dirty = Boolean(selected) && snapshotOf(form, name, enabled) !== savedSnapshot;
  const hasDirtyForm = dirty || form.api_key.trim() !== '';
  const showUnsaved = hasDirtyForm && scope === 'personal';

  if (loading && profiles.length === 0 && !loadError) {
    return <div className="ta-skeleton" style={{ height: 140, marginTop: 12 }} />;
  }

  if (loadError) {
    return (
      <div className="ta-notice ta-notice--danger ta-notice--stack" style={{ marginTop: 12 }} data-testid={`${prefix}-load-error`}>
        <div className="ta-notice__body">读取失败：{loadError}</div>
        <div className="ta-notice__actions">
          <Button size="small" variant="outlined" onClick={() => void load()} data-testid={`${prefix}-reload`}>
            重试读取
          </Button>
        </div>
      </div>
    );
  }

  const enabledProfile = profiles.find((item) => item.enabled) ?? null;
  const providerLabels: Record<string, string> = { tencent: '腾讯地图', amap: '高德地图' };
  const providerOrderText = geocodingProviders
    .map((provider, index) => `${providerLabels[provider] ?? provider}（${index === 0 ? '主' : index === 1 ? '备' : `第 ${index + 1} 顺位`}）`)
    .join(' → ');
  return (
    <>
      <div className="ta-config-sections" style={{ marginTop: 12 }}>
      {scope === 'platform' ? (
        <section className="ta-config-section" data-testid={`${prefix}-generation-settings`}>
          <div className="ta-config-section__title">生成设置</div>
          <FormControlLabel
            control={
              <Switch
                checked={geocodingProviders.length > 0 && geocodeDuringGeneration}
                onChange={(event) => void savePlatformSettings(event.target.checked, '生成设置已保存。')}
                disabled={busy || settingsBusy || geocodingProviders.length === 0}
                inputProps={{ 'data-testid': `${prefix}-geocode-during-generation` } as InputHTMLAttributes<HTMLInputElement>}
              />
            }
            label="生成时在线解析地点坐标"
            sx={{ ml: 0, mt: 0.5 }}
          />
          <div className="ta-small ta-muted" style={{ lineHeight: 1.8, marginBottom: 6 }}>
            开启后，平台新建行程会先让模型提取地点清单，由平台地图服务在线核实坐标，再把核实结果交给模型生成完整行程；不是让 AI 自己猜坐标。两阶段沿用同一模型配置，token 与耗时会增加；仅作用于新建生成，编辑行程仍为单阶段。
          </div>
          <div className="ta-small ta-muted" data-testid={`${prefix}-geocoding-providers`} style={{ lineHeight: 1.8 }}>
            {geocodingProviders.length > 0
              ? `在线坐标解析服务（按主备顺序回退）：${providerOrderText}`
              : '服务端尚未配置在线坐标解析服务（GEOCODING_PROVIDERS），此开关不可开启；可在草稿的地图选点里手动补全坐标。'}
          </div>
          <div className="ta-small ta-muted" style={{ marginTop: 4 }}>
            此开关为平台全局设置，切换后立即保存，不会修改下方模型配置。
          </div>
        </section>
      ) : null}

      {scope === 'platform' ? (
        <section className="ta-config-section" data-testid={`${prefix}-quota-settings`}>
          <div className="ta-config-section__title">配额限制</div>
          <div className="ta-config-grid">
            <TextField
              size="small"
              type="number"
              label="每人每日次数上限"
              value={dailyLimit}
              onChange={(event) => setDailyLimit(event.target.value)}
              disabled={busy || settingsBusy}
              inputProps={{ min: 1, max: 100, 'data-testid': `${prefix}-daily-limit` } as InputHTMLAttributes<HTMLInputElement>}
              sx={{ width: 190 }}
            />
            <TextField
              size="small"
              type="number"
              label="每人并发上限"
              value={maxConcurrency}
              onChange={(event) => setMaxConcurrency(event.target.value)}
              disabled={busy || settingsBusy}
              inputProps={{ min: 1, max: 5, 'data-testid': `${prefix}-max-concurrency` } as InputHTMLAttributes<HTMLInputElement>}
              sx={{ width: 170 }}
            />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            <Button
              size="small"
              variant="outlined"
              onClick={() => void savePlatformSettings(geocodeDuringGeneration, '配额限制已保存。')}
              disabled={busy || settingsBusy}
              data-testid={`${prefix}-save-quota`}
            >
              {settingsBusy ? '保存中…' : '保存配额限制'}
            </Button>
            <span className="ta-small ta-muted">
              以上两项对全部平台配置全局生效，修改后单独保存，不会修改模型配置。
            </span>
          </div>
          {settingsError ? (
            <div className="ta-notice ta-notice--danger" data-testid={`${prefix}-settings-error`}>
              {settingsError}
            </div>
          ) : null}
          {settingsNotice ? (
            <div className="ta-notice ta-notice--info" data-testid={`${prefix}-settings-notice`}>
              {settingsNotice}
            </div>
          ) : null}
        </section>
      ) : null}

      {scope === 'platform' ? (
        <AiCatalogMaintenance
          prefix={prefix}
          view={catalogView}
          activeCatalog={activeCatalog}
          loading={catalogLoading}
          refreshing={catalogRefreshing}
          saving={catalogSaving}
          error={catalogError}
          notice={catalogNotice}
          canRefresh={Boolean(adapter.refreshCatalog)}
          canEditAutoRefresh={Boolean(adapter.saveCatalogAutoRefresh)}
          autoEnabled={autoEnabled}
          autoIntervalHours={autoIntervalHours}
          onRefresh={() => void handleRefreshCatalog()}
          onAutoEnabledChange={(next) => {
            setAutoEnabled(next);
            setCatalogNotice(null);
            setCatalogError(null);
          }}
          onAutoIntervalChange={(value) => {
            setAutoIntervalHours(value);
            setCatalogNotice(null);
            setCatalogError(null);
          }}
          onSaveAutoRefresh={() => void handleSaveAutoRefresh()}
        />
      ) : null}

      <section className="ta-config-section" data-testid={`${prefix}-model-settings`}>
        <div className="ta-config-section__title">模型配置</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }} data-testid={`${prefix}-profiles`}>
        {profiles.map((profile) => (
          <Button
            key={profile.id}
            size="small"
            variant={profile.id === selectedId ? 'contained' : 'outlined'}
            onClick={() => selectProfile(profile)}
            disabled={busy}
            data-testid={`${prefix}-profile-${profile.id}`}
          >
            {profile.name}
            {profile.enabled ? ' · 已启用' : ''}
          </Button>
        ))}
        <Button size="small" variant="text" onClick={startCreate} disabled={busy} data-testid={`${prefix}-profile-create`}>
          ＋ 新建配置
        </Button>
      </div>

      <div className="ta-meta-chips" style={{ marginTop: 10 }} data-testid={`${prefix}-status`}>
        {selected ? (
          <>
            <span className={selected.enabled ? 'ta-meta-chip ta-meta-chip--ok' : 'ta-meta-chip'}>
              {selected.enabled ? '已启用' : '已配置但未启用'}
            </span>
            {selected.protocol ? (
              <span className="ta-meta-chip">{AI_PROTOCOL_LABELS[selected.protocol as AiProtocol]}</span>
            ) : null}
            <span className="ta-meta-chip">{selected.model}</span>
            <span className="ta-meta-chip">Key {selected.key_hint ?? '••••'}</span>
            {selected.last_test.tested_at ? (
              <span className={selected.last_test.ok ? 'ta-meta-chip ta-meta-chip--ok' : 'ta-meta-chip ta-meta-chip--warn'}>
                最近测试：{selected.last_test.ok ? '通过' : `失败（${selected.last_test.code ?? '未知原因'}）`}（{formatDateTime(selected.last_test.tested_at)}）
              </span>
            ) : null}
          </>
        ) : (
          <span className="ta-meta-chip">尚未配置 AI 服务</span>
        )}
        {profiles.length > 0 && !enabledProfile ? (
          <span className="ta-meta-chip ta-meta-chip--warn">当前没有启用的配置</span>
        ) : null}
      </div>

      <div style={{ display: 'flex', gap: 12, marginTop: 12, maxWidth: 420 }}>
        <TextField
          size="small"
          fullWidth
          label="配置名称"
          value={name}
          placeholder={selected ? '' : '例如：主力模型'}
          onChange={(event) => {
            setName(event.target.value);
            setNotice(null);
            setError(null);
          }}
          disabled={busy}
          inputProps={{ maxLength: 60, 'data-testid': `${prefix}-name` } as InputHTMLAttributes<HTMLInputElement>}
        />
      </div>

      <FormControlLabel
        control={
          <Switch
            checked={enabled}
            onChange={(event) => void handleToggleEnabled(event.target.checked)}
            disabled={busy}
            inputProps={{ 'data-testid': `${prefix}-enabled` } as InputHTMLAttributes<HTMLInputElement>}
          />
        }
        label={
          selected
            ? (enabled ? '已启用（同范围内会关闭其他配置）' : '未启用')
            : (enabled ? '保存后立即启用' : '保存后暂不启用')
        }
        sx={{ mt: 1 }}
      />

      <AiConfigFields
        value={form}
        onChange={updateForm}
        hasSavedKey={Boolean(selected?.has_key)}
        keyHint={selected?.key_hint ?? null}
        testIdPrefix={prefix}
        disabled={busy}
        onListModels={(input) => adapter.listModels({ ...input, ...(selected ? { config_id: selected.id } : {}) })}
        catalog={activeCatalog}
        catalogMeta={catalogView?.meta ?? null}
      />

      {error ? (
        <div className="ta-notice ta-notice--danger" data-testid={`${prefix}-error`}>
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="ta-notice ta-notice--info" data-testid={`${prefix}-notice`}>
          {notice}
        </div>
      ) : null}
      {testResult ? (
        <div
          className={testResult.ok ? 'ta-notice ta-notice--info' : 'ta-notice ta-notice--danger'}
          data-testid={`${prefix}-test-result`}
          role="status"
        >
          {testResult.ok
            ? (
              <span>
                连接成功（{testResult.latency_ms} ms）
                {showUnsaved && <span data-testid={`${prefix}-dirty`}>，配置尚未保存。</span>}
              </span>
            )
            : `连接失败：${testResult.message}${testResult.code ? `（${testResult.code}）` : ''}`}
        </div>
      ) : null}

      <div className="ta-generate-actions">
        <Button variant="contained" onClick={() => void handleSave()} disabled={busy} data-testid={`${prefix}-save`}>
          {busy ? '处理中…' : '保存配置'}
        </Button>
        <Button variant="outlined" onClick={() => void handleTest()} disabled={busy} data-testid={`${prefix}-test`}>
          测试连接
        </Button>
        {selected ? (
          <Button
            variant="text"
            color="error"
            onClick={() => setConfirmRemove(true)}
            disabled={busy}
            data-testid={`${prefix}-remove`}
          >
            删除配置
          </Button>
        ) : null}
      </div>

      {showUnsaved && !testResult?.ok ? (
        <p className="ta-generate-dirty ta-small ta-muted" data-testid={`${prefix}-dirty`}>
          有未保存的修改。
        </p>
      ) : null}
      </section>

      </div>

      {scope === 'platform' ? (
        <div className="ta-small ta-muted" style={{ marginTop: 10, lineHeight: 1.8 }}>
          平台 Key 只用于「平台内生成」，不会下发给用户浏览器；用户端不展示平台模型名称。每个来源的单次生成互不回退，平台来源按人按天计数（UTC 日切分，提交即计入）。
        </div>
      ) : null}

      {error && confirmRemove ? <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert> : null}

      <Dialog open={confirmRemove} onClose={() => setConfirmRemove(false)}>
        <DialogTitle>删除 AI 配置？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            删除「{selected?.name}」后不可恢复；若有排队或运行中的生成任务，需等待任务结束后才能删除。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmRemove(false)} disabled={busy}>
            取消
          </Button>
          <Button color="error" onClick={() => void handleRemove()} disabled={busy} data-testid={`${prefix}-remove-confirm`}>
            确认删除
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default AiConfigProfiles;
