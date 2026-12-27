import type { SqliteDriver, SqliteExecutor } from './driver.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
  /** 需要在事务内逐行处理数据时使用；在 statements 之后、写入 user_version 之前执行。 */
  readonly run?: (tx: SqliteExecutor) => Promise<void>;
}

export async function getUserVersion(executor: SqliteExecutor): Promise<number> {
  const rows = await executor.query<{ user_version: number }>('PRAGMA user_version');
  const value = rows[0]?.user_version;
  return typeof value === 'number' ? value : 0;
}

/**
 * 基于 PRAGMA user_version 的迁移器。
 * 每个版本在独立事务里执行并写入版本号；任一句失败整体回滚，原数据库与 user_version 保持不变。
 * 若数据库版本高于当前代码支持的最大版本，拒绝打开以避免旧代码破坏新版数据。
 */
export async function migrate(driver: SqliteDriver, migrations: readonly Migration[]): Promise<number> {
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i];
    if (!current) continue;
    if (!Number.isInteger(current.version) || current.version <= 0) {
      throw new Error(`迁移版本号必须为正整数：${current.version}`);
    }
    const previous = i > 0 ? ordered[i - 1] : undefined;
    if (previous && previous.version === current.version) {
      throw new Error(`迁移版本号重复：${current.version}`);
    }
  }

  const current = await getUserVersion(driver);
  const latest = ordered.at(-1)?.version ?? 0;
  if (current > latest) {
    throw new Error(
      `本地数据库版本 ${current} 高于当前应用支持的最高版本 ${latest}，请升级应用后再打开；请勿卸载或清除应用数据`,
    );
  }
  let applied = current;
  for (const migration of ordered) {
    if (migration.version <= current) continue;
    await driver.transaction(async (tx) => {
      for (const statement of migration.statements) {
        await tx.execute(statement);
      }
      if (migration.run) await migration.run(tx);
      await tx.execute(`PRAGMA user_version = ${migration.version}`);
    });
    applied = migration.version;
  }
  return applied;
}
