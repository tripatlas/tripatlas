import { Network } from '@capacitor/network';
import { registerPlugin } from '@capacitor/core';
import { MAX_ATTACHMENT_BYTES, type PlatformAdapter } from '@tripatlas/core';

import { base64ToBytes } from './attachmentFileStore.js';

interface PlatformPlugin {
  saveTextFile(options: {
    name: string;
    mimeType: string;
    content: string;
  }): Promise<{ uri: string }>;
  shareText(options: { title: string; text: string }): Promise<void>;
  copyText(options: { text: string }): Promise<void>;
  pickFile(options: { maxBytes: number }): Promise<{
    cancelled: boolean;
    name?: string;
    mimeType?: string;
    size?: number;
    base64?: string;
  }>;
}

const PlatformNative = registerPlugin<PlatformPlugin>('TriAtlasPlatform');

/** 移动端平台文件保存（系统文件选择器）、系统分享与附件选择适配器（Android/iOS 共享契约）。 */
export function createMobilePlatformAdapter(): PlatformAdapter {
  return {
    async isOnline(): Promise<boolean> {
      try {
        const status = await Network.getStatus();
        return status.connected;
      } catch {
        return navigator.onLine !== false;
      }
    },
    subscribeOnline(listener): () => void {
      const handle = Network.addListener('networkStatusChange', (status) => {
        listener(status.connected);
      });
      let active = true;
      void handle.then((listenerHandle) => {
        if (!active) void listenerHandle.remove();
      });
      return () => {
        active = false;
        void handle.then((listenerHandle) => listenerHandle.remove());
      };
    },
    async saveTextFile(input): Promise<{ uri: string }> {
      const result = await PlatformNative.saveTextFile(input);
      return { uri: result.uri ?? '' };
    },
    async shareText(input): Promise<void> {
      await PlatformNative.shareText(input);
    },
    async writeClipboardText(text: string): Promise<void> {
      await PlatformNative.copyText({ text });
    },
    async pickFile(options) {
      const maxBytes = Math.max(1, Math.min(options?.maxBytes ?? MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024));
      const result = await PlatformNative.pickFile({ maxBytes });
      if (result.cancelled) return null;
      if (!result.base64) throw new Error('所选文件没有内容');
      return {
        name: result.name ?? '附件',
        mimeType: result.mimeType ?? 'application/octet-stream',
        bytes: base64ToBytes(result.base64),
      };
    },
  };
}
