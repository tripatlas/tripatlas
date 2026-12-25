/**
 * 全局同步变更提示。
 * ---------------------------------------------------------------
 * 同步收到远端变更（data-changed）时在页面底部安全区上方显示一条非阻断、可手动关闭的悬浮提示，
 * 不占文档流、不跨页常驻：普通同步完成提示自动消退，共享计划被移除等警告保留到手动关闭；
 * 错误与冲突仍由同步面板和冲突入口持续呈现。Web 端未注入 `sync` 端口时不渲染任何内容。
 */
import { useEffect, useRef, useState } from 'react';
import type { SyncChangeEvent } from '@tripatlas/core';
import { useOnlineServices } from '../services.js';
import { FloatingNotice, FloatingNotices, type FloatingTone } from './FloatingNotice.js';

export const SYNC_CHANGE_NOTICE_AUTO_HIDE_MS = 6_000;

interface SyncChangeNoticeState {
  readonly id: number;
  readonly tone: FloatingTone;
  readonly message: string;
}

type DataChangedEvent = Extract<SyncChangeEvent, { type: 'data-changed' }>;

function describeDataChanged(event: DataChangedEvent): { tone: FloatingTone; message: string } {
  const removedCount = event.removedPlanIds?.length ?? 0;
  if (removedCount > 0) {
    return {
      tone: 'warn',
      message: `同步完成：${removedCount} 个共享计划已从本机移除，页面已更新。`,
    };
  }
  if (event.reason === 'purge') {
    return { tone: 'warn', message: '同步完成：部分共享计划不可用，已从本机移除。' };
  }
  if (event.reason === 'bootstrap') {
    return { tone: 'success', message: '已完成同步，页面已更新。' };
  }
  const planCount = event.planIds.length;
  return {
    tone: 'success',
    message:
      planCount > 1
        ? `已收到 ${planCount} 个计划的最新同步内容，页面已更新。`
        : '已收到最新同步内容，页面已更新。',
  };
}

/** 订阅同步远端变更事件并展示全局悬浮提示。 */
export function SyncChangeNotice(): JSX.Element | null {
  const services = useOnlineServices();
  const sync = services.sync;
  const [notice, setNotice] = useState<SyncChangeNoticeState | null>(null);
  const nextId = useRef(0);

  useEffect(() => {
    if (!sync) return undefined;
    setNotice(null);
    return sync.subscribe((event) => {
      if (event.type !== 'data-changed' || event.reason === 'unbind') return;
      const { tone, message } = describeDataChanged(event);
      nextId.current += 1;
      setNotice({ id: nextId.current, tone, message });
    });
  }, [sync]);

  if (!sync) return null;
  return (
    <FloatingNotices testId="sync-change-notices">
      {notice ? (
        <FloatingNotice
          key={notice.id}
          open
          tone={notice.tone}
          autoHideMs={notice.tone === 'warn' ? 0 : SYNC_CHANGE_NOTICE_AUTO_HIDE_MS}
          onClose={() => setNotice(null)}
          closeLabel="关闭同步提示"
          closeTestId="sync-change-notice-close"
          testId="sync-change-notice"
        >
          {notice.message}
        </FloatingNotice>
      ) : null}
    </FloatingNotices>
  );
}

export default SyncChangeNotice;
