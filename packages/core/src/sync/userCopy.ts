/**
 * 同步用户文案与术语（两端共享，不依赖 React / MUI）。
 *
 * 区分空间级“绑定”与计划级“入同步库 / 已同步计划”，并把登录、退出、解绑、
 * 移除本机副本、彻底删除、设备撤销、离线解绑的语义集中在一处，避免两端出现分歧。
 */

export interface SyncTerm {
  readonly id: string;
  readonly term: string;
  readonly summary: string;
}

export const SYNC_TERMS: readonly SyncTerm[] = [
  {
    id: 'localSpace',
    term: '本地空间',
    summary: '保存在本机的一整套计划数据与同步元数据；同一时间最多绑定一个账号计划库。',
  },
  {
    id: 'bind',
    term: '绑定（空间级）',
    summary: '把一个本地空间与账号计划库建立同步关系。只有显式确认“合并此空间并开启同步”才会绑定，登录本身不会绑定，也不会上传或下载。',
  },
  {
    id: 'syncLibraryPlan',
    term: '入同步库 / 已同步计划（计划级）',
    summary: '符合“仅本人可同步计划”条件的计划进入账号计划库后称为已同步计划；绑定后它在本机是离线副本，在 Web 与各设备间同步。含账号协作者或公开分享的存量计划不进入同步库。',
  },
  {
    id: 'onlineOnlyPlan',
    term: '在线专用计划',
    summary: '未进入同步库、保留现有在线协作与公开分享行为的账号计划，不随本地空间同步。',
  },
  {
    id: 'localCopy',
    term: '本机副本',
    summary: '已同步计划保存在本机的数据副本；可以独立于账号计划库被“移除本机副本”，该操作不影响账号计划库与其他设备。',
  },
  {
    id: 'deviceCredential',
    term: '设备凭证',
    summary: '本机用于同步的高熵凭证，与 Web 登录会话分离；退出登录会撤销并删除本机设备凭证，同账号重新登录可恢复同步。',
  },
  {
    id: 'logout',
    term: '退出登录',
    summary: '只暂停同步并撤销、删除本机设备凭证；本地数据、绑定关系、游标、冲突与待发修改都保留，重新登录同一账号后可继续同步。',
  },
  {
    id: 'unbind',
    term: '解除绑定',
    summary: '清除本机的绑定关系、游标、快照、冲突、已应用回执与待发操作，本地数据保留为独立空间，远端账号计划库不受影响。',
  },
  {
    id: 'removeLocalCopy',
    term: '移除本机副本',
    summary: '仅清除本机上的计划数据与同步元数据，不删除账号计划库中的计划，也不影响其他设备；需要用户单独确认。',
  },
  {
    id: 'purge',
    term: '彻底删除（整计划在线清除）',
    summary: '首版彻底删除仅指由 owner 在线二次确认的整计划清除；本机普通删除只进入回收站。离线设备与已解绑设备上的本地数据、用户已导出的文件、历史备份中的副本不会因此消失。',
  },
];

export const SYNC_LOGIN_NOTE =
  '登录不会上传、下载或改变本地空间，也不会自动开启同步；只有显式确认“合并此空间并开启同步”才会建立绑定。';

export const SYNC_LOGOUT_NOTE =
  '退出登录只暂停同步：本机设备凭证会被撤销并清除，本地数据、绑定关系、冲突与未发送的修改仍保留。使用同一账号重新登录后会重新签发设备凭证并恢复同步；切换账号时不会用其他账号的凭证发送原账号的待发修改。';

export const SYNC_DEVICE_REVOKED_NOTE =
  '此设备已被撤销，同步已停止；本地副本、绑定关系与未发送的修改不会被自动删除。使用同一账号重新登录可恢复同步；如要清除本机数据，请另行使用“移除本机副本”。';

export const SYNC_SWITCH_ACCOUNT_NOTE =
  '切换账号会阻断同步：原账号的待发修改不会使用新账号凭证发送。原本地空间可在解除绑定后绑定到新账号，或先解除原绑定。';

export const SYNC_REBIND_OTHER_ACCOUNT_WARNING =
  '重新绑定到另一个账号会把整个本地空间（包括原账号的全部本地数据）上传给新账号，并成为新账号计划库的离线副本。请确认你拥有这些数据的上传与共享权限；如不希望上传，请先导出备份并移除本机副本。';

export const SYNC_OFFLINE_UNBIND_NOTE =
  '当前离线解除绑定会清除本机绑定关系、游标、快照、冲突与待发操作，本地数据保留为独立空间。尚未发送给账号计划库的修改不会自动上传，远端账号计划库将缺少这些修改；网络恢复后如需同步，需要重新绑定并重新预览合并。';

export const SYNC_BIND_CONFIRM_CANCEL_NOTE =
  '取消或关闭预览不会改变本地空间与账号计划库；确认前不会发布任何基线操作。';

export const SYNC_PURGE_CONFIRMATION_POINTS: readonly string[] = [
  '首版彻底删除仅指整计划在线清除：由计划所有者在线二次确认后，从账号计划库及本机中清除该计划，其他计划不受影响。',
  '清除不可撤销，账号计划库中的该计划及其同步日志、快照与冲突会被删除；清除后不能通过重新绑定、同步或旧操作恢复。',
  '离线设备、已解绑设备上的本地数据，用户已导出的文件，以及历史备份中的该计划副本不会随在线清除而消失，需要分别处理或删除。',
  '其他绑定设备在收到账号库重置通知后，会移除该计划的本机副本并隔离相关待发修改；其他计划的未发送修改仍会保留。',
  '普通删除只会进入回收站，不会触发彻底删除；彻底删除不会随绑定、退出登录、备份恢复或时间过期自动发生。',
];

export const SYNC_LOCAL_DELETE_CONFIRMATION_NOTE =
  '本地删除只影响当前设备，不会删除账号计划库或其他设备上的数据；如需清除账号计划库中的整计划，必须在线由所有者单独确认彻底删除。';

export interface SyncUnbindConfirmationCopy {
  readonly title: string;
  readonly points: readonly string[];
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

/** 解除绑定确认文案：区分保留本地数据与删除远端，分别确认。 */
export function buildSyncUnbindConfirmationCopy(options: { online: boolean }): SyncUnbindConfirmationCopy {
  const points = [
    '解除绑定后，本地数据保留为本机独立的本地空间，现有计划可继续离线使用。',
    '远端账号计划库及其中的计划不会被删除，其他已绑定设备也不受影响。',
    '本机的绑定关系、同步游标、快照、冲突缓存、已应用回执与待发操作会被清除。',
    '如需删除本机数据或远端计划，请分别使用“移除本机副本”和在线“彻底删除整计划”；它们是独立的确认操作。',
  ];
  if (!options.online) {
    points.push(SYNC_OFFLINE_UNBIND_NOTE);
  }
  return {
    title: '解除绑定？',
    points,
    confirmLabel: '解除绑定',
    cancelLabel: '取消',
  };
}

/** 移除本机副本确认文案：强调不影响账号计划库与其他设备。 */
export function buildSyncRemoveLocalCopyConfirmationCopy(): {
  title: string;
  points: readonly string[];
  confirmLabel: string;
  cancelLabel: string;
} {
  return {
    title: '移除本机副本？',
    points: [
      '仅删除本机上的计划数据与同步元数据，账号计划库中的计划不会被删除，其他设备不受影响。',
      '本机尚未发送的修改、冲突候选与草稿也会一并清除，无法恢复。',
      '如需保留数据，请先导出本地备份；重新绑定后可再次从账号计划库下载计划。',
      '设备被撤销或账号被封禁不会自动执行此操作，必须由你明确确认。',
    ],
    confirmLabel: '移除本机副本',
    cancelLabel: '取消',
  };
}

export interface SyncBindConfirmationPoint {
  readonly id: string;
  readonly text: string;
}

export interface SyncBindConfirmationCopy {
  readonly title: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly points: readonly SyncBindConfirmationPoint[];
}

/** 把字节数格式化为便于阅读的体积文本。 */
export function formatSyncByteSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return `${rounded} ${units[unitIndex]}`;
}

/**
 * 绑定确认文案：确认“合并此空间并开启同步”前必须完整展示合并规则、明文与配额。
 */
export function buildSyncBindConfirmationCopy(
  input: { estimatedBytes?: number | null; quotaBytes?: number | null } = {},
): SyncBindConfirmationCopy {
  const sizeText =
    typeof input.estimatedBytes === 'number' && Number.isFinite(input.estimatedBytes)
      ? `预计上传约 ${formatSyncByteSize(input.estimatedBytes)}`
      : '确认页会显示预计上传体积';
  const quotaText =
    typeof input.quotaBytes === 'number' && Number.isFinite(input.quotaBytes)
      ? `当前账号库配额 ${formatSyncByteSize(input.quotaBytes)}`
      : '账号库配额以服务端返回为准';
  return {
    title: '合并此空间并开启同步',
    confirmLabel: '确认合并并开启同步',
    cancelLabel: '暂不绑定',
    points: [
      {
        id: 'upload_all',
        text: '将上传整个本地空间：全部计划、成员、行程版本、账单、票据与附件元数据，并建立本机与账号计划库的同步关系。',
      },
      {
        id: 'plaintext',
        text: '服务端需要读取明文数据以支撑 Web 与分享；账号计划库及其备份对服务端管理员以明文可读，首版不提供端到端加密（E2EE）。',
      },
      {
        id: 'download_all',
        text: '将下载账号计划库中的全部可同步计划，账号计划库会成为本机的完整离线副本；Web、已绑定设备与新手机围绕同一账号库同步。',
      },
      {
        id: 'merge_by_id',
        text: '首次合并按计划 ID 取并集：本地独有的计划上传，账号库独有的计划下载，相同 ID 的计划按合并规则处理。',
      },
      {
        id: 'same_name_kept',
        text: '同名但 ID 不同的计划会保留两份，不按名称匹配；任何一端缺失某个计划都不会导致另一端删除它，缺失不等于删除。',
      },
      {
        id: 'conflict_candidates',
        text: '并发修改会保留全部候选，不自动覆盖；需要在冲突列表中显式选择要保留的内容，冲突未解决前不会丢失任何候选。',
      },
      {
        id: 'quota',
        text: `${sizeText}，${quotaText}；超出配额或未满足资格的计划不会开始绑定。`,
      },
      {
        id: 'explicit_confirmation',
        text: '只有点击“确认合并并开启同步”后才开始绑定与上传；此前登录只显示连接状态，取消预览不会改变本地空间或账号计划库。',
      },
    ],
  };
}
