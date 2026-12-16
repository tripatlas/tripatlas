/** 待审草稿提示条 Web 兼容包装：共享组件只通过注入的 OnlineServices 读取草稿。 */
import { PendingDrafts as SharedPendingDrafts, type PendingDraftsProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { PendingDraftsProps };

/** 待审草稿提示条。 */
export function PendingDrafts(props: PendingDraftsProps): JSX.Element | null {
  return (
    <WebOnlineServices>
      <SharedPendingDrafts {...props} />
    </WebOnlineServices>
  );
}
