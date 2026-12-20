/**
 * 异步错误传递的回归测试。
 *
 * 【为什么需要这个文件】
 * Express 4 **不会**捕获 async 路由处理函数 / async 中间件的 rejection：
 * handler 里 `throw` 一个 `AppError` 时，响应永远不会发出，
 * 客户端只能等到超时（表现为「接口随机卡死 30s」），错误还会变成 unhandledRejection
 * 并**直接杀掉 vitest worker**（`Worker exited unexpectedly`）。
 *
 * 本文件把「async 异常必须变成正常响应」这条性质**锁死**：
 * - 补丁本身必须装在**正确的对象**上（`express.Router` / `express.application`）；
 * - 路由 handler 抛错 → 走统一错误映射；
 * - **中间件**抛错 → 同样走统一错误映射（只包最后一个参数是不够的）；
 * - 未知异常 → 500 且不泄漏堆栈。
 */
import express from 'express';
import multer from 'multer';
import supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { installAsyncHandlerSupport, isAsyncHandlerSupportInstalled } from '../src/lib/asyncRouter.js';
import { AppError } from '../src/lib/errors.js';
import { errorHandler, notFound } from '../src/middleware/errorHandler.js';
import { createLogger } from '../src/logger.js';

/** 构造一个装配了异步错误补丁的最小应用。 */
function buildApp(): express.Express {
  installAsyncHandlerSupport();
  const app = express();
  const logger = createLogger({ level: 'error', format: 'json' });

  // ① 路由 handler 抛 AppError
  app.get('/boom-app-error', async () => {
    throw AppError.notFound('故意失败');
  });

  // ② 路由 handler 抛非 AppError
  app.get('/boom-plain-error', async () => {
    throw new Error('内部实现细节：secret-token-abc');
  });

  // ③ **中间件**（非最后一个参数）reject —— 只包最后一个参数会漏掉这里
  app.get(
    '/boom-middleware',
    async (_req, _res, _next) => {
      await Promise.resolve();
      throw AppError.forbidden({ capability: 'test' }, '中间件拒绝');
    },
    async (_req, res) => {
      res.status(200).json({ ok: true });
    },
  );

  // ④ 正常路由（对照组）
  app.get('/ok', async (_req, res) => {
    await Promise.resolve();
    res.status(200).json({ ok: true });
  });

  app.use(notFound());
  app.use(errorHandler(logger));
  return app;
}

describe('异步错误传递（Express 4 缺口）', () => {
  beforeAll(() => {
    // 与 `createApp` 一样：**先**装补丁，再创建任何 app / router。
    installAsyncHandlerSupport();
  });

  it('补丁确实安装在正确的对象上（express.Router / express.application）', () => {
    // 往 Router.prototype / Object.getPrototypeOf(app) 打补丁是**静默无效**的，
    // 这里断言补丁真的挂上了，防止再次退化成「请求静默挂起 30s」。
    expect(isAsyncHandlerSupportInstalled()).toBe(true);
  });

  it('路由 handler 抛 AppError → 进入统一错误映射，而不是挂起', async () => {
    const app = buildApp();
    const response = await supertest(app).get('/boom-app-error');
    expect(response.status).toBe(404);
    expect((response.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('路由 handler 抛普通异常 → 500 且不泄漏堆栈', async () => {
    const app = buildApp();
    const response = await supertest(app).get('/boom-plain-error');
    expect(response.status).toBe(500);
    const body = response.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).not.toContain('secret-token-abc');
  });

  it('**中间件** reject → 同样进入统一错误映射', async () => {
    const app = buildApp();
    const response = await supertest(app).get('/boom-middleware');
    expect(response.status).toBe(403);
    expect((response.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('正常路由不受补丁影响', async () => {
    const app = buildApp();
    const response = await supertest(app).get('/ok');
    expect(response.status).toBe(200);
    expect((response.body as { ok: boolean }).ok).toBe(true);
  });

  it('未知路由仍返回 404（notFound 未被补丁破坏）', async () => {
    const app = buildApp();
    const response = await supertest(app).get('/no-such-route');
    expect(response.status).toBe(404);
    expect((response.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('全局错误处理映射非法 JSON、请求体超限与 MulterError', async () => {
    const app = express();
    app.use(express.json({ limit: '32b' }));
    app.post('/json', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.post(
      '/upload',
      multer({ storage: multer.memoryStorage(), limits: { fileSize: 4, files: 1 } }).single('file'),
      (_req, res) => {
        res.status(200).json({ ok: true });
      },
    );
    app.use(errorHandler(createLogger({ level: 'error', format: 'json' })));

    const badJson = await supertest(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"a":');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.details.reason).toBe('invalid_json');

    const tooLarge = await supertest(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ pad: 'x'.repeat(128) }));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.details.reason).toBe('request_body_too_large');

    const tooManyFiles = await supertest(app)
      .post('/upload')
      .attach('file', Buffer.from('a'), 'a.txt')
      .attach('file', Buffer.from('b'), 'b.txt');
    expect(tooManyFiles.status).toBe(400);
    expect(tooManyFiles.body.error.details.reason).toBe('upload_invalid');

    const tooBigFile = await supertest(app)
      .post('/upload')
      .attach('file', Buffer.alloc(32, 1), 'big.bin');
    expect(tooBigFile.status).toBe(413);
    expect(tooBigFile.body.error.details.reason).toBe('file_too_large');
  });
});
