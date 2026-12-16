/** 平台 AI 配置面板 Web 兼容包装：共享组件只通过注入的 OnlineServices 访问管理接口。 */
import { AdminAiSettings as SharedAdminAiSettings } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 平台 AI 配置面板。 */
export function AdminAiSettings(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAdminAiSettings />
    </WebOnlineServices>
  );
}

export default AdminAiSettings;
