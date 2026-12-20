/**
 * AI 出站请求的安全边界。
 *
 * 用户与管理员都能填写 Base URL，因此服务端只允许公网 HTTPS：
 * - 解析后的所有地址都必须是公网 IP，内网 / 回环 / 链路本地 / 保留段一律拒绝；
 * - 真正连接时把 DNS 结果钉在已校验的地址上（防解析后重绑定），不跟随重定向；
 * - 请求体、响应体、超时与响应体积都有上限，错误不携带上游原文或请求头。
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

import type { AiProtocol } from '@tripatlas/core/ai';

import { AppError } from '../../lib/errors.js';

/** 已校验的解析地址。 */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** 地址解析器（测试可注入）。 */
export type AddressLookup = (hostname: string) => Promise<ResolvedAddress[]>;

/** 解析后的安全目标。 */
export interface SafeTarget {
  url: URL;
  addresses: ResolvedAddress[];
}

/** 出站 JSON 请求入参。 */
export interface JsonRequestInput {
  url: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  addresses: ResolvedAddress[];
}

/** 出站 JSON 响应（只保留状态码与解析后的 JSON）。 */
export interface JsonResponse {
  status: number;
  json: unknown;
  bytes: number;
}

/** 传输函数类型（协议适配器单测可替换）。 */
export type JsonRequester = (input: JsonRequestInput) => Promise<JsonResponse>;

/** 出站文本响应（用于 SSE 等流式协议正文）。 */
export interface TextResponse {
  status: number;
  bodyText: string;
  bytes: number;
}

/** 文本传输函数类型（协议适配器单测可替换）。 */
export type TextRequester = (input: JsonRequestInput) => Promise<TextResponse>;

const BLOCKED_V4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_V4.addSubnet(network, prefix, 'ipv4');
}

const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const BLOCKED_V6 = new BlockList();
BLOCKED_V6.addSubnet('2001:db8::', 32, 'ipv6');
BLOCKED_V6.addSubnet('2001:10::', 28, 'ipv6');
BLOCKED_V6.addSubnet('2001:20::', 28, 'ipv6');

/** IPv4 是否属于可公开访问的地址。 */
export function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  return !BLOCKED_V4.check(address, 'ipv4');
}

/** IPv6 是否属于可公开访问的地址；IPv4-mapped 地址按其 IPv4 判定。 */
export function isPublicIpv6(address: string): boolean {
  if (isIP(address) !== 6) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length);
    if (isIP(tail) === 4) return isPublicIpv4(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16);
      const lo = Number.parseInt(hex[2]!, 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPublicIpv4(v4);
    }
    return false;
  }
  return PUBLIC_V6.check(lower, 'ipv6') && !BLOCKED_V6.check(lower, 'ipv6');
}

/** 地址字符串是否公网可访问。 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/** 主机名是否在禁止名单内（不做 DNS）。 */
function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  );
}

/**
 * 规范化并校验 Base URL 的语法。
 *
 * @param raw 用户填写的 Base URL。
 * @returns 去掉末尾斜杠的规范 URL。
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw AppError.validation({ base_url: '必填' }, 'Base URL 不能为空');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'base_url' }, 'Base URL 格式不正确');
  }
  if (url.protocol !== 'https:') {
    throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'base_url' }, 'Base URL 只支持 https:// 地址');
  }
  if (url.username || url.password) {
    throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'base_url' }, 'Base URL 不能包含用户名或密码');
  }
  if (url.search || url.hash) {
    throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'base_url' }, 'Base URL 不能包含查询参数或锚点');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'base_url' }, 'Base URL 缺少主机名');
  if (isBlockedHostname(hostname)) {
    throw new AppError(400, 'AI_ENDPOINT_BLOCKED', { field: 'base_url' }, 'Base URL 只支持公网地址');
  }
  if (isIP(hostname) && !isPublicAddress(hostname)) {
    throw new AppError(400, 'AI_ENDPOINT_BLOCKED', { field: 'base_url' }, 'Base URL 只支持公网地址');
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

/** 默认 DNS 解析（返回全部地址）。 */
async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  try {
    const rows = await dnsLookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
  } catch {
    throw new AppError(502, 'AI_UNREACHABLE', { reason: 'dns_failed' }, '无法解析 AI 服务地址，请检查地址或网络');
  }
}

/**
 * 校验 Base URL 并解析出全部公网地址。
 *
 * @param raw Base URL。
 * @param lookup 可注入解析器（单测用）。
 */
export async function resolvePublicHttpsTarget(
  raw: string,
  lookup: AddressLookup = defaultLookup,
): Promise<SafeTarget> {
  const normalized = normalizeBaseUrl(raw);
  const url = new URL(normalized);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw new AppError(400, 'AI_ENDPOINT_BLOCKED', { field: 'base_url' }, 'Base URL 只支持公网地址');
    }
    return { url, addresses: [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }] };
  }
  const addresses = await lookup(hostname);
  if (addresses.length === 0) {
    throw new AppError(502, 'AI_UNREACHABLE', { reason: 'dns_empty' }, '无法解析 AI 服务地址，请检查地址或网络');
  }
  if (!addresses.every((item) => isPublicAddress(item.address))) {
    throw new AppError(400, 'AI_ENDPOINT_BLOCKED', { field: 'base_url' }, 'Base URL 解析到了非公网地址，已拒绝');
  }
  // 优先尝试 IPv4：只装了 IPv4 出口的容器里，IPv6 地址排在前面会让请求直接失败。
  const sorted = [...addresses].sort((a, b) => a.family - b.family);
  return { url, addresses: sorted };
}

/**
 * 发起一次受控的 HTTPS 请求并返回原始文本响应（SSE 等流式协议使用）。
 *
 * 地址固定为已校验的 IP（SNI 仍用原主机名），不跟随 3xx；GET 请求不携带正文。
 */
export function requestHttpsText(input: JsonRequestInput): Promise<TextResponse> {
  return new Promise<TextResponse>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new AppError(499, 'AI_CANCELLED', {}, '生成已取消'));
      return;
    }
    const target = input.addresses[0];
    if (!target) {
      reject(new AppError(502, 'AI_UNREACHABLE', {}, '无法连接 AI 服务'));
      return;
    }
    const hostname = input.url.hostname.replace(/^\[|\]$/g, '');
    const pinnedLookup = ((_host: string, options: { all?: boolean } | undefined, callback: (...args: unknown[]) => void) => {
      if (options?.all) callback(null, [{ address: target.address, family: target.family }]);
      else callback(null, target.address, target.family);
    }) as unknown as LookupFunction;

    const hasBody = input.method === 'POST' && input.body !== undefined;
    const bodyBuffer = hasBody ? Buffer.from(input.body as string, 'utf8') : null;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    let req: ReturnType<typeof httpsRequest>;
    try {
      req = httpsRequest(
        {
          protocol: 'https:',
          hostname,
          port: input.url.port ? Number(input.url.port) : 443,
          path: `${input.url.pathname}${input.url.search}`,
          method: input.method,
          headers: {
            ...input.headers,
            ...(bodyBuffer
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': String(bodyBuffer.byteLength),
                }
              : {}),
            'Accept-Encoding': 'identity',
            'User-Agent': 'TripAtlas',
          },
          servername: isIP(hostname) ? undefined : hostname,
          lookup: pinnedLookup,
          agent: false,
        },
        (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(() => reject(new AppError(502, 'AI_REDIRECT_BLOCKED', {}, 'AI 服务返回了重定向，已拒绝跟随')));
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > input.maxBytes) {
            finish(() => reject(new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回的内容过大')));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          const bodyText = Buffer.concat(chunks).toString('utf8');
          finish(() => resolve({ status, bodyText, bytes }));
        });
        res.on('error', () => {
          finish(() => reject(new AppError(502, 'AI_UNREACHABLE', {}, '无法连接 AI 服务，请检查地址或网络')));
        });
        },
      );
    } catch {
      reject(new AppError(400, 'AI_CONFIG_INVALID', { field: 'api_key' }, 'AI 请求参数不合法，请检查 Key 与地址'));
      return;
    }

    // finish 只在异步回调中触发，届时 timer 已初始化。
    const timer = setTimeout(() => {
      finish(() => reject(new AppError(504, 'AI_TIMEOUT', {}, 'AI 服务响应超时，请稍后重试')));
      req.destroy();
    }, input.timeoutMs);

    const onAbort = (): void => {
      finish(() => reject(new AppError(499, 'AI_CANCELLED', {}, '生成已取消')));
      req.destroy();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', () => {
      finish(() => reject(new AppError(502, 'AI_UNREACHABLE', {}, '无法连接 AI 服务，请检查地址或网络')));
    });
    if (bodyBuffer) req.end(bodyBuffer);
    else req.end();
  });
}

/**
 * 发起一次受控的 HTTPS JSON 请求（复用文本请求的安全边界并解析 JSON）。
 */
export async function requestHttpsJson(input: JsonRequestInput): Promise<JsonResponse> {
  const { status, bodyText, bytes } = await requestHttpsText(input);
  let json: unknown = null;
  if (bodyText) {
    try {
      json = JSON.parse(bodyText) as unknown;
    } catch {
      if (status >= 200 && status < 300) {
        throw new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回了无法解析的内容');
      }
    }
  }
  return { status, json, bytes };
}

/** 读取协议对应的默认端点路径（不含 Base URL 的 path 前缀拼接）。 */
export function buildEndpointUrl(baseUrl: string, protocol: AiProtocol, model: string): URL {
  const base = baseUrl.replace(/\/+$/, '');
  if (protocol === 'openai_chat') return new URL(`${base}/chat/completions`);
  if (protocol === 'anthropic_messages') return new URL(`${base}/messages`);
  const cleanModel = model.replace(/^models\//, '');
  return new URL(`${base}/models/${encodeURIComponent(cleanModel)}:generateContent`);
}
