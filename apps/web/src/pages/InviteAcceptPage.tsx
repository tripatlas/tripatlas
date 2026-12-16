import {
  InviteAcceptPage as SharedInviteAcceptPage,
} from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** Web 包装：为共享页面注入在线服务。 */
export function InviteAcceptPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedInviteAcceptPage />
    </WebOnlineServices>
  );
}

export default InviteAcceptPage;
