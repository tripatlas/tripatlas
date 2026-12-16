/** 记账 Tab Web 兼容包装：共享页面只通过注入的 OnlineServices 访问账单与行程接口。 */
import { ExpenseTab as SharedExpenseTab, type ExpenseTabProps } from '@tripatlas/ui/online';
import { WebOnlineServices } from '../services/onlineServices';

export type { ExpenseTabProps };

/** 记账 Tab。 */
export function ExpenseTab(props: ExpenseTabProps): JSX.Element {
  return (
    <WebOnlineServices>
      <SharedExpenseTab {...props} />
    </WebOnlineServices>
  );
}

export default ExpenseTab;
