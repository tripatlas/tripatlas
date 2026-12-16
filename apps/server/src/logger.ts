/**
 * 结构化日志（JSON 行）。
 *
 * 健康检查与优雅停机 的要求：
 * - 生产统一 JSON 行，输出到 stdout / stderr（容器编排平台收集，`docker logs` 可直接消费）；
 * - 每条至少含 `timestamp` `level` `requestId` `route` `method` `status` `durationMs` `actorId` `ip`；
 * - **禁止**打印口令、令牌、密钥、完整证件号 —— 由 `redact` 统一兜底；
 * - 审计走 `audit_log` 表，运行日志走 stdout，二者用 `requestId` 串联。
 */
import type { LogFormat, LogLevel } from './config.js';

/** 日志附加字段。 */
export type LogFields = Record<string, unknown>;

/** 日志器。 */
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** 派生子日志器（绑定公共字段，如 requestId）。 */
  child(fields: LogFields): Logger;
}

/** 敏感字段名匹配规则（大小写不敏感）。 */
const REDACT_KEY_PATTERN = /pass(word)?|secret|token|authorization|cookie|credential|private_key|salt/i;

/** 敏感字段的占位值。 */
export const REDACTED = '[redacted]';

/** 递归脱敏：命中敏感字段名的值一律替换为占位符。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redact(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACT_KEY_PATTERN.test(key) ? REDACTED : redact(item, depth + 1);
    }
    return out;
  }
  return value;
}

/** 日志级别权重（数值越大越严重）。 */
const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 创建日志器。 */
export function createLogger(options: {
  level: LogLevel;
  format: LogFormat;
  /** 输出流（默认 stdout），便于测试注入。 */
  write?: (line: string) => void;
  /** 错误流（默认 stderr），便于测试注入。 */
  writeError?: (line: string) => void;
}): Logger {
  const sink = options.write ?? ((line: string) => process.stdout.write(line));
  const errorSink = options.writeError ?? ((line: string) => process.stderr.write(line));

  const build = (level: LogLevel, message: string, fields: LogFields, bindings: LogFields): void => {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[options.level]) return;
    const payload: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(redact(bindings) as Record<string, unknown>),
      ...(redact(fields) as Record<string, unknown>),
    };
    const line =
      options.format === 'json'
        ? JSON.stringify(payload)
        : `${payload['timestamp'] as string} ${level.toUpperCase().padEnd(5)} ${message} ${
            Object.keys(fields).length > 0 ? JSON.stringify(redact(fields)) : ''
          }`.trimEnd();
    (level === 'error' ? errorSink : sink)(`${line}\n`);
  };

  const make = (bindings: LogFields): Logger => ({
    debug: (message, fields = {}) => build('debug', message, fields, bindings),
    info: (message, fields = {}) => build('info', message, fields, bindings),
    warn: (message, fields = {}) => build('warn', message, fields, bindings),
    error: (message, fields = {}) => build('error', message, fields, bindings),
    child: (extra) => make({ ...bindings, ...extra }),
  });

  return make({});
}

/** 从 Express 请求里抽取用于日志的公共字段。 */
export function requestLogFields(req: {
  method: string;
  path: string;
  ip?: string;
  requestId?: string;
  user?: { id?: string } | undefined;
}): LogFields {
  return {
    requestId: req.requestId,
    method: req.method,
    route: req.path,
    ip: req.ip,
    actorId: req.user?.id,
  };
}
