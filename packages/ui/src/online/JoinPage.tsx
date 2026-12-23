/**
 * 注册邀请落地页（`/join/:token`）：打开即进入注册表单并预填邀请 token。
 *
 * 是否允许注册、是否需要邮箱验证与邀请资格由服务端注册策略与公开邀请信息校验决定；
 * 页面只负责展示状态，不自行放行。
 */
import { useParams } from 'react-router-dom';
import { LoginPage } from './LoginPage.js';

/** 注册邀请落地页。 */
export function JoinPage(): JSX.Element {
  const params = useParams<{ token?: string }>();
  return <LoginPage initialTab="register" initialInviteToken={params.token ?? ''} />;
}

export default JoinPage;
