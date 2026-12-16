/** 票据管理对话框 Web 兼容包装：共享组件只通过注入的 OnlineServices 读写票据。 */
import { ReceiptDialog as SharedReceiptDialog, type ReceiptDialogProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { ReceiptDialogProps };

/** 票据管理对话框。 */
export function ReceiptDialog(props: ReceiptDialogProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedReceiptDialog {...props} />
    </WebOnlineServices>
  );
}

export default ReceiptDialog;
