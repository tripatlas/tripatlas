import { PlanProfilePage as SharedPlanProfilePage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** Web 包装：为共享页面注入在线服务。 */
export function PlanProfilePage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedPlanProfilePage />
    </WebOnlineServices>
  );
}

export default PlanProfilePage;
