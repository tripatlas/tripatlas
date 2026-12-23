/**
 * 极简 SMTP 发信客户端（仅依赖 `node:net` / `node:tls`）。
 *
 * 支持三种连接加密方式：
 * - `none`：明文 SMTP（仅用于本地 / 内网中继）；
 * - `starttls`：EHLO 后升级 TLS；
 * - `tls`：SMTPS（隐式 TLS）。
 *
 * 发信内容固定为 UTF-8 base64 正文 + RFC 2047 编码主题，避免正文里的点号、
 * 非 ASCII 字符与换行破坏 SMTP 协议；密码只用于 AUTH 交换，绝不进入日志或错误消息。
 */
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

/** SMTP 加密方式。 */
export type SmtpSecureMode = 'none' | 'starttls' | 'tls';

/** 解析后的发信设置（仅服务端内部使用，含明文密码）。 */
export interface SmtpSettings {
  host: string;
  port: number;
  secure: SmtpSecureMode;
  username: string;
  password: string;
  fromName: string;
  fromAddress: string;
}

/** 待发邮件。 */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/** 邮件传输端口（测试可注入替身，不连真实 SMTP）。 */
export interface MailTransport {
  send(settings: SmtpSettings, message: MailMessage): Promise<void>;
}

const SMTP_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_LINES = 200;

interface SmtpResponse {
  code: number;
  lines: string[];
}

/** 基于 socket 的逐行读取器（支持 STARTTLS 前后替换底层 socket）。 */
class LineReader {
  private buffer = '';
  private readonly queue: string[] = [];
  private readonly waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  private failure: Error | null = null;
  private closed = false;

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString('utf8');
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      this.queue.push(line);
      index = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > 128 * 1024) {
      this.failure = new Error('SMTP 响应过长');
      this.buffer = '';
    }
    this.flush();
  };

  private readonly onError = (error: Error): void => {
    this.failure = error;
    this.flush();
  };

  private readonly onClose = (): void => {
    this.closed = true;
    this.flush();
  };

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      const line = this.queue.shift();
      if (line !== undefined) {
        waiter.resolve(line);
      } else if (this.failure) {
        waiter.reject(this.failure);
      } else if (this.closed) {
        waiter.reject(new Error('SMTP 连接已关闭'));
      } else {
        this.waiters.unshift(waiter);
        break;
      }
    }
  }

  readLine(): Promise<string> {
    const line = this.queue.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('SMTP 连接已关闭'));
    return new Promise<string>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }
}

function assertHeaderValue(value: string, field: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`邮件字段 ${field} 含有非法换行`);
  }
}

function assertAddress(value: string, field: string): void {
  assertHeaderValue(value, field);
  if (!/^[^\s<>]+@[^\s<>]+$/.test(value)) {
    throw new Error(`邮件地址 ${field} 不合法`);
  }
}

function encodeHeaderText(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function wrapBase64(input: string): string {
  const lines: string[] = [];
  for (let offset = 0; offset < input.length; offset += 76) {
    lines.push(input.slice(offset, offset + 76));
  }
  return lines.join('\r\n');
}

function readResponse(reader: LineReader): Promise<SmtpResponse> {
  return (async () => {
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const line = await reader.readLine();
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) throw new Error('SMTP 响应格式异常');
      code = Number(match[1]);
      lines.push(match[3] ?? '');
      if (match[2] === ' ') break;
      if (lines.length > MAX_RESPONSE_LINES) throw new Error('SMTP 响应行数过多');
    }
    return { code, lines };
  })();
}

async function sendCommand(
  socket: net.Socket,
  reader: LineReader,
  line: string,
  expectedCodes: number[],
): Promise<SmtpResponse> {
  if (/[\r\n]/.test(line)) throw new Error('SMTP 命令含有非法换行');
  socket.write(`${line}\r\n`);
  const response = await readResponse(reader);
  if (!expectedCodes.includes(response.code)) {
    throw new Error(`SMTP 命令被拒绝（${response.code}）`);
  }
  return response;
}

function connectSocket(settings: SmtpSettings): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket =
      settings.secure === 'tls'
        ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host })
        : net.connect({ host: settings.host, port: settings.port });
    const readyEvent = settings.secure === 'tls' ? 'secureConnect' : 'connect';
    const onReady = (): void => {
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    const cleanup = (): void => {
      socket.off(readyEvent, onReady);
      socket.off('error', onError);
    };
    socket.once(readyEvent, onReady);
    socket.once('error', onError);
    socket.setTimeout(SMTP_TIMEOUT_MS, () => {
      socket.destroy(new Error('SMTP 连接超时'));
    });
  });
}

function upgradeToTls(socket: net.Socket, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername: host });
    const onReady = (): void => {
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (error: Error): void => {
      cleanup();
      tlsSocket.destroy();
      reject(error);
    };
    const cleanup = (): void => {
      tlsSocket.off('secureConnect', onReady);
      tlsSocket.off('error', onError);
    };
    tlsSocket.once('secureConnect', onReady);
    tlsSocket.once('error', onError);
    tlsSocket.setTimeout(SMTP_TIMEOUT_MS, () => {
      tlsSocket.destroy(new Error('SMTP 连接超时'));
    });
  });
}

function parseAuthMechanisms(lines: string[]): string[] {
  for (const raw of lines) {
    const line = raw.trim();
    const match = /^AUTH[\s=]+(.+)$/i.exec(line);
    if (match) {
      return (match[1] ?? '')
        .toUpperCase()
        .split(/\s+/)
        .filter(Boolean);
    }
  }
  return [];
}

async function authenticate(
  socket: net.Socket,
  reader: LineReader,
  settings: SmtpSettings,
  mechanisms: string[],
): Promise<void> {
  if (!settings.username) return;
  const preferLogin = mechanisms.length > 0 && !mechanisms.includes('PLAIN') && mechanisms.includes('LOGIN');
  if (!preferLogin) {
    const payload = Buffer.from(`\u0000${settings.username}\u0000${settings.password}`, 'utf8').toString('base64');
    await sendCommand(socket, reader, `AUTH PLAIN ${payload}`, [235]);
    return;
  }
  await sendCommand(socket, reader, 'AUTH LOGIN', [334]);
  await sendCommand(socket, reader, Buffer.from(settings.username, 'utf8').toString('base64'), [334]);
  await sendCommand(socket, reader, Buffer.from(settings.password, 'utf8').toString('base64'), [235]);
}

function buildRawMessage(settings: SmtpSettings, message: MailMessage): string {
  assertAddress(settings.fromAddress, 'from_address');
  assertAddress(message.to, 'to');
  assertHeaderValue(settings.fromName, 'from_name');
  assertHeaderValue(message.subject, 'subject');
  const fromHeader = settings.fromName
    ? `${encodeHeaderText(settings.fromName)} <${settings.fromAddress}>`
    : `<${settings.fromAddress}>`;
  const headers = [
    `From: ${fromHeader}`,
    `To: <${message.to}>`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@tripatlas.local>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ].join('\r\n');
  const body = wrapBase64(Buffer.from(message.text, 'utf8').toString('base64'));
  const raw = `${headers}\r\n\r\n${body}`;
  // RFC 5321 透明处理：行首的点号需要写成两个点号。
  return raw
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

async function sendViaSmtp(settings: SmtpSettings, message: MailMessage): Promise<void> {
  const rawMessage = buildRawMessage(settings, message);
  let socket: net.Socket | tls.TLSSocket | null = null;
  let reader: LineReader | null = null;
  try {
    socket = await connectSocket(settings);
    reader = new LineReader(socket);
    const greeting = await readResponse(reader);
    if (greeting.code !== 220) throw new Error(`SMTP 服务未就绪（${greeting.code}）`);

    const ehlo = await sendCommand(socket, reader, 'EHLO tripatlas.local', [250]);
    let mechanisms = parseAuthMechanisms(ehlo.lines);

    if (settings.secure === 'starttls') {
      const supportsStartTls = ehlo.lines.some((line) => /^starttls\b/i.test(line.trim()));
      if (!supportsStartTls) throw new Error('SMTP 服务器不支持 STARTTLS');
      await sendCommand(socket, reader, 'STARTTLS', [220]);
      reader.detach();
      const plainSocket = socket;
      const tlsSocket = await upgradeToTls(plainSocket, settings.host);
      socket = tlsSocket;
      reader = new LineReader(tlsSocket);
      const ehloAfterTls = await sendCommand(tlsSocket, reader, 'EHLO tripatlas.local', [250]);
      mechanisms = parseAuthMechanisms(ehloAfterTls.lines);
    }

    await authenticate(socket, reader, settings, mechanisms);
    await sendCommand(socket, reader, `MAIL FROM:<${settings.fromAddress}>`, [250]);
    await sendCommand(socket, reader, `RCPT TO:<${message.to}>`, [250, 251, 252]);
    const data = await sendCommand(socket, reader, 'DATA', [354]);
    void data;
    socket.write(`${rawMessage}\r\n.\r\n`);
    const accepted = await readResponse(reader);
    if (accepted.code !== 250) throw new Error(`SMTP 邮件未被接收（${accepted.code}）`);
    try {
      await sendCommand(socket, reader, 'QUIT', [221]);
    } catch {
      // QUIT 失败不影响邮件已被接收的事实。
    }
  } finally {
    reader?.detach();
    if (socket) {
      if (socket instanceof tls.TLSSocket) socket.end();
      else socket.end();
      socket.destroy();
    }
  }
}

/** 创建默认 SMTP 传输实现。 */
export function createSmtpTransport(): MailTransport {
  return { send: sendViaSmtp };
}

let defaultTransport: MailTransport | null = null;

/** 进程内共享的默认传输（无状态，仅避免重复创建）。 */
export function getDefaultMailTransport(): MailTransport {
  defaultTransport ??= createSmtpTransport();
  return defaultTransport;
}
