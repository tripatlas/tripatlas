/**
 * 模型目录维护（仅平台管理员）。
 *
 * 目录状态、手动更新与自动更新配置由超级管理员在这里维护；目录本身由所有登录用户
 * 读取用于解析思考强度档位与输出上限。
 */
import type { InputHTMLAttributes } from 'react';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import {
  AI_CATALOG_REFRESH_MAX_HOURS,
  AI_CATALOG_REFRESH_MIN_HOURS,
  type AiCatalog,
} from '@tripatlas/core/ai';
import type { AiCatalogView } from '../types/ai.js';
import { formatDateTime } from '../lib/date.js';
import { AI_CATALOG_ORIGIN_LABELS } from './AiConfigFields.js';

export interface AiCatalogMaintenanceProps {
  prefix: string;
  view: AiCatalogView | null;
  activeCatalog: AiCatalog;
  loading: boolean;
  refreshing: boolean;
  saving: boolean;
  error: string | null;
  notice: string | null;
  canRefresh: boolean;
  canEditAutoRefresh: boolean;
  autoEnabled: boolean;
  autoIntervalHours: string;
  onRefresh: () => void;
  onAutoEnabledChange: (next: boolean) => void;
  onAutoIntervalChange: (value: string) => void;
  onSaveAutoRefresh: () => void;
}

export function AiCatalogMaintenance({
  prefix,
  view,
  activeCatalog,
  loading,
  refreshing,
  saving,
  error,
  notice,
  canRefresh,
  canEditAutoRefresh,
  autoEnabled,
  autoIntervalHours,
  onRefresh,
  onAutoEnabledChange,
  onAutoIntervalChange,
  onSaveAutoRefresh,
}: AiCatalogMaintenanceProps): JSX.Element {
  return (
    <section className="ta-config-section" data-testid={`${prefix}-catalog`}>
      <div className="ta-config-section__title">模型目录维护</div>
      <p className="ta-small ta-muted" style={{ margin: '0 0 8px', lineHeight: 1.8 }}>
        思考强度档位与模型输出上限来自公开模型目录（models.dev）。随包内置目录保证离线可用；在线服务定时从目录源更新并写入本地缓存，更新失败时继续使用已有目录。
      </p>
      <div
        style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 18px', lineHeight: 1.8 }}
        data-testid={`${prefix}-catalog-status`}
      >
        <span className="ta-small" data-testid={`${prefix}-catalog-origin`}>
          来源：{view ? AI_CATALOG_ORIGIN_LABELS[view.meta.origin] : '随包内置'}
        </span>
        <span className="ta-small" data-testid={`${prefix}-catalog-updated`}>
          更新时间：{formatDateTime(view?.meta.fetchedAt ?? activeCatalog.payload.fetchedAt)}
        </span>
        <span className="ta-small" data-testid={`${prefix}-catalog-counts`}>
          规模：{activeCatalog.providerCount} 个服务商 · {activeCatalog.modelCount} 个模型
        </span>
        <span className="ta-small" data-testid={`${prefix}-catalog-auto-status`}>
          自动更新：
          {view
            ? view.meta.autoRefresh.enabled
              ? `已开启（每 ${view.meta.autoRefresh.intervalHours} 小时）`
              : '已关闭'
            : loading
              ? '读取中…'
              : '离线模式不自动更新'}
        </span>
        {view?.meta.nextRefreshAt ? (
          <span className="ta-small" data-testid={`${prefix}-catalog-next-refresh`}>
            下次自动更新：{formatDateTime(view.meta.nextRefreshAt)}
          </span>
        ) : null}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 10 }}>
        <Button
          size="small"
          variant="outlined"
          onClick={onRefresh}
          disabled={refreshing || !canRefresh}
          data-testid={`${prefix}-catalog-refresh`}
        >
          {refreshing ? '更新中…' : '立即更新'}
        </Button>
        <span className="ta-small ta-muted">
          {canRefresh
            ? '从 models.dev 拉取最新目录；服务端对并发请求去重，失败时保留当前目录。'
            : '当前为离线 / 本地模式，使用随包内置目录；连接在线服务后可在线更新。'}
        </span>
      </div>
      {canEditAutoRefresh ? (
        <div style={{ marginTop: 8 }}>
          <FormControlLabel
            control={
              <Switch
                checked={autoEnabled}
                onChange={(event) => onAutoEnabledChange(event.target.checked)}
                disabled={saving}
                inputProps={{ 'data-testid': `${prefix}-catalog-auto-enabled` } as InputHTMLAttributes<HTMLInputElement>}
              />
            }
            label="自动更新模型目录"
            sx={{ ml: 0 }}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start' }}>
            <TextField
              size="small"
              type="number"
              label="更新间隔（小时）"
              value={autoIntervalHours}
              onChange={(event) => onAutoIntervalChange(event.target.value)}
              disabled={!autoEnabled || saving}
              helperText={`范围 ${AI_CATALOG_REFRESH_MIN_HOURS}–${AI_CATALOG_REFRESH_MAX_HOURS} 小时`}
              inputProps={{
                min: AI_CATALOG_REFRESH_MIN_HOURS,
                max: AI_CATALOG_REFRESH_MAX_HOURS,
                'data-testid': `${prefix}-catalog-auto-interval`,
              } as InputHTMLAttributes<HTMLInputElement>}
              sx={{ width: 190 }}
            />
            <Button
              size="small"
              variant="outlined"
              onClick={onSaveAutoRefresh}
              disabled={saving}
              data-testid={`${prefix}-catalog-save-auto`}
              sx={{ mt: 0.25 }}
            >
              {saving ? '保存中…' : '保存自动更新配置'}
            </Button>
          </div>
          <div className="ta-small ta-muted" style={{ marginTop: 4, lineHeight: 1.8 }}>
            自动更新由服务端定时执行，失败后保留已有目录并在下个间隔重试；保存后立即生效，无需重启。
          </div>
        </div>
      ) : (
        <div className="ta-small ta-muted" style={{ marginTop: 6, lineHeight: 1.8 }}>
          当前服务端未提供自动更新维护接口，自动更新按环境变量默认值执行。
        </div>
      )}
      {error ? (
        <div className="ta-notice ta-notice--danger" style={{ marginTop: 8 }} data-testid={`${prefix}-catalog-error`}>
          {error}
        </div>
      ) : null}
      {view?.meta.lastError ? (
        <div className="ta-notice ta-notice--warn" style={{ marginTop: 8 }} data-testid={`${prefix}-catalog-last-error`}>
          最近一次自动更新失败：{view.meta.lastError}
          {view.meta.lastAttemptAt ? `（${formatDateTime(view.meta.lastAttemptAt)}）` : ''}
        </div>
      ) : null}
      {notice ? (
        <div className="ta-notice ta-notice--info" style={{ marginTop: 8 }} data-testid={`${prefix}-catalog-notice`}>
          {notice}
        </div>
      ) : null}
    </section>
  );
}

export default AiCatalogMaintenance;
