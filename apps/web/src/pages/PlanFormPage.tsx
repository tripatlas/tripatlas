import {
  PlanFormPage as SharedPlanFormPage,
} from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** Web 包装：为共享页面注入在线服务。 */
export function PlanFormPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedPlanFormPage />
    </WebOnlineServices>
  );
}

export default PlanFormPage;
