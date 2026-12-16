import { AccountPage as SharedAccountPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 个人管理页（Web 包装）。 */
export function AccountPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAccountPage />
    </WebOnlineServices>
  );
}

export default AccountPage;
