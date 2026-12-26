/**
 * 校验 Release Please 使用的 RELEASE_PLEASE_TOKEN。
 *
 * 用仓库 GITHUB_TOKEN 创建的 tag/Release 不会触发其它 workflow（如 release.yml），
 * 因此未配置 RELEASE_PLEASE_TOKEN 时明确失败，不静默回退到 GITHUB_TOKEN。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MISSING_TOKEN_MESSAGE =
  '缺少 Repository Secret RELEASE_PLEASE_TOKEN：GITHUB_TOKEN 创建的 tag 与 Release 不会触发 Release 工作流，请配置具备 contents 与 pull-requests 写权限的 PAT（或 GitHub App 令牌）。';

export function validateReleasePleaseToken(token) {
  const value = String(token ?? '').trim();
  if (!value) {
    return { ok: false, message: MISSING_TOKEN_MESSAGE };
  }
  return { ok: true, message: 'RELEASE_PLEASE_TOKEN 已配置，Release Please 创建的 tag 可触发 Release 工作流。' };
}

function main() {
  const result = validateReleasePleaseToken(process.env.RELEASE_PLEASE_TOKEN);
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
