/** 平台 MCP 配置面板 Web 兼容包装：共享组件只通过注入的 OnlineServices 访问管理接口。 */
import { AdminMcpSettings as SharedAdminMcpSettings } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 平台 MCP 配置面板。 */
export function AdminMcpSettings(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAdminMcpSettings />
    </WebOnlineServices>
  );
}

export default AdminMcpSettings;
