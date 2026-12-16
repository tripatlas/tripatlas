import { AdminPlanDetailPage as SharedAdminPlanDetailPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 平台计划只读详情页（Web 包装）。 */
export function AdminPlanDetailPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAdminPlanDetailPage />
    </WebOnlineServices>
  );
}

export default AdminPlanDetailPage;
