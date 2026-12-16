/** 附件二进制文件存储端口：文件放应用私有目录，数据库只存元数据。 */
export interface AttachmentFileStore {
  put(id: string, bytes: Uint8Array): Promise<void>;
  get(id: string): Promise<Uint8Array | null>;
  delete(id: string): Promise<void>;
  listIds(): Promise<string[]>;
}

/** 单个附件大小上限（5 MiB）；避免 WebView 桥与备份 JSON 过大。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
