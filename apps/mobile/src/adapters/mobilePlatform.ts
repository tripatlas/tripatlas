import { registerPlugin } from '@capacitor/core';
import type { PlatformAdapter } from '@tripatlas/core';

interface PlatformPlugin {
  saveTextFile(options: {
    name: string;
    mimeType: string;
    content: string;
  }): Promise<{ uri: string }>;
  shareText(options: { title: string; text: string }): Promise<void>;
}

const PlatformNative = registerPlugin<PlatformPlugin>('TriAtlasPlatform');

/** Android 平台文件保存（系统文件选择器）与系统分享（FileProvider + 分享面板）适配器。 */
export function createMobilePlatformAdapter(): PlatformAdapter {
  return {
    async isOnline(): Promise<boolean> {
      return navigator.onLine !== false;
    },
    async saveTextFile(input): Promise<{ uri: string }> {
      const result = await PlatformNative.saveTextFile(input);
      return { uri: result.uri ?? '' };
    },
    async shareText(input): Promise<void> {
      await PlatformNative.shareText(input);
    },
  };
}
