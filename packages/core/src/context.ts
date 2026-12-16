export type PlatformRole = 'user' | 'super_admin';

/**
 * 用例调用者上下文。
 * - 本地模式：当前工作空间的隐式成员（无账号、无远程身份）。
 * - 在线模式：认证后的用户；计划级角色由适配器在进入具体计划用例时解析后传入。
 * 同一套用例只认这个上下文，权限策略不散落到页面或路由。
 */
export type ActorContext =
  | {
      readonly kind: 'local';
      readonly workspaceId: string;
      readonly memberId: string;
    }
  | {
      readonly kind: 'remote';
      readonly userId: string;
      readonly platformRole: PlatformRole;
    };
