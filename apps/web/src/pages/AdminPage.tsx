/** 平台管理页 Web 兼容包装：共享页面只通过注入的 OnlineServices 访问平台管理接口。 */
import { AdminPage as SharedAdminPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 平台管理页。 */
export function AdminPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAdminPage />
    </WebOnlineServices>
  );
}

export default AdminPage;
