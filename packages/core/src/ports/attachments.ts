/** 附件二进制文件存储端口：文件放应用私有目录，数据库只存元数据。 */
export interface AttachmentFileStore {
  put(id: string, bytes: Uint8Array): Promise<void>;
  get(id: string): Promise<Uint8Array | null>;
  delete(id: string): Promise<void>;
  listIds(): Promise<string[]>;
  /** 清理崩溃遗留的写入临时文件，返回删除数量；不支持临时文件的实现可省略。 */
  cleanupTemp?(): Promise<number>;
}

const attachmentFileLocks = new WeakMap<AttachmentFileStore, Promise<void>>();

/**
 * 按文件存储实例串行化「附件落盘+元数据写入」与 GC，避免新增文件尚未写入元数据时被 GC 误删。
 * 只依赖 Promise/WeakMap，不引入平台能力。
 */
export async function withAttachmentFileLock<T>(
  files: AttachmentFileStore,
  task: () => Promise<T>,
): Promise<T> {
  const previous = attachmentFileLocks.get(files) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  attachmentFileLocks.set(files, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (attachmentFileLocks.get(files) === tail) attachmentFileLocks.delete(files);
  }
}

/** 单个附件大小上限（5 MiB）；避免 WebView 桥与备份 JSON 过大。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
