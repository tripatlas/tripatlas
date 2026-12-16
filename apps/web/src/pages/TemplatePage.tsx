/** 生成行程页 Web 兼容包装：共享页面只通过注入的 OnlineServices 访问计划与 AI/MCP 接口。 */
import { TemplatePage as SharedTemplatePage } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 生成行程页。 */
export function TemplatePage(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedTemplatePage />
    </WebOnlineServices>
  );
}

export default TemplatePage;
