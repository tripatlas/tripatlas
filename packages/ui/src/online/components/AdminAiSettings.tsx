/**
 * 平台管理 · AI 配置（仅超级管理员可见，由 AdminPage 的 Tab 挂载）。
 *
 * 支持多组平台配置，同一时间最多启用一组；每日次数与并发上限为全局设置。
 * Key 加密保存且只写不读；所有保存 / 测试 / 启停 / 删除动作由服务端写审计，审计不包含 Key。
 */
import Paper from '@mui/material/Paper';
import { useOnlineServices } from '../services.js';
import { AiConfigProfiles } from './AiConfigProfiles.js';

/** 平台 AI 配置面板。 */
export function AdminAiSettings(): JSX.Element {
  const services = useOnlineServices();
  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="admin-ai-settings">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <div style={{ fontWeight: 700 }}>平台全局 AI</div>
        <span className="ta-muted ta-small">
          平台 Key 只用于「平台内生成」，加密保存，不会下发到浏览器。普通用户看不到模型名称。配置变更会记录审计日志。
        </span>
      </div>
      <AiConfigProfiles
        scope="platform"
        testIdPrefix="admin-ai"
        adapter={{
          list: () => services.admin.getAiConfigs(),
          create: (input) => services.admin.createAiConfig(input),
          update: (id, input) => services.admin.updateAiConfig(id, input),
          remove: (id) => services.admin.deleteAiConfig(id),
          enable: (id) => services.admin.enableAiConfig(id),
          disable: (id) => services.admin.disableAiConfig(id),
          test: (input) => services.admin.testAiConfig(input),
          listModels: (input) => services.admin.listAiModels(input),
          getSettings: () => services.admin.getAiSettings(),
          saveSettings: (input) => services.admin.saveAiSettings(input),
          ...(services.ai.getAiCatalog ? { getCatalog: () => services.ai.getAiCatalog!() } : {}),
          ...(services.admin.refreshAiCatalog
            ? { refreshCatalog: () => services.admin.refreshAiCatalog!() }
            : {}),
          ...(services.admin.saveAiCatalogAutoRefresh
            ? {
                saveCatalogAutoRefresh: (input) => services.admin.saveAiCatalogAutoRefresh!(input),
              }
            : {}),
        }}
      />
    </Paper>
  );
}

export default AdminAiSettings;
