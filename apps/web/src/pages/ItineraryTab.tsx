/** 行程 Tab Web 兼容包装：共享页面只通过注入的 OnlineServices 访问版本、账单与草稿接口。 */
import { ItineraryTab as SharedItineraryTab, type ItineraryTabProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { ItineraryTabProps };

/** 行程 Tab。 */
export function ItineraryTab(props: ItineraryTabProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedItineraryTab {...props} />
    </WebOnlineServices>
  );
}

export default ItineraryTab;
