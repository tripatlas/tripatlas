/** 分享页 Web 兼容包装：共享页面只通过注入的 `OnlineServices` 访问公开分享。 */
import { SharePage as SharedSharePage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 分享页。 */
export function SharePage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedSharePage />
    </WebOnlineServices>
  );
}

export default SharePage;
