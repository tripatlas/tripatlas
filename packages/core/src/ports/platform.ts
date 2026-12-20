export interface PlatformFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** 宿主能力端口：由 Web、桌面与移动端宿主各自实现，UI 与用例只通过它调用平台能力。 */
export interface PlatformAdapter {
  isOnline(): Promise<boolean>;
  /** 可选：订阅系统网络状态变化，返回取消订阅函数（移动端走 Capacitor Network 插件）。 */
  subscribeOnline?(listener: (online: boolean) => void): () => void;
  saveTextFile(input: { name: string; mimeType: string; content: string }): Promise<{ uri: string }>;
  shareText(input: { title: string; text: string }): Promise<void>;
  /** 可选：把文本写入系统剪贴板（WebView 剪贴板受限时由原生适配器提供）。 */
  writeClipboardText?(text: string): Promise<void>;
  /** 通过系统文件选择器选择单个文件；用户取消返回 null。 */
  pickFile?(options?: { maxBytes?: number }): Promise<PlatformFile | null>;
}

/** 凭证存储端口：令牌、AI 密钥等只能落到系统安全存储，不进普通存储与日志。 */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}
