/** 导入页 Web 兼容包装：共享页面只通过注入的 OnlineServices 访问计划与草稿。 */
import { ImportPage as SharedImportPage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 导入页。 */
export function ImportPage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedImportPage />
    </WebOnlineServices>
  );
}

export default ImportPage;
