import { registerPlugin } from '@capacitor/core';
import type { AttachmentFileStore } from '@tripatlas/core';

interface FilesPlugin {
  put(options: { id: string; base64: string; spaceId?: string }): Promise<void>;
  get(options: { id: string; spaceId?: string }): Promise<{ base64: string | null }>;
  delete(options: { id: string; spaceId?: string }): Promise<void>;
  listIds(options?: { spaceId?: string }): Promise<{ ids: string[] }>;
  cleanupTemp(options?: { spaceId?: string }): Promise<{ removed?: number }>;
  removeSpace(options: { spaceId: string }): Promise<void>;
}

const FilesNative = registerPlugin<FilesPlugin>('TriAtlasFiles');

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(bytes.length, i + chunk);
    for (let j = i; j < end; j += 1) binary += String.fromCharCode(bytes[j]!);
  }
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Android 私有目录附件存储（见 TriAtlasFilesPlugin.java）；`spaceId` 隔离不同本地空间的附件目录。 */
export function createNativeAttachmentFileStore(spaceId?: string): AttachmentFileStore {
  const scoped = spaceId?.trim() ? { spaceId: spaceId.trim() } : {};
  return {
    async put(id: string, bytes: Uint8Array): Promise<void> {
      await FilesNative.put({ id, base64: bytesToBase64(bytes), ...scoped });
    },
    async get(id: string): Promise<Uint8Array | null> {
      const result = await FilesNative.get({ id, ...scoped });
      if (result.base64 === null || result.base64 === undefined) return null;
      return base64ToBytes(result.base64);
    },
    async delete(id: string): Promise<void> {
      await FilesNative.delete({ id, ...scoped });
    },
    async listIds(): Promise<string[]> {
      const result = await FilesNative.listIds(scoped);
      return Array.isArray(result.ids) ? result.ids : [];
    },
    async cleanupTemp(): Promise<number> {
      const result = await FilesNative.cleanupTemp(scoped);
      return typeof result.removed === 'number' ? result.removed : 0;
    },
  };
}

/** 删除一个非活动本地空间的全部附件文件。 */
export async function removeNativeAttachmentSpace(spaceId: string): Promise<void> {
  await FilesNative.removeSpace({ spaceId });
}
