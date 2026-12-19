/**
 * 能力清单路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | GET | `/api/capabilities` | 账号会话或设备凭证 |
 *
 * 服务端是开放了哪些在线扩展能力的权威；端侧把宿主基础能力与本清单取并集后裁剪导航与页面。
 * 未绑定的本地空间不调用本接口，继续使用静态本地能力档案。
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';

import {
  createCapabilityProfile,
  type AppFeature,
  type ServerCapabilityManifest,
} from '@tripatlas/core';

import { AppError } from '../../lib/errors.js';
import { requireAuth, extractBearer, type AuthDeps } from '../../middleware/auth.js';
import { requireDeviceCredential } from '../../middleware/deviceAuth.js';
import type { UserRepository } from '../auth/repository.js';
import type { DeviceCredentialRepository } from '../deviceCredentials/repository.js';
import type { MemberRepository } from '../members/repository.js';
import { capabilitiesOf } from '../../lib/capabilities.js';

/** 服务端当前开放的在线扩展能力；端侧本地能力（地图/本地导出等）由宿主档案保留。 */
const SERVER_APP_FEATURES: readonly AppFeature[] = Object.freeze([...createCapabilityProfile('cloud').features]);

/** 能力清单路由依赖。 */
export interface CapabilitiesRouterDeps {
  auth: AuthDeps;
  users: UserRepository;
  credentials: DeviceCredentialRepository;
  members: MemberRepository;
}

function requireEitherIdentity(deps: CapabilitiesRouterDeps): RequestHandler {
  const sessionAuth = requireAuth(deps.auth);
  const deviceAuth = requireDeviceCredential({ users: deps.users, credentials: deps.credentials });
  return (req, res, next) => {
    const token = extractBearer(req);
    if (token?.startsWith('ttd_')) {
      deviceAuth(req, res, next);
      return;
    }
    sessionAuth(req, res, next);
  };
}

/** 创建能力清单路由。 */
export function createCapabilitiesRouter(deps: CapabilitiesRouterDeps): Router {
  const router = Router();
  const auth = requireEitherIdentity(deps);

  router.get('/capabilities', auth, async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const memberships = await deps.members.listByUser(user.id);
    const manifest: ServerCapabilityManifest = {
      features: SERVER_APP_FEATURES,
      account: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        platform_role: user.platform_role,
      },
      plan_capabilities: memberships.map((member) => ({
        plan_id: member.plan_id,
        role: member.role,
        capabilities: capabilitiesOf(member.role),
      })),
    };
    res.status(200).json(manifest);
  });

  return router;
}
