/**
 * Node/npm 定位、工作区依赖链接检查与构建。
 *
 * 统一通过 `node <npm-cli.js>` 调用 npm，不经过 npm.cmd / npm.ps1 / npm 包装脚本：
 * - Windows 上可绕开 PowerShell 执行策略与损坏的 npm.ps1；
 * - 三个平台执行同一份 npm CLI，参数与输出行为一致。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** 要求 Node 24+，与 package.json engines 保持一致。 */
export function assertNodeVersion(version = process.versions.node) {
  const major = Number.parseInt(String(version).split('.')[0], 10);
  if (!Number.isInteger(major) || major < 24) {
    throw new Error(`需要 Node.js 24 或更高版本，当前为 v${version}。`);
  }
}

/**
 * 定位随 Node 安装的 npm-cli.js。
 *
 * @param {string} [nodeExecutable] 当前 Node 可执行文件路径。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {string} npm-cli.js 绝对路径。
 */
export function findNpmCli(nodeExecutable = process.execPath, env = process.env) {
  const nodeDir = path.dirname(nodeExecutable);
  const candidates = [
    env.npm_execpath && /npm-cli\.js$/i.test(env.npm_execpath) ? env.npm_execpath : null,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter((candidate) => typeof candidate === 'string');

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 npm-cli.js，请确认 Node.js 24+ 与 npm 已完整安装。');
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

/**
 * 读取根 package.json 的 workspaces 配置并展开工作区包。
 *
 * @param {string} repoRoot 仓库根目录。
 * @returns {{ name: string, dir: string }[]} 工作区包名称与目录。
 */
export function discoverWorkspacePackages(repoRoot) {
  const rootPackagePath = path.join(repoRoot, 'package.json');
  if (!existsSync(rootPackagePath)) return [];
  const rootPackage = readJson(rootPackagePath);
  const rawWorkspaces = Array.isArray(rootPackage.workspaces)
    ? rootPackage.workspaces
    : rootPackage.workspaces?.packages ?? [];
  const packages = [];
  const seen = new Set();

  const addPackageAt = (dir) => {
    const pkgPath = path.join(dir, 'package.json');
    if (!existsSync(pkgPath)) return;
    let pkg;
    try {
      pkg = readJson(pkgPath);
    } catch {
      return;
    }
    if (typeof pkg.name !== 'string' || pkg.name === '' || seen.has(pkg.name)) return;
    seen.add(pkg.name);
    packages.push({ name: pkg.name, dir: path.resolve(dir) });
  };

  for (const workspace of rawWorkspaces) {
    if (typeof workspace !== 'string') continue;
    if (workspace.endsWith('/*')) {
      const baseDir = path.join(repoRoot, workspace.slice(0, -2));
      if (!existsSync(baseDir)) continue;
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) addPackageAt(path.join(baseDir, entry.name));
      }
    } else {
      addPackageAt(path.join(repoRoot, workspace));
    }
  }
  return packages;
}

/**
 * 找出 node_modules 中缺失的 workspace 自链接。
 *
 * npm workspaces 用 node_modules/@tripatlas/<pkg> 链接指向 packages/*、apps/*；
 * 缺少时构建 bundler 会解析不到内部包（例如新加入的 @tripatlas/sync）。
 *
 * @param {string} repoRoot 仓库根目录。
 * @param {string} [nodeModulesDir=path.join(repoRoot, 'node_modules')] node_modules 路径。
 * @returns {string[]} 缺失的包名列表。
 */
export function missingWorkspaceLinks(repoRoot, nodeModulesDir = path.join(repoRoot, 'node_modules')) {
  const missing = [];
  for (const workspace of discoverWorkspacePackages(repoRoot)) {
    const linkPath = path.join(nodeModulesDir, ...workspace.name.split('/'));
    if (!existsSync(linkPath)) missing.push(workspace.name);
  }
  return missing;
}

function formatCommand(command, args) {
  return [command, ...args].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ');
}

function runCommand(command, args, { cwd, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(`无法执行命令 ${formatCommand(command, args)}：${result.error.message}`);
  }
  if (result.status !== 0) {
    const suffix = result.signal ? `（被信号 ${result.signal} 终止）` : `（退出码 ${result.status}）`;
    throw new Error(`命令执行失败${suffix}：${formatCommand(command, args)}`);
  }
}

/**
 * 检查并按需补齐 workspace 依赖链接。
 *
 * @param {{ repoRoot: string, npmCli: string, skipInstall?: boolean, log?: (line: string) => void }} options
 */
export function ensureWorkspaceDependencies({ repoRoot, npmCli, skipInstall = false, log = console.log }) {
  const nodeModulesDir = path.join(repoRoot, 'node_modules');
  const missing = missingWorkspaceLinks(repoRoot, nodeModulesDir);
  if (missing.length === 0) return { installed: false, missing: [] };

  if (skipInstall) {
    throw new Error(
      `缺少工作区依赖链接：${missing.join('、')}。请先运行 npm install，或去掉 --skip-install。`,
    );
  }

  const hasNodeModules = existsSync(nodeModulesDir);
  const args = hasNodeModules
    ? ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false']
    : ['ci', '--no-audit', '--no-fund'];
  log(
    `[启动] 检测到依赖链接不完整（${missing.join('、')}），正在${hasNodeModules ? '补齐依赖链接' : '执行 npm ci'}…`,
  );
  runCommand(process.execPath, [npmCli, ...args], { cwd: repoRoot });

  const stillMissing = missingWorkspaceLinks(repoRoot, nodeModulesDir);
  if (stillMissing.length > 0) {
    throw new Error(`依赖安装完成后仍缺少工作区链接：${stillMissing.join('、')}。`);
  }
  return { installed: true, missing };
}

/**
 * 依次构建服务端和 Web。内部包（core/ui/local-data/sync）直接导出 TypeScript 源码，无需单独构建。
 *
 * @param {{ repoRoot: string, npmCli: string, skipBuild?: boolean, log?: (line: string) => void }} options
 */
export function buildWorkspaces({ repoRoot, npmCli, skipBuild = false, log = console.log }) {
  if (skipBuild) {
    log('[启动] 已跳过构建（--skip-build）。');
    return;
  }
  log('[启动] 构建服务端…');
  runCommand(process.execPath, [npmCli, 'run', 'build', '--workspace=@tripatlas/server'], { cwd: repoRoot });
  log('[启动] 构建 Web…');
  runCommand(process.execPath, [npmCli, 'run', 'build', '--workspace=@tripatlas/web'], { cwd: repoRoot });
}
