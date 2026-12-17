import { describe, expect, it } from 'vitest';

import {
  buildSyncBindConfirmationCopy,
  buildSyncRemoveLocalCopyConfirmationCopy,
  buildSyncUnbindConfirmationCopy,
  formatSyncByteSize,
  SYNC_BIND_CONFIRM_CANCEL_NOTE,
  SYNC_DEVICE_REVOKED_NOTE,
  SYNC_LOCAL_DELETE_CONFIRMATION_NOTE,
  SYNC_LOGIN_NOTE,
  SYNC_LOGOUT_NOTE,
  SYNC_OFFLINE_UNBIND_NOTE,
  SYNC_PURGE_CONFIRMATION_POINTS,
  SYNC_REBIND_OTHER_ACCOUNT_WARNING,
  SYNC_SWITCH_ACCOUNT_NOTE,
  SYNC_TERMS,
} from '../../src/sync/userCopy';

describe('同步用户文案与术语', () => {
  it('术语区分空间级“绑定”与计划级“入同步库 / 已同步计划”', () => {
    const bind = SYNC_TERMS.find((item) => item.id === 'bind');
    const plan = SYNC_TERMS.find((item) => item.id === 'syncLibraryPlan');
    expect(bind?.term).toContain('绑定');
    expect(`${bind?.term ?? ''} ${bind?.summary ?? ''}`).toContain('空间级');
    expect(plan?.term).toContain('入同步库');
    expect(plan?.term).toContain('已同步计划');
    expect(`${plan?.term ?? ''} ${plan?.summary ?? ''}`).toContain('计划级');
    expect(plan?.summary).toContain('账号计划库');
    expect(plan?.summary).toContain('协作者');
    expect(SYNC_TERMS.map((item) => item.id)).toContain('removeLocalCopy');
    expect(SYNC_TERMS.map((item) => item.id)).toContain('unbind');
  });

  it('登录文案说明不上传、不下载、不改变本地空间', () => {
    expect(SYNC_LOGIN_NOTE).toContain('登录');
    expect(SYNC_LOGIN_NOTE).toContain('不会上传');
    expect(SYNC_LOGIN_NOTE).toContain('下载');
    expect(SYNC_LOGIN_NOTE).toContain('合并此空间并开启同步');
  });

  it('绑定确认文案完整覆盖上传范围、明文无 E2EE、下载全部、合并规则、体积与配额', () => {
    const copy = buildSyncBindConfirmationCopy();
    expect(copy.title).toBe('合并此空间并开启同步');
    expect(copy.confirmLabel).toContain('确认合并并开启同步');
    const text = copy.points.map((point) => point.text).join('\n');
    for (const keyword of [
      '上传整个本地空间',
      '明文',
      '端到端加密',
      'E2EE',
      '下载账号计划库中的全部可同步计划',
      '按计划 ID 取并集',
      '同名但 ID 不同',
      '保留两份',
      '缺失不等于删除',
      '并发修改',
      '候选',
      '预计上传',
      '配额',
    ]) {
      expect(text, `缺少确认要点：${keyword}`).toContain(keyword);
    }
    expect(copy.points.map((point) => point.id)).toContain('explicit_confirmation');
    expect(SYNC_BIND_CONFIRM_CANCEL_NOTE).toContain('取消');
  });

  it('绑定确认文案在提供体积与配额时展示格式化数值', () => {
    const copy = buildSyncBindConfirmationCopy({
      estimatedBytes: 3 * 1024 * 1024,
      quotaBytes: 2 * 1024 * 1024 * 1024,
    });
    const quotaPoint = copy.points.find((point) => point.id === 'quota');
    expect(quotaPoint?.text).toContain('3.0 MiB');
    expect(quotaPoint?.text).toContain('2.0 GiB');
    expect(formatSyncByteSize(512)).toBe('512 B');
    expect(formatSyncByteSize(1536)).toBe('1.5 KiB');
    expect(formatSyncByteSize(150 * 1024 * 1024)).toBe('150 MiB');
    expect(formatSyncByteSize(-1)).toBe('未知');
    expect(formatSyncByteSize(Number.NaN)).toBe('未知');
  });

  it('退出登录说明设备凭证恢复方式以及切换账号时发件箱不会被误用', () => {
    expect(SYNC_LOGOUT_NOTE).toContain('设备凭证');
    expect(SYNC_LOGOUT_NOTE).toContain('同一账号重新登录');
    expect(SYNC_LOGOUT_NOTE).toContain('未发送的修改');
    expect(SYNC_LOGOUT_NOTE).toContain('切换账号');
    expect(SYNC_SWITCH_ACCOUNT_NOTE).toContain('不会使用新账号凭证');
    expect(SYNC_DEVICE_REVOKED_NOTE).toContain('不会被自动删除');
    expect(SYNC_DEVICE_REVOKED_NOTE).toContain('同一账号重新登录');
    expect(SYNC_DEVICE_REVOKED_NOTE).toContain('移除本机副本');
  });

  it('解绑确认区分本地数据、远端计划库，并在离线时说明未发送修改的去向', () => {
    const online = buildSyncUnbindConfirmationCopy({ online: true });
    const offline = buildSyncUnbindConfirmationCopy({ online: false });
    const onlineText = online.points.join('\n');
    expect(onlineText).toContain('本地数据保留');
    expect(onlineText).toContain('远端账号计划库');
    expect(onlineText).toContain('不会被删除');
    expect(onlineText).toContain('移除本机副本');
    expect(onlineText).not.toContain(SYNC_OFFLINE_UNBIND_NOTE);
    expect(offline.points).toContain(SYNC_OFFLINE_UNBIND_NOTE);
    expect(SYNC_OFFLINE_UNBIND_NOTE).toContain('尚未发送');
    expect(SYNC_OFFLINE_UNBIND_NOTE).toContain('不会自动上传');
    expect(SYNC_OFFLINE_UNBIND_NOTE).toContain('独立空间');
  });

  it('设备撤销不自动抹除本机，重新绑定其他账号有整空间上传警告', () => {
    expect(SYNC_DEVICE_REVOKED_NOTE).toContain('本地副本');
    expect(SYNC_REBIND_OTHER_ACCOUNT_WARNING).toContain('整个本地空间');
    expect(SYNC_REBIND_OTHER_ACCOUNT_WARNING).toContain('新账号');
    expect(SYNC_LOCAL_DELETE_CONFIRMATION_NOTE).toContain('不会删除账号计划库');
  });

  it('移除本机副本与彻底删除文案写明作用范围与例外', () => {
    const removeLocal = buildSyncRemoveLocalCopyConfirmationCopy();
    const removeText = removeLocal.points.join('\n');
    expect(removeText).toContain('账号计划库中的计划不会被删除');
    expect(removeText).toContain('其他设备不受影响');
    expect(removeText).toContain('备份');

    const purgeText = SYNC_PURGE_CONFIRMATION_POINTS.join('\n');
    expect(purgeText).toContain('首版彻底删除仅指整计划在线清除');
    expect(purgeText).toContain('离线设备');
    expect(purgeText).toContain('已解绑设备');
    expect(purgeText).toContain('已导出的文件');
    expect(purgeText).toContain('历史备份');
    expect(purgeText).toContain('不可撤销');
    expect(purgeText).toContain('不会随绑定、退出登录、备份恢复或时间过期自动发生');
  });
});
