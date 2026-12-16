/** AI 抽屉 Web 兼容包装：共享组件只通过注入的 OnlineServices 访问平台 AI、分享与 MCP 接口。 */
import { AiDrawer as SharedAiDrawer, type AiDrawerProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { AiDrawerProps };

/** AI 抽屉。 */
export function AiDrawer(props: AiDrawerProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedAiDrawer {...props} />
    </WebOnlineServices>
  );
}

export default AiDrawer;
