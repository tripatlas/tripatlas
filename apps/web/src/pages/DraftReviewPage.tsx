/** 草稿评审页 Web 兼容包装：共享页面只通过注入的 OnlineServices 访问草稿与版本。 */
import { DraftReviewPage as SharedDraftReviewPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 草稿评审页。 */
export function DraftReviewPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedDraftReviewPage />
    </WebOnlineServices>
  );
}

export default DraftReviewPage;
