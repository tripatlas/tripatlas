/**
 * 极简 SMTP 客户端：用本地假 SMTP 服务器验证 plain 模式协议流程、AUTH 与正文编码。
 */
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { createSmtpTransport, type SmtpSettings } from '../src/modules/access/mailer.js';

interface FakeSmtp {
  port: number;
  commands: string[];
  authPayloads: string[];
  rawData: string;
  close(): Promise<void>;
}

async function startFakeSmtp(options: { failData?: boolean } = {}): Promise<FakeSmtp> {
  const commands: string[] = [];
  const authPayloads: string[] = [];
  let rawData = '';
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let dataBuffer = '';
    socket.write('220 fake-smtp ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end >= 0) {
          dataBuffer += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          rawData = dataBuffer;
          inData = false;
          if (options.failData) socket.write('554 rejected\r\n');
          else socket.write('250 2.0.0 queued\r\n');
          if (buffer.trim()) {
            // 后续 QUIT 等命令
            const lines = buffer.split('\r\n').filter(Boolean);
            buffer = '';
            for (const line of lines) {
              commands.push(line);
              if (line.toUpperCase() === 'QUIT') socket.write('221 bye\r\n');
            }
          }
        } else {
          dataBuffer += buffer;
          buffer = '';
        }
        return;
      }
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        commands.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-fake-smtp\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          authPayloads.push(line.slice('AUTH PLAIN '.length));
          socket.write('235 2.7.0 authenticated\r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM')) {
          socket.write('250 ok\r\n');
        } else if (upper.startsWith('RCPT TO')) {
          socket.write('250 ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          dataBuffer = '';
          socket.write('354 end with .\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 bye\r\n');
        } else {
          socket.write('500 unknown\r\n');
        }
        index = buffer.indexOf('\r\n');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法获取端口');
  return {
    port: address.port,
    get commands() {
      return commands;
    },
    get authPayloads() {
      return authPayloads;
    },
    get rawData() {
      return rawData;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const running: FakeSmtp[] = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

function settingsFor(port: number): SmtpSettings {
  return {
    host: '127.0.0.1',
    port,
    secure: 'none',
    username: 'mailer@example.com',
    password: 'smtp-secret-password',
    fromName: 'TripAtlas',
    fromAddress: 'no-reply@example.com',
  };
}

describe('SMTP 客户端', () => {
  it('完成 EHLO / AUTH PLAIN / MAIL / RCPT / DATA / QUIT，正文与主题正确编码', async () => {
    const smtp = await startFakeSmtp();
    running.push(smtp);
    const transport = createSmtpTransport();
    await transport.send(settingsFor(smtp.port), {
      to: 'user@example.com',
      subject: 'Tripatlas 注册验证码',
      text: '您的注册验证码是：123456\n\n请勿泄露。\n.leading dot',
    });

    expect(smtp.commands[0]).toBe('EHLO tripatlas.local');
    expect(smtp.commands).toContain('MAIL FROM:<no-reply@example.com>');
    expect(smtp.commands).toContain('RCPT TO:<user@example.com>');
    expect(smtp.commands).toContain('DATA');
    expect(smtp.commands.some((line) => line.startsWith('QUIT'))).toBe(true);
    expect(smtp.authPayloads).toHaveLength(1);
    expect(Buffer.from(smtp.authPayloads[0]!, 'base64').toString('utf8')).toBe(
      '\u0000mailer@example.com\u0000smtp-secret-password',
    );

    const data = smtp.rawData;
    expect(data).toContain('From: =?UTF-8?B?');
    expect(data).toContain('<no-reply@example.com>');
    expect(data).toContain('To: <user@example.com>');
    expect(data).toContain('Subject: =?UTF-8?B?');
    expect(data).toContain('Content-Transfer-Encoding: base64');
    // 以“点”开头的正文行是 base64 字符，不触发 SMTP 透明处理；确认原始数据保留空行/无 CRLF 注入
    expect(data).not.toContain('123456');
    const bodyStart = data.indexOf('\r\n\r\n');
    expect(bodyStart).toBeGreaterThan(0);
    const decodedBody = Buffer.from(
      data.slice(bodyStart + 4).replace(/\r\n/g, ''),
      'base64',
    ).toString('utf8');
    expect(decodedBody).toContain('您的注册验证码是：123456');
    expect(decodedBody).toContain('.leading dot');
  });

  it('服务器拒绝 DATA 时抛错（错误消息不包含密码）', async () => {
    const smtp = await startFakeSmtp({ failData: true });
    running.push(smtp);
    const transport = createSmtpTransport();
    await expect(
      transport.send(settingsFor(smtp.port), {
        to: 'user@example.com',
        subject: '测试',
        text: '正文',
      }),
    ).rejects.toThrow(/554/);
    await expect(
      transport.send(settingsFor(smtp.port), {
        to: 'user@example.com',
        subject: '测试',
        text: '正文',
      }),
    ).rejects.not.toThrow(/smtp-secret-password/);
  });

  it('STARTTLS 服务器未声明支持时拒绝发送，避免明文泄露凭据', async () => {
    const smtp = await startFakeSmtp();
    running.push(smtp);
    const transport = createSmtpTransport();
    await expect(
      transport.send({ ...settingsFor(smtp.port), secure: 'starttls' }, {
        to: 'user@example.com',
        subject: '测试',
        text: '正文',
      }),
    ).rejects.toThrow(/STARTTLS/);
  });
});
