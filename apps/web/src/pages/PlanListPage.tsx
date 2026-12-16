import { PlanListPage as SharedPlanListPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** Web 包装：为共享页面注入在线服务。 */
export function PlanListPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedPlanListPage />
    </WebOnlineServices>
  );
}

export default PlanListPage;
