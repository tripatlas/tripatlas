/** 计划详情页 Web 兼容包装：共享页面只通过注入的 OnlineServices 访问计划、行程、分享与账单接口。 */
import { PlanDetailPage as SharedPlanDetailPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 计划详情页。 */
export function PlanDetailPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedPlanDetailPage />
    </WebOnlineServices>
  );
}

export default PlanDetailPage;
