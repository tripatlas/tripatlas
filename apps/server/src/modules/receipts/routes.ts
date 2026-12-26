/**
 * 票据域路由。
 *
 * | 方法 | 路径 | 权限 |
 * |---|---|---|
 * | POST | `/api/plans/:planId/receipts` | `expense:create`（multipart，≤5MB，≤3 张/笔） |
 * | DELETE | `/api/plans/:planId/receipts/:receiptId` | `expense:update`（participant 仅自己付款账单） |
 * | GET | `/api/receipts/:receiptId` | 需登录（仅计划成员） |
 */
import { createReadStream, mkdirSync, statSync } from 'node:fs';

import { Router, type Request, type Response } from 'express';
import multer from 'multer';

import {
  blobRootForDataDir,
  sha256HexOfBytes,
  writeBlobBytes,
} from '../../blob/store.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { AppError } from '../../lib/errors.js';
import type { MemberRepository } from '../members/repository.js';
import type { ReceiptServiceDeps } from './service.js';
import {
  cleanupUploadedReceiptFiles,
  deleteReceipt,
  readReceipt,
  resolveReceiptFilePath,
  saveReceipts,
} from './service.js';

/** 允许的票据 MIME 类型与落盘扩展名。 */
const ALLOWED_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
};

function matchesSignature(mime: string, data: Buffer): boolean {
  if (mime === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (mime === 'image/png') {
    return (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      data.length >= 12 &&
      data.subarray(0, 4).toString('ascii') === 'RIFF' &&
      data.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'image/heic') {
    return data.length >= 12 && data.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  if (mime === 'application/pdf') return data.length >= 5 && data.subarray(0, 5).toString('ascii') === '%PDF-';
  return false;
}

/** 票据路由依赖。 */
export interface ReceiptRouteDeps extends ReceiptServiceDeps {
  /** 成员仓储。 */
  memberRepo: MemberRepository;
}

/**
 * 创建票据域路由。
 */
export function createReceiptsRouter(deps: ReceiptRouteDeps, rbac: RbacDeps): Router {
  const router = Router();
  const blobRoot = blobRootForDataDir(deps.dataDir);
  mkdirSync(blobRoot, { recursive: true });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 3 },
    fileFilter: (_req, file, cb) => {
      if (!(file.mimetype in ALLOWED_MIME)) {
        cb(new AppError(400, 'VALIDATION_FAILED', { mime: file.mimetype }, '不支持的票据文件类型'));
        return;
      }
      cb(null, true);
    },
  });

  router.post(
    '/plans/:planId/receipts',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:create'),
    upload.array('files', 3),
    async (req: Request, res: Response) => {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];
      if (files.length === 0) {
        throw AppError.validation({ files: '至少上传一个文件' }, '至少上传一个票据文件');
      }
      const member = await deps.memberRepo.findByPlanAndUser(String(req.params['planId']), req.user!.id);
      if (!member) throw AppError.forbidden({ capability: 'plan:membership' }, '你不是该旅行的成员');

      const expenseId = typeof req.body?.['expense_id'] === 'string' && req.body['expense_id'] ? req.body['expense_id'] : null;
      const stored: Array<{ originalname: string; mimetype: string; size: number; path: string; sha256: string }> = [];
      try {
        for (const file of files) {
          if (!matchesSignature(file.mimetype, file.buffer)) {
            throw new AppError(
              400,
              'VALIDATION_FAILED',
              { field: 'files', filename: file.originalname },
              '票据文件内容与类型不符',
            );
          }
          const bytes = new Uint8Array(file.buffer);
          const digest = sha256HexOfBytes(bytes);
          // 内容寻址 blob：临时文件 fsync → 校验大小与哈希 → 原子 rename；数据库提交是可见性切换点。
          const blob = writeBlobBytes(blobRoot, bytes, {
            expectedSha256: digest,
            expectedSize: file.size,
            maxBytes: 5 * 1024 * 1024,
          });
          stored.push({
            originalname: file.originalname,
            mimetype: file.mimetype,
            size: blob.byteSize,
            path: blob.path,
            sha256: blob.sha256,
          });
        }
        const created = await saveReceipts(
          deps,
          String(req.params['planId']),
          member.member_id,
          stored,
          expenseId,
          req.planRole ?? member.role,
        );
        res.status(201).json(created);
      } catch (error) {
        await cleanupUploadedReceiptFiles(deps, stored);
        throw error;
      }
    },
  );

  router.delete(
    '/plans/:planId/receipts/:receiptId',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:update'),
    async (req: Request, res: Response) => {
      const member = await deps.memberRepo.findByPlanAndUser(String(req.params['planId']), req.user!.id);
      if (!member) throw AppError.forbidden({ capability: 'plan:membership' }, '你不是该旅行的成员');
      await deleteReceipt(
        deps,
        String(req.params['planId']),
        req.planRole ?? member.role,
        member.member_id,
        String(req.params['receiptId']),
      );
      res.status(204).end();
    },
  );

  router.get(
    '/receipts/:receiptId',
    requireAuth(rbac),
    async (req: Request, res: Response) => {
      const receipt = await readReceipt(deps, String(req.params['receiptId']), req.user!.id);
      const filePath = resolveReceiptFilePath(deps, receipt);
      let size: number;
      try {
        size = statSync(filePath).size;
      } catch {
        throw AppError.notFound('票据文件已丢失');
      }
      res.setHeader('Content-Type', receipt.mime ?? 'application/octet-stream');
      res.setHeader('Content-Length', String(size));
      res.setHeader('Content-Disposition', `inline; filename="${receipt.id}${extensionForMime(receipt.mime)}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      const stream = createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).json({ error: { code: 'NOT_FOUND', message: '票据文件已丢失' } });
        else res.destroy();
      });
      stream.pipe(res);
    },
  );

  return router;
}

function extensionForMime(mime: string | null): string {
  return mime ? (ALLOWED_MIME[mime] ?? '') : '';
}
