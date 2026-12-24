/**
 * 设备凭证路由（由 Web 登录态管理；设备可凭本机设备凭证自行注销）。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | POST | `/api/auth/device-credentials` | Web 登录态（换取一个设备凭证） |
 * | POST | `/api/auth/device-logout` | 设备凭证（撤销当前设备凭证） |
 * | GET | `/api/me/device-credentials` | Web 登录态 |
 * | DELETE | `/api/me/device-credentials/:credentialId` | Web 登录态 |
 * | POST | `/api/me/device-credentials/:credentialId/rotate` | Web 登录态 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { AppError } from '../../lib/errors.js';
import { requireAuth, type AuthDeps } from '../../middleware/auth.js';
import { requireDeviceCredential } from '../../middleware/deviceAuth.js';
import { validateBody } from '../../middleware/validate.js';
import {
  listDeviceCredentials,
  registerDeviceCredential,
  revokeDeviceCredential,
  rotateDeviceCredential,
  type DeviceCredentialActor,
  type DeviceCredentialDeps,
} from './service.js';

/** 路由依赖。 */
export interface DeviceCredentialRouterDeps extends DeviceCredentialDeps {
  auth: AuthDeps;
}

const issueSchema = z
  .object({
    label: z.string().trim().max(60, '设备名称最长 60 个字符').optional(),
  })
  .strict();

function actorFrom(req: Request): DeviceCredentialActor {
  return {
    userId: req.user!.id,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId,
  };
}

/** 创建设备凭证管理路由。 */
export function createDeviceCredentialsRouter(deps: DeviceCredentialRouterDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.auth);
  const deviceAuth = requireDeviceCredential({ users: deps.auth.users, credentials: deps.credentials });

  router.post(
    '/auth/device-credentials',
    auth,
    validateBody(issueSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof issueSchema>;
      const issued = await registerDeviceCredential(deps, actorFrom(req), body);
      res.status(201).json(issued);
    },
  );

  router.post('/auth/device-logout', deviceAuth, async (req: Request, res: Response) => {
    const credentialId = req.deviceCredential?.id;
    if (!credentialId) throw AppError.unauthorized('设备凭证无效');
    await revokeDeviceCredential(deps, actorFrom(req), credentialId);
    res.status(204).end();
  });

  router.get('/me/device-credentials', auth, async (req: Request, res: Response) => {
    const items = await listDeviceCredentials(deps, req.user!.id);
    res.status(200).json({ items });
  });

  router.delete('/me/device-credentials/:credentialId', auth, async (req: Request, res: Response) => {
    await revokeDeviceCredential(deps, actorFrom(req), String(req.params['credentialId']));
    res.status(204).end();
  });

  router.post('/me/device-credentials/:credentialId/rotate', auth, async (req: Request, res: Response) => {
    const issued = await rotateDeviceCredential(deps, actorFrom(req), String(req.params['credentialId']));
    res.status(200).json(issued);
  });

  return router;
}
