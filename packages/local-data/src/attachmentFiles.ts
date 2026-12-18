import type { AttachmentFileStore } from '@tripatlas/core';

/** 内存附件文件存储（测试/非持久化组合用）；生产环境由端侧注入私有目录实现。 */
export function createMemoryAttachmentFileStore(): AttachmentFileStore & { readonly size: () => number } {
  const files = new Map<string, Uint8Array>();
  return {
    size: () => files.size,
    async put(id, bytes) {
      files.set(id, new Uint8Array(bytes));
    },
    async get(id) {
      const value = files.get(id);
      return value ? new Uint8Array(value) : null;
    },
    async delete(id) {
      files.delete(id);
    },
    async listIds() {
      return [...files.keys()];
    },
    async cleanupTemp() {
      return 0;
    },
  };
}
