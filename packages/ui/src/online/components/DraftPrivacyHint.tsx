/**
 * 草稿可见范围与跨设备同步提示。
 * ---------------------------------------------------------------
 * - 草稿只属于作者本人，不展示给其他协作者；唯一对外出口是采纳后生成的正式版本；
 * - 在线端（未注入本地同步端口）草稿保存在账号服务端，随账号在其他设备可见；
 * - 本地空间只有在当前空间已绑定账号计划库（或该计划属于账号的共享副本）且登录凭证
 *   有效时，才通过私有草稿通道同步到同账号的其他设备，否则仅保存在本机；
 * - 文案只描述可见范围，不承诺端到端加密：草稿内容在服务端为明文存储。
 */
import { useEffect, useState } from 'react';

import type { SyncChangeEvent } from '@tripatlas/core';

import { useOnlineServices } from '../services.js';

/** 草稿同步范围：随账号跨设备同步，或只保留在当前设备。 */
export type DraftSyncScope = 'account' | 'local';

/** 提示文案。 */
export const DRAFT_SYNC_HINT_COPY: Record<DraftSyncScope, string> = {
  account: '仅自己可见 · 会同步到你的其他设备',
  local: '仅保存在本机',
};

/** 空间紧凑时（草稿页头一行元信息）使用的短文案。 */
export const DRAFT_SYNC_HINT_SHORT: Record<DraftSyncScope, string> = {
  account: '仅自己可见',
  local: '仅保存在本机',
};

/** 草稿同步提示属性。 */
export interface DraftPrivacyHintProps {
  /** 当前计划 ID；用于判断该计划是否属于已绑定的账号计划库或共享副本。 */
  planId?: string;
  /** 追加的样式类。 */
  className?: string;
  /** 是否使用适合页头一行的短文案（完整说明仍保留在 title 中）。 */
  compact?: boolean;
}

/** 草稿可见范围与同步状态提示。 */
export function DraftPrivacyHint({ planId, className, compact = false }: DraftPrivacyHintProps): JSX.Element {
  const services = useOnlineServices();
  const sync = services.sync;
  const [scope, setScope] = useState<DraftSyncScope>(sync ? 'local' : 'account');

  useEffect(() => {
    if (!sync) {
      setScope('account');
      return undefined;
    }
    let active = true;
    const refresh = async (): Promise<void> => {
      try {
        const [status, connection] = await Promise.all([sync.readStatus(), sync.readConnection()]);
        const planSynced =
          status.binding === 'bound' ||
          (planId !== undefined && (status.sharedPlanIds ?? []).includes(planId));
        const credentialActive = connection.phase === 'connected_signed_in' && !connection.requiresRelogin;
        if (active) setScope(planSynced && credentialActive ? 'account' : 'local');
      } catch {
        if (active) setScope('local');
      }
    };
    void refresh();
    const unsubscribe = sync.subscribe((event: SyncChangeEvent) => {
      if (
        event.type === 'connection' ||
        event.type === 'status' ||
        event.type === 'binding' ||
        event.type === 'data-changed' ||
        event.type === 'maintenance'
      ) {
        void refresh();
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [sync, planId]);

  const classes = className
    ? `ta-draft-privacy ta-small ta-muted ${className}`
    : 'ta-draft-privacy ta-small ta-muted';
  return (
    <span
      className={classes}
      data-testid="draft-privacy-hint"
      data-sync-scope={scope}
      title="草稿不展示给其他协作者；应用到当前行程前只有你自己可见。草稿内容在服务端为明文存储。"
    >
      <span className="ta-draft-privacy__text">
        {(compact ? DRAFT_SYNC_HINT_SHORT : DRAFT_SYNC_HINT_COPY)[scope]}
      </span>
    </span>
  );
}
