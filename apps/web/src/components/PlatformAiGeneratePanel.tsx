/** 平台内 AI 生成面板 Web 兼容包装：共享组件只通过注入的 OnlineServices 访问平台 AI 接口。 */
import {
  PlatformAiGeneratePanel as SharedPlatformAiGeneratePanel,
  type PlatformAiGeneratePanelProps,
} from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { PlatformAiGeneratePanelProps };

/** 平台内 AI 生成面板。 */
export function PlatformAiGeneratePanel(props: PlatformAiGeneratePanelProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedPlatformAiGeneratePanel {...props} />
    </WebOnlineServices>
  );
}

export default PlatformAiGeneratePanel;
