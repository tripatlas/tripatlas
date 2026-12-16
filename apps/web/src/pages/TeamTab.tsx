/** 团队 Tab Web 兼容包装：共享页面只通过注入的 OnlineServices 访问成员与分享接口。 */
import { TeamTab as SharedTeamTab, type TeamTabProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { TeamTabProps };

/** 团队 Tab。 */
export function TeamTab(props: TeamTabProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedTeamTab {...props} />
    </WebOnlineServices>
  );
}

export default TeamTab;
