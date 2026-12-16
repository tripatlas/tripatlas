/**
 * 个人 MCP 连接状态与令牌操作（统一入口）。
 *
 * 外部 AI 接入页与「和 AI 改」抽屉共用，避免各自维护一套令牌请求与错误态。
 */
import { useCallback, useEffect, useState } from 'react';
import { useOnlineServices } from '../services.js';
import type { McpAccessView } from '../types/ai.js';

/** MCP 连接状态 hook 返回值。 */
export interface UseMcpAccessResult {
  access: McpAccessView | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  reload: () => Promise<void>;
  /** 生成（重置）令牌并返回最新状态；失败返回 null 并写入 error。 */
  generateToken: () => Promise<McpAccessView | null>;
}

/**
 * 读取并操作用户级 MCP 令牌。
 *
 * @param active 为 false 时暂不请求（如抽屉未打开）
 */
export function useMcpAccess(active = true): UseMcpAccessResult {
  const services = useOnlineServices();
  const [access, setAccess] = useState<McpAccessView | null>(null);
  const [loading, setLoading] = useState(active);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setAccess(await services.mcp.getMcpAccess());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setAccess(null);
    } finally {
      setLoading(false);
    }
  }, [services]);

  useEffect(() => {
    if (!active) return;
    void reload();
  }, [active, reload]);

  const generateToken = useCallback(async (): Promise<McpAccessView | null> => {
    setBusy(true);
    setError(null);
    try {
      const next = await services.mcp.rotateMcpToken();
      setAccess(next);
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }, [services]);

  return { access, loading, error, busy, reload, generateToken };
}

export default useMcpAccess;
