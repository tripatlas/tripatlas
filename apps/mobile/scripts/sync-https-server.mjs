/**
 * 本地 HTTPS 同步冒烟测试服务端：真实服务端（production 模式）+ 测试证书 TLS 终止反向代理。
 *
 * - 仅监听 127.0.0.1；测试证书来自 `scripts/fixtures/sync-smoke-tls`，只用于模拟器本地冒烟；
 * - 每个测试设备可分配独立代理端口，按设备模拟断网（拒绝并断开连接）；
 * - 端口与数据目录均使用临时/随机值，不把任何测试地址写入正式包。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');
const fixtureDir = join(scriptDir, 'fixtures', 'sync-smoke-tls');

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export async function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function probeBackend(port) {
  return new Promise((resolveProbe) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/healthz', method: 'GET', timeout: 1000 },
      (res) => {
        res.resume();
        resolveProbe(res.statusCode === 200);
      },
    );
    req.on('error', () => resolveProbe(false));
    req.on('timeout', () => {
      req.destroy();
      resolveProbe(false);
    });
    req.end();
  });
}

export async function startTestHttpsServer(options = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'tripatlas-sync-https-'));
  const backendPort = await getFreePort();
  const ca = readFileSync(join(fixtureDir, 'ca.crt'));
  const key = readFileSync(join(fixtureDir, 'server.key'));
  const cert = readFileSync(join(fixtureDir, 'server.crt'));
  const serverEntry = resolve(options.serverEntry ?? join(repoRoot, 'apps', 'server', 'dist', 'index.js'));
  const logs = [];
  const backend = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(backendPort),
      DATA_DIR: dataDir,
      DATABASE_URL: `file:${join(dataDir, 'trip.db')}`,
      CORS_ORIGINS: 'https://localhost',
      TRUST_PROXY: 'true',
      TRUSTED_PROXY_COUNT: '1',
      LOG_LEVEL: 'warn',
      LOG_FORMAT: 'json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (chunk) => logs.push(String(chunk)));
  backend.stderr.on('data', (chunk) => logs.push(String(chunk)));
  let backendExited = false;
  backend.on('exit', () => {
    backendExited = true;
  });

  const startedAt = Date.now();
  let healthy = false;
  while (Date.now() - startedAt < 30000) {
    if (backendExited) throw new Error(`测试服务端启动失败：\n${logs.join('').slice(-4000)}`);
    if (await probeBackend(backendPort)) {
      healthy = true;
      break;
    }
    await sleep(250);
  }
  if (!healthy) {
    backend.kill();
    throw new Error(`等待测试服务端就绪超时：\n${logs.join('').slice(-4000)}`);
  }

  const proxyControllers = [];

  async function createProxy(listenPort) {
    const port = listenPort ?? (await getFreePort());
    let enabled = true;
    const requests = [];
    const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
      requests.push({ method: req.method, url: req.url, at: Date.now() });
      if (!enabled) {
        req.socket.destroy();
        return;
      }
      const headers = {
        ...req.headers,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1',
        connection: 'close',
      };
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: backendPort,
          method: req.method,
          path: req.url,
          headers,
          agent: false,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, {
            ...upstreamRes.headers,
            connection: 'close',
          });
          upstreamRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE', message: '上游测试服务端不可用' } }));
      });
      req.pipe(upstream);
    });
    httpsServer.keepAliveTimeout = 1000;
    await new Promise((resolveListen, rejectListen) => {
      httpsServer.once('error', rejectListen);
      httpsServer.listen(port, '127.0.0.1', resolveListen);
    });
    const controller = {
      port,
      url: `https://10.0.2.2:${port}`,
      get requests() {
        return requests;
      },
      setEnabled(value) {
        enabled = Boolean(value);
      },
      async close() {
        await new Promise((resolveClose) => {
          httpsServer.close(() => resolveClose());
          httpsServer.closeAllConnections?.();
        });
      },
    };
    proxyControllers.push(controller);
    return controller;
  }

  const primaryProxy = await createProxy(options.httpsPort ?? (await getFreePort()));
  const httpsPort = primaryProxy.port;

  async function apiRequest(method, path, body, token) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolveRequest, rejectRequest) => {
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port: httpsPort,
          method,
          path,
          ca,
          rejectUnauthorized: true,
          headers: {
            ...(payload
              ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) }
              : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            connection: 'close',
          },
          agent: false,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = null;
            }
            resolveRequest({ status: res.statusCode ?? 0, json, text });
          });
        },
      );
      req.on('error', rejectRequest);
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    dataDir,
    dbPath: join(dataDir, 'trip.db'),
    backendPort,
    httpsPort,
    emulatorUrl: primaryProxy.url,
    apiRequest,
    createProxy: () => createProxy(),
    get requests() {
      return primaryProxy.requests;
    },
    setEnabled(value) {
      primaryProxy.setEnabled(value);
    },
    get logs() {
      return logs.join('');
    },
    async close() {
      for (const controller of proxyControllers.splice(0)) {
        await controller.close().catch(() => undefined);
      }
      if (!backendExited) {
        backend.kill();
        await Promise.race([
          new Promise((resolveExit) => backend.once('exit', resolveExit)),
          sleep(3000),
        ]);
        if (!backendExited) backend.kill('SIGKILL');
      }
      if (options.keepDataDir !== true) {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startTestHttpsServer();
  console.log(JSON.stringify({ emulatorUrl: server.emulatorUrl, httpsPort: server.httpsPort, backendPort: server.backendPort }));
  process.on('SIGINT', async () => {
    await server.close();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await server.close();
    process.exit(0);
  });
}
