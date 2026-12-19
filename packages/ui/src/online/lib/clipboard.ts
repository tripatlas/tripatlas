/**
 * 剪贴板与文本下载工具（通过宿主端口实现，不直接调用浏览器 API）。
 */

import { getHostPort } from '../host.js';

/** 复制文本；失败返回 false。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    return await getHostPort().copyText(text);
  } catch {
    return false;
  }
}

/** 保存一段文本为文件（下载/导出）。 */
export function downloadText(
  filename: string,
  text: string,
  mime = 'text/plain;charset=utf-8',
): void {
  void getHostPort()
    .saveTextFile(filename, text, mime)
    .catch(() => undefined);
}

/** 保存二进制文件。 */
export async function downloadBlob(filename: string, blob: Blob): Promise<void> {
  await getHostPort().saveBlob(filename, blob);
}
