/**
 * Web 附件写路径：已绑定计划上传 blob 后提交 attachment.add 命令，
 * 删除走 attachment.delete 命令，下载优先走成员鉴权的附件内容端点。
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deleteAttachment,
  downloadReceipt,
  uploadReceipt,
} from '../src/services/http/onlineApi';

interface Recorded {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(
  handler: (method: string, path: string, body: unknown) => Response | Promise<Response>,
): Recorded[] {
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const headers = Object.fromEntries(
        Object.entries((init?.headers as Record<string, string> | undefined) ?? {}),
      );
      let body: unknown;
      if (typeof init?.body === 'string') body = JSON.parse(init.body) as unknown;
      else if (init?.body instanceof ArrayBuffer) body = new Uint8Array(init.body);
      recorded.push({ method, path: parsed.pathname, body, headers });
      return handler(method, parsed.pathname, body);
    }),
  );
  return recorded;
}

const baseline = {
  plan_id: 'plan-1',
  library_id: 'lib-1',
  epoch: 1,
  library_seq: 3,
  revision: 7,
  projection_etag: 'sha256:etag',
  tokens: {
    'expense/e1/revision': 'tok-rev',
    'attachment/att-1/lifecycle': 'tok-life',
  },
  registers: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 附件同步命令路径', () => {
  it('已绑定计划逐文件上传 blob 后提交 attachment.add，不调用旧票据上传路由', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    let blobUploads = 0;
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands/attachments/blobs') {
        blobUploads += 1;
        return jsonResponse({ sha256: sha, byte_size: bytes.byteLength, mime_type: 'image/png' }, 201);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ attachment_id: 'att-1', expense_id: 'e1', attachment_ids: ['att-1'], sha256: sha });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const file = new File([bytes], 'receipt.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
    const receipts = await uploadReceipt('plan-1', 'e1', [file]);
    expect(blobUploads).toBe(1);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      expense_id: 'e1',
      file_name: 'receipt.png',
      mime: 'image/png',
      size_bytes: 4,
      sha256: sha,
    });
    expect(receipts[0]!.id).toBeTruthy();
    expect(receipts[0]!.url).toContain('/sync-commands/attachments/');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands/attachments/blobs',
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const command = calls[3]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
    };
    expect(command.command).toBe('attachment.add');
    expect(command.base_revision_id).toBe('7');
    expect(command.payload).toMatchObject({
      expense_id: 'e1',
      file_name: 'receipt.png',
      mime_type: 'image/png',
      byte_size: 4,
      sha256: sha,
    });
    expect(command.payload['attachment_id']).toEqual(expect.any(String));
  });

  it('未绑定计划走旧 multipart 上传接口', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(
          { error: { code: 'CONFLICT', message: '未绑定', details: { reason: 'plan_not_bound' } } },
          409,
        );
      }
      if (method === 'POST' && path === '/api/plans/plan-1/receipts') {
        return jsonResponse([{ id: 'old-1', expense_id: 'e1', file_name: 'a.png' }], 201);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });
    const receipts = await uploadReceipt('plan-1', 'e1', [new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })]);
    expect(receipts[0]!.id).toBe('old-1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/receipts',
    ]);
  });

  it('删除附件提交 attachment.delete 命令并携带修订与生命周期令牌', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ expense_id: 'e1', attachment_id: 'att-1', attachment_ids: [] });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });
    await deleteAttachment('plan-1', 'e1', 'att-1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const command = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(command.command).toBe('attachment.delete');
    expect(command.payload).toEqual({ expense_id: 'e1', attachment_id: 'att-1' });
    expect(command.base_tokens).toEqual({
      'expense/e1/revision': 'tok-rev',
      'attachment/att-1/lifecycle': 'tok-life',
    });
  });

  it('下载优先走成员鉴权的附件内容端点，404 时回退旧票据端点', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/attachments/att-1/content') {
        return new Response('new-bytes', { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (method === 'GET' && path === '/api/receipts/att-1') {
        return new Response('old-bytes', { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });
    const blob = await downloadReceipt('att-1', 'plan-1');
    expect(blob.size).toBe('new-bytes'.length);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/attachments/att-1/content',
    ]);

    calls.length = 0;
    installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/attachments/att-2/content') {
        return jsonResponse({ error: { code: 'NOT_FOUND', message: '不存在' } }, 404);
      }
      if (method === 'GET' && path === '/api/receipts/att-2') {
        return new Response('legacy-bytes', { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });
    const fallback = await downloadReceipt('att-2', 'plan-1');
    expect(fallback.size).toBe('legacy-bytes'.length);
  });
});
