/**
 * 同步错误码 → 用户提示映射（两端共享，不依赖 React / MUI）。
 *
 * 细粒度同步错误码名称与 `@tripatlas/sync` 的 `SYNC_ERROR_CODES` 保持一致；
 * 本模块不直接导入同步内核，使 UI 只消费稳定的文案与处理策略。
 */

/** 同步内核细粒度错误码（与 `@tripatlas/sync` 的 `SYNC_ERROR_CODES` 一一对应）。 */
export type SharedSyncErrorCode =
  | 'PREVIEW_STALE'
  | 'BASELINE_REQUIRED'
  | 'CONFLICT'
  | 'CURSOR_AHEAD'
  | 'SNAPSHOT_REQUIRED'
  | 'DEVICE_REVOKED'
  | 'ACCOUNT_BANNED'
  | 'PLAN_PURGED'
  | 'LIBRARY_PURGED'
  | 'LIBRARY_EPOCH_CHANGED'
  | 'ORPHANED_BY_PURGE'
  | 'PLAN_BOUND_COMMAND_ONLY'
  | 'UNSUPPORTED_PROTOCOL_VERSION'
  | 'UNSUPPORTED_MERGE_RULES_VERSION'
  | 'CLIENT_VERSION_TOO_OLD'
  | 'INVALID_OP'
  | 'INVALID_REGISTER_PATH'
  | 'INVALID_REGISTER_VALUE'
  | 'DUPLICATE_WRITE'
  | 'UNSORTED_WRITES'
  | 'PAYLOAD_HASH_MISMATCH'
  | 'NON_SEQUENTIAL_REPLICA_SEQ'
  | 'LAMPORT_NOT_MONOTONIC'
  | 'ORIGIN_EQUIVOCATION'
  | 'OP_ID_REUSE'
  | 'INVALID_RESOLUTION'
  | 'UNKNOWN_RESOLVED_CANDIDATE'
  | 'RESOLUTION_NOT_COVERED'
  | 'CHOSEN_VALUE_MISMATCH'
  | 'OWNER_MEMBER_ID_COLLISION'
  | 'MISSING_LOCAL_OWNER'
  | 'MULTIPLE_LOCAL_OWNERS'
  | 'MISSING_REMOTE_OWNER'
  | 'INVALID_CAUSAL_CONTEXT';

/** 传输与协议层的通用错误/失败场景（HTTP 状态或网络错误）。 */
export type SyncTransportErrorCode =
  | 'SESSION_EXPIRED'
  | 'NETWORK_UNAVAILABLE'
  | 'TLS_ERROR'
  | 'SYNC_RESPONSE_TOO_LARGE'
  | 'INVALID_SERVER_URL'
  | 'REDIRECT_BLOCKED'
  | 'FORBIDDEN'
  | 'GONE'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'UNKNOWN';

export type SyncFailureCode = SharedSyncErrorCode | SyncTransportErrorCode;

/** 失败后的重试/恢复策略。 */
export type SyncErrorRetryPolicy =
  | 'none'
  | 'backoff'
  | 'reauth'
  | 'snapshot_repair'
  | 'refresh_preview'
  | 'conflict_repair';

export interface SyncErrorCopy {
  readonly code: SyncFailureCode;
  readonly title: string;
  readonly message: string;
  readonly action: string;
  readonly retry: SyncErrorRetryPolicy;
  /** 是否必须保留本地数据、绑定、冲突与发件箱。 */
  readonly preserveLocalData: boolean;
}

const define = (copy: SyncErrorCopy): SyncErrorCopy => copy;

/** 全部同步错误码的稳定用户文案与处理策略。 */
export const SYNC_ERROR_COPY: Readonly<Record<SyncFailureCode, SyncErrorCopy>> = {
  PREVIEW_STALE: define({
    code: 'PREVIEW_STALE',
    title: '绑定预览已过期',
    message: '本地空间或账号计划库在确认前发生了变化，本次确认未生效。',
    action: '重新开始绑定预览后再确认',
    retry: 'refresh_preview',
    preserveLocalData: true,
  }),
  BASELINE_REQUIRED: define({
    code: 'BASELINE_REQUIRED',
    title: '缺少修改基线',
    message: '已同步计划必须携带基线令牌才能修改，你的修改尚未提交。',
    action: '刷新最新数据后重新修改',
    retry: 'none',
    preserveLocalData: true,
  }),
  CONFLICT: define({
    code: 'CONFLICT',
    title: '存在并发修改',
    message: '其他端已经修改了同一项内容，形成并发冲突；本次写入没有覆盖对方，需要选择保留哪一份。',
    action: '查看冲突并选择要保留的内容',
    retry: 'conflict_repair',
    preserveLocalData: true,
  }),
  CURSOR_AHEAD: define({
    code: 'CURSOR_AHEAD',
    title: '同步进度超出服务端',
    message: '本地记录的同步位置超出服务端当前进度（可能恢复了旧备份），不能直接继续拉取。',
    action: '按账号计划库最新快照引导修复，本地未发送的修改会保留并继续重放',
    retry: 'snapshot_repair',
    preserveLocalData: true,
  }),
  SNAPSHOT_REQUIRED: define({
    code: 'SNAPSHOT_REQUIRED',
    title: '同步日志已压缩',
    message: '服务端已压缩较早的同步日志，本机游标无法逐条补齐；需要按最新快照引导后继续同步。',
    action: '按账号计划库快照引导，未发送的本地修改会保留并继续重放',
    retry: 'snapshot_repair',
    preserveLocalData: true,
  }),
  DEVICE_REVOKED: define({
    code: 'DEVICE_REVOKED',
    title: '此设备已被撤销',
    message: '本设备不能再与账号计划库同步，本地副本与未发送的修改仍保留在本机。',
    action: '使用同一账号重新登录可恢复同步，或选择“移除本机副本”',
    retry: 'reauth',
    preserveLocalData: true,
  }),
  ACCOUNT_BANNED: define({
    code: 'ACCOUNT_BANNED',
    title: '账号已被封禁',
    message: '当前账号无法继续同步，本地副本与未发送的修改仍保留在本机。',
    action: '联系管理员处理账号状态',
    retry: 'none',
    preserveLocalData: true,
  }),
  PLAN_PURGED: define({
    code: 'PLAN_PURGED',
    title: '计划已被彻底清除',
    message: '该计划已从账号计划库中彻底清除，本机只清理该计划作用域，其他计划不受影响。',
    action: '确认移除本机的该计划同步状态',
    retry: 'none',
    preserveLocalData: true,
  }),
  LIBRARY_PURGED: define({
    code: 'LIBRARY_PURGED',
    title: '账号计划库已被清除',
    message: '整个账号计划库已不存在，本机同步状态将被清除，本地数据不会自动删除。',
    action: '按未绑定的本地空间继续使用，或将其绑定到其他账号',
    retry: 'none',
    preserveLocalData: true,
  }),
  LIBRARY_EPOCH_CHANGED: define({
    code: 'LIBRARY_EPOCH_CHANGED',
    title: '账号计划库已重置',
    message: '账号计划库的同步代次已经变化，需要重新确认本地与账号库的合并方式。',
    action: '按账号库最新快照引导修复，本地领先的修改会保留并继续重放',
    retry: 'snapshot_repair',
    preserveLocalData: true,
  }),
  ORPHANED_BY_PURGE: define({
    code: 'ORPHANED_BY_PURGE',
    title: '对应内容已被彻底清除',
    message: '这条待发修改指向已被彻底清除的计划或内容，不能再次应用或复活；请将其隔离，不影响其他计划的同步。',
    action: '将该修改移入隔离区，不影响其他计划的同步',
    retry: 'none',
    preserveLocalData: true,
  }),
  PLAN_BOUND_COMMAND_ONLY: define({
    code: 'PLAN_BOUND_COMMAND_ONLY',
    title: '已同步计划不支持此操作',
    message: '该计划已进入同步库，此入口的直接写入已关闭，避免绕过同步记录。',
    action: '返回计划并使用已同步计划支持的操作方式',
    retry: 'none',
    preserveLocalData: true,
  }),
  UNSUPPORTED_PROTOCOL_VERSION: define({
    code: 'UNSUPPORTED_PROTOCOL_VERSION',
    title: '同步协议版本不兼容',
    message: '客户端与服务器使用的同步协议版本不一致。',
    action: '升级应用或服务端后重试',
    retry: 'none',
    preserveLocalData: true,
  }),
  UNSUPPORTED_MERGE_RULES_VERSION: define({
    code: 'UNSUPPORTED_MERGE_RULES_VERSION',
    title: '合并规则版本不兼容',
    message: '客户端与服务器使用的同步合并规则版本不一致。',
    action: '升级应用或服务端后重试',
    retry: 'none',
    preserveLocalData: true,
  }),
  CLIENT_VERSION_TOO_OLD: define({
    code: 'CLIENT_VERSION_TOO_OLD',
    title: '应用版本过低',
    message: '当前应用版本低于同步要求的最低版本。',
    action: '升级应用后再开启同步',
    retry: 'none',
    preserveLocalData: true,
  }),
  INVALID_OP: define({
    code: 'INVALID_OP',
    title: '同步操作格式无效',
    message: '这条同步操作不符合协议结构，无法被服务器接受。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  INVALID_REGISTER_PATH: define({
    code: 'INVALID_REGISTER_PATH',
    title: '同步数据路径无效',
    message: '操作写入了无法识别的数据项路径。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  INVALID_REGISTER_VALUE: define({
    code: 'INVALID_REGISTER_VALUE',
    title: '同步数据内容无效',
    message: '操作写入的数据内容不符合该项的格式要求。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  DUPLICATE_WRITE: define({
    code: 'DUPLICATE_WRITE',
    title: '同步操作包含重复数据项',
    message: '同一操作重复写入了同一个数据项。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  UNSORTED_WRITES: define({
    code: 'UNSORTED_WRITES',
    title: '同步操作顺序无效',
    message: '操作内的数据项没有按规定顺序排列。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  PAYLOAD_HASH_MISMATCH: define({
    code: 'PAYLOAD_HASH_MISMATCH',
    title: '同步操作校验失败',
    message: '操作内容的校验值与信封不一致，可能已损坏。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  NON_SEQUENTIAL_REPLICA_SEQ: define({
    code: 'NON_SEQUENTIAL_REPLICA_SEQ',
    title: '同步操作序号不连续',
    message: '设备的操作序号或依赖关系不连续，暂时不能应用。',
    action: '保留操作并等待依赖补齐；持续出现时报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  LAMPORT_NOT_MONOTONIC: define({
    code: 'LAMPORT_NOT_MONOTONIC',
    title: '同步操作逻辑时钟无效',
    message: '操作的逻辑时钟没有大于其依赖操作的时钟。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  ORIGIN_EQUIVOCATION: define({
    code: 'ORIGIN_EQUIVOCATION',
    title: '同步操作来源冲突',
    message: '同一设备序号被用于了内容不同的操作。',
    action: '停止该设备同步并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  OP_ID_REUSE: define({
    code: 'OP_ID_REUSE',
    title: '同步操作编号重复',
    message: '同一个操作编号被用于了不同来源或不同内容的操作。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  INVALID_RESOLUTION: define({
    code: 'INVALID_RESOLUTION',
    title: '冲突解决内容无效',
    message: '冲突解决操作的结构不符合要求。',
    action: '重新选择要保留的内容后再提交',
    retry: 'none',
    preserveLocalData: true,
  }),
  UNKNOWN_RESOLVED_CANDIDATE: define({
    code: 'UNKNOWN_RESOLVED_CANDIDATE',
    title: '冲突候选不存在',
    message: '冲突解决操作引用了不存在的候选修改。',
    action: '刷新冲突列表后重新选择',
    retry: 'none',
    preserveLocalData: true,
  }),
  RESOLUTION_NOT_COVERED: define({
    code: 'RESOLUTION_NOT_COVERED',
    title: '冲突解决依赖不完整',
    message: '冲突解决操作没有覆盖它要解决的全部候选。',
    action: '刷新冲突列表后重新选择',
    retry: 'none',
    preserveLocalData: true,
  }),
  CHOSEN_VALUE_MISMATCH: define({
    code: 'CHOSEN_VALUE_MISMATCH',
    title: '冲突解决选值与内容不一致',
    message: '选定的候选或显式填写的值与操作内容不一致。',
    action: '刷新冲突列表后重新选择',
    retry: 'none',
    preserveLocalData: true,
  }),
  OWNER_MEMBER_ID_COLLISION: define({
    code: 'OWNER_MEMBER_ID_COLLISION',
    title: '成员身份冲突',
    message: '合并时本地与服务端的成员身份无法安全对应。',
    action: '重新预览绑定并检查成员列表',
    retry: 'none',
    preserveLocalData: true,
  }),
  MISSING_LOCAL_OWNER: define({
    code: 'MISSING_LOCAL_OWNER',
    title: '本地计划缺少所有者成员',
    message: '本地计划没有处于 active 状态的所有者成员，无法安全合并。',
    action: '修复本地计划成员后重新预览',
    retry: 'none',
    preserveLocalData: true,
  }),
  MULTIPLE_LOCAL_OWNERS: define({
    code: 'MULTIPLE_LOCAL_OWNERS',
    title: '本地计划存在多个所有者成员',
    message: '本地计划存在多个处于 active 状态的所有者成员，无法安全合并。',
    action: '只保留一个所有者成员后重新预览',
    retry: 'none',
    preserveLocalData: true,
  }),
  MISSING_REMOTE_OWNER: define({
    code: 'MISSING_REMOTE_OWNER',
    title: '账号库计划缺少所有者成员',
    message: '账号计划库中的计划缺少可对应的所有者成员，无法完成合并。',
    action: '联系管理员检查账号计划库数据后重试',
    retry: 'none',
    preserveLocalData: true,
  }),
  INVALID_CAUSAL_CONTEXT: define({
    code: 'INVALID_CAUSAL_CONTEXT',
    title: '同步依赖记录无效',
    message: '操作的因果上下文结构不合法。',
    action: '将该操作移入隔离区并报告问题',
    retry: 'none',
    preserveLocalData: true,
  }),
  SESSION_EXPIRED: define({
    code: 'SESSION_EXPIRED',
    title: '登录已失效',
    message: '登录状态已失效，同步已暂停，本地数据与未发送的修改均已保留。',
    action: '重新登录后继续同步',
    retry: 'reauth',
    preserveLocalData: true,
  }),
  NETWORK_UNAVAILABLE: define({
    code: 'NETWORK_UNAVAILABLE',
    title: '网络不可用',
    message: '当前无法连接到服务器，修改仍保存在本机，稍后会自动重试。',
    action: '等待网络恢复或手动重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  TLS_ERROR: define({
    code: 'TLS_ERROR',
    title: '安全连接校验失败',
    message: '无法验证同步服务器的 HTTPS 证书，连接已中止，本地数据与未发送的修改均已保留。',
    action: '确认网络可信、系统时间正确并检查服务器证书后重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  SYNC_RESPONSE_TOO_LARGE: define({
    code: 'SYNC_RESPONSE_TOO_LARGE',
    title: '同步响应超过大小上限',
    message: '同步服务器返回的数据超过允许的大小上限，已停止接收，本地数据未受影响。',
    action: '稍后重试；持续出现时联系服务器管理员',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  INVALID_SERVER_URL: define({
    code: 'INVALID_SERVER_URL',
    title: '同步服务器地址无效',
    message:
      '同步服务器地址必须是有效的 HTTPS 地址，且不能包含账号或密码；仅本机调试显式开启时可使用回环 HTTP。本地数据未受影响。',
    action: '检查并改用 HTTPS 地址；本机调试请使用 HTTPS 代理或开启 localhost 调试开关',
    retry: 'none',
    preserveLocalData: true,
  }),
  REDIRECT_BLOCKED: define({
    code: 'REDIRECT_BLOCKED',
    title: '同步服务器重定向被拒绝',
    message:
      '同步服务器返回了重定向；为避免将登录凭证转发到其他地址，已拒绝跟随。本地数据未受影响。',
    action: '直接填写最终可用的 HTTPS 同步服务器地址',
    retry: 'none',
    preserveLocalData: true,
  }),
  FORBIDDEN: define({
    code: 'FORBIDDEN',
    title: '没有权限执行此操作',
    message: '服务器拒绝了本次请求，本地数据未受影响。',
    action: '确认账号与计划权限，稍后重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  GONE: define({
    code: 'GONE',
    title: '目标内容已不存在',
    message: '服务器上的目标内容已不存在，本地数据仍保留。',
    action: '刷新同步状态后重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  RATE_LIMITED: define({
    code: 'RATE_LIMITED',
    title: '请求过于频繁',
    message: '服务器暂时限制了请求频率，本地数据未受影响。',
    action: '稍后自动重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  SERVER_ERROR: define({
    code: 'SERVER_ERROR',
    title: '服务器暂时不可用',
    message: '服务器处理请求时出错，本地数据与未发送的修改均已保留。',
    action: '稍后自动重试',
    retry: 'backoff',
    preserveLocalData: true,
  }),
  UNKNOWN: define({
    code: 'UNKNOWN',
    title: '同步出现未知错误',
    message: '同步未能完成，本地数据与未发送的修改均已保留。',
    action: '稍后重试；持续失败时导出诊断信息',
    retry: 'backoff',
    preserveLocalData: true,
  }),
};

export interface SyncFailureInput {
  /** HTTP 状态码（若服务端已响应）。 */
  status?: number | null;
  /** 服务端或同步内核返回的错误码。 */
  code?: string | null;
  /** 是否因网络层失败而未拿到响应。 */
  network?: boolean;
}

const NETWORK_FAILURE: SyncErrorCopy = SYNC_ERROR_COPY.NETWORK_UNAVAILABLE;

/**
 * 把服务端错误码、HTTP 状态码或网络失败映射到稳定文案与客户端处理策略。
 *
 * 错误码优先于 HTTP 状态码（例如 `403 DEVICE_REVOKED` 不应退化为普通 `FORBIDDEN`）。
 */
export function resolveSyncFailureCopy(input: SyncFailureInput): SyncErrorCopy {
  if (input.code && Object.prototype.hasOwnProperty.call(SYNC_ERROR_COPY, input.code)) {
    return SYNC_ERROR_COPY[input.code as SyncFailureCode];
  }
  if (input.network) return NETWORK_FAILURE;
  switch (input.status ?? null) {
    case 401:
      return SYNC_ERROR_COPY.SESSION_EXPIRED;
    case 403:
      return SYNC_ERROR_COPY.FORBIDDEN;
    case 409:
      return SYNC_ERROR_COPY.CONFLICT;
    case 410:
      return SYNC_ERROR_COPY.GONE;
    case 429:
      return SYNC_ERROR_COPY.RATE_LIMITED;
    default:
      if (typeof input.status === 'number' && input.status >= 500) return SYNC_ERROR_COPY.SERVER_ERROR;
      return SYNC_ERROR_COPY.UNKNOWN;
  }
}

/** 按错误码取文案；未知错误码返回 `UNKNOWN` 文案而不是抛出异常。 */
export function describeSyncError(code: string | null | undefined): SyncErrorCopy {
  if (code && Object.prototype.hasOwnProperty.call(SYNC_ERROR_COPY, code)) {
    return SYNC_ERROR_COPY[code as SyncFailureCode];
  }
  return SYNC_ERROR_COPY.UNKNOWN;
}

/**
 * 把任意抛出物（带 `code` 的接口/端口错误、普通 Error、字符串或对象）规整为用户提示。
 *
 * 已知错误码统一返回 `标题：说明`，保留与同步错误矩阵一致的语义；
 * 未知错误码退回原始 `message`，避免丢失服务端或本地补充信息。
 */
export function describeSyncErrorFromUnknown(error: unknown): string {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null;
  if (code && Object.prototype.hasOwnProperty.call(SYNC_ERROR_COPY, code)) {
    const copy = SYNC_ERROR_COPY[code as SyncFailureCode];
    return `${copy.title}：${copy.message}`;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return SYNC_ERROR_COPY.UNKNOWN.message;
}
