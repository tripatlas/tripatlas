import { McpAccessCard as SharedMcpAccessCard } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

/** 个人 MCP 连接卡片（Web 包装，自带服务注入）。 */
export function McpAccessCard(): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedMcpAccessCard />
    </WebOnlineServices>
  );
}
