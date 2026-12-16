import type { PlatformAdapter } from '@tripatlas/core';

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return String(error);
}

export function yuan(cents: number | null | undefined): string {
  return `¥${((cents ?? 0) / 100).toFixed(2)}`;
}

export function formatShortTime(iso: string | undefined | null): string {
  if (!iso) return '—';
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(iso);
  if (match) return `${match[1]} ${match[2]}`;
  return iso;
}

function fallbackDownload(name: string, mimeType: string, content: string): void {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 通过端侧平台适配器保存文本文件；未注入平台的浏览器环境退回下载链接。 */
export async function saveTextFile(
  platform: PlatformAdapter | undefined,
  input: { name: string; mimeType: string; content: string },
): Promise<string> {
  if (platform) {
    const result = await platform.saveTextFile(input);
    return `已保存：${result.uri}`;
  }
  fallbackDownload(input.name, input.mimeType, input.content);
  return `已触发下载：${input.name}`;
}

export async function shareText(
  platform: PlatformAdapter | undefined,
  input: { title: string; text: string },
): Promise<string> {
  if (platform && typeof platform.shareText === 'function') {
    await platform.shareText(input);
    return '已调用系统分享';
  }
  const copied = await copyText(input.text, platform);
  return copied ? '当前环境没有系统分享，内容已复制到剪贴板' : '当前环境不支持系统分享或复制';
}

export async function copyText(
  text: string,
  platform?: Pick<PlatformAdapter, 'writeClipboardText'>,
): Promise<boolean> {
  if (platform?.writeClipboardText) {
    try {
      await platform.writeClipboardText(text);
      return true;
    } catch {
      // 原生剪贴板不可用时继续尝试 WebView 剪贴板
    }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 退回 execCommand
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}
