/**
 * 行程版本切换器。
 * ---------------------------------------------------------------
 * 导入 / 手改 / 回退 / 采纳 AI 草稿都会产生**新版本**（旧版本保留可回看），
 * 因此详情页顶部必须提供版本切换入口。
 *
 * 【只看编号版本】下拉只列出编号版本；自动暂存的内容是未封存快照（不占版本号），
 * 当前内容为快照时显示「当前内容（未封存）」占位，不把就旧版本误标为当前。
 *
 * 【查看 ≠ 生效】下拉只改「看哪一版」，不动真源；
 * 要让某一版重新生效，走旁边的「设为当前」——它落一个**新版本**
 * （`source = 'restore'`，`note = 回退自 vN`），而不是原地回退。
 */

import type { ItineraryVersionSummary } from '../types/domain.js';

/** 版本切换器属性。 */
export interface VersionSwitcherProps {
  /** 全部版本摘要（按版本号倒序）。 */
  versions: ItineraryVersionSummary[];
  /** 当前查看的版本 id。 */
  currentVersionId: string | null;
  /** 当前生效的版本 id（版本号最大那条）。 */
  activeVersionId?: string | null;
  /** 切换回调（只改查看视角）。 */
  onChange: (versionId: string) => void;
  /** 「设为当前」回调；不传 = 不显示该入口（无权限时）。 */
  onRestore?: () => void;
  /** 正在落回退版本。 */
  restoring?: boolean;
  /** 禁用。 */
  disabled?: boolean;
}

/** 版本来源文案（用户看到的词，不用内部枚举名）。 */
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  import: '导入',
  manual: '手改',
  ai: 'AI 改',
  restore: '回退',
};

/**
 * 版本下拉 / 菜单里的单行文案（「v2 · 回退自 v1 · 当前」）。
 *
 * @param version 版本摘要
 * @param isActive 是否为当前生效版本
 */
export function versionOptionLabel(
  version: Pick<ItineraryVersionSummary, 'version_no' | 'source' | 'note'>,
  isActive: boolean,
): string {
  // 备注优先（「回退自 v3」比「回退」信息量大），但只接受**短备注**：
  // 导入会把预检结论整段写进 note，直接铺进菜单会撑爆一行。
  const label = SOURCE_LABELS[version.source] ?? version.source;
  const note = version.note?.trim() ?? '';
  const detail = note.length > 0 && note.length <= 16 ? note : label;
  return `v${version.version_no} · ${detail}${isActive ? ' · 当前' : ''}`;
}

/** 版本切换器。 */
export function VersionSwitcher({
  versions,
  currentVersionId,
  activeVersionId = null,
  onChange,
  onRestore,
  restoring = false,
  disabled = false,
}: VersionSwitcherProps): JSX.Element {
  if (versions.length === 0) {
    return <span className="ta-muted ta-small">暂无版本</span>;
  }
  const current = versions.find((item) => item.id === currentVersionId) ?? null;
  const viewingHistory = Boolean(current && activeVersionId && current.id !== activeVersionId);
  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span className="ta-muted ta-small">版本</span>
        <select
          value={current?.id ?? ''}
          disabled={disabled}
          onChange={(event) => {
            if (event.target.value !== '') onChange(event.target.value);
          }}
          data-testid="version-switcher"
          style={{
            border: '1px solid var(--line)',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--card)',
            color: 'var(--ink)',
            padding: '4px 8px',
            fontSize: 12.5,
            fontFamily: 'inherit',
          }}
        >
          {current ? null : (
            <option value="" disabled>
              当前内容（未封存）
            </option>
          )}
          {versions.map((version) => (
            <option key={version.id} value={version.id} data-source={version.source}>
              {versionOptionLabel(version, version.id === activeVersionId)}
            </option>
          ))}
        </select>
      </label>
      {viewingHistory && onRestore ? (
        <button
          type="button"
          onClick={onRestore}
          disabled={restoring}
          data-testid="version-restore"
          title={`把 v${current?.version_no ?? ''} 的内容设为当前（会产生一个新版本）`}
          style={{
            border: '1px solid var(--accent-line)',
            borderRadius: 999,
            background: restoring ? 'var(--soft)' : 'var(--card)',
            color: 'var(--accent)',
            padding: '4px 10px',
            fontSize: 12,
            fontWeight: 600,
            cursor: restoring ? 'default' : 'pointer',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          }}
        >
          {restoring ? '处理中…' : '设为当前'}
        </button>
      ) : null}
    </div>
  );
}

export default VersionSwitcher;
