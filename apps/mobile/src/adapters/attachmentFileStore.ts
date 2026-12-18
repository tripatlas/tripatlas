import { registerPlugin } from '@capacitor/core';
import type { AttachmentFileStore } from '@tripatlas/core';

interface FilesPlugin {
  put(options: { id: string; base64: string }): Promise<void>;
  get(options: { id: string }): Promise<{ base64: string | null }>;
  delete(options: { id: string }): Promise<void>;
  listIds(): Promise<{ ids: string[] }>;
  cleanupTemp(): Promise<{ removed?: number }>;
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

/** Android 私有目录附件存储（见 TriAtlasFilesPlugin.java）；数据库只存元数据。 */
export function createNativeAttachmentFileStore(): AttachmentFileStore {
  return {
    async put(id: string, bytes: Uint8Array): Promise<void> {
      await FilesNative.put({ id, base64: bytesToBase64(bytes) });
    },
    async get(id: string): Promise<Uint8Array | null> {
      const result = await FilesNative.get({ id });
      if (result.base64 === null || result.base64 === undefined) return null;
      return base64ToBytes(result.base64);
    },
    async delete(id: string): Promise<void> {
      await FilesNative.delete({ id });
    },
    async listIds(): Promise<string[]> {
      const result = await FilesNative.listIds();
      return Array.isArray(result.ids) ? result.ids : [];
    },
    async cleanupTemp(): Promise<number> {
      const result = await FilesNative.cleanupTemp();
      return typeof result.removed === 'number' ? result.removed : 0;
    },
  };
}
