# Android 本地数据保护

> 实现状态：系统备份关闭、迁移前备份、`TriAtlasSecure` 凭证命名空间与 `clearSyncCredentials` 工具已实现并接入移动端同步组合根（见 [sync-client-coordinator.md](sync-client-coordinator.md)）。

## 关闭系统备份与设备迁移

- `apps/mobile/android/app/src/main/AndroidManifest.xml`：
  - `android:allowBackup="false"`；
  - `android:fullBackupContent="@xml/backup_rules"`；
  - `android:dataExtractionRules="@xml/data_extraction_rules"`。
- `res/xml/backup_rules.xml`（Android 11 及以下全量备份）与 `res/xml/data_extraction_rules.xml`（Android 12+ 云备份与设备迁移）均排除 `root` / `file` / `database` / `sharedpref` / `external` 全部域，本地工作空间数据库、附件、凭据不进入系统云备份或设备换机迁移。

## 迁移前备份进入 no_backup 并纳入清理

- `TriAtlasSqlitePlugin` 新增原生方法：
  - `noBackupDir()`：返回/创建 `Context.getNoBackupFilesDir()/triatlas`（应用私有 `no_backup` 目录，Android 不会备份或迁移该目录）；
  - `pruneBackupFiles({ prefix, keep })`：按修改时间倒序仅保留最近 `keep` 份指定前缀文件，其余同步删除并返回删除数量。
- `apps/mobile/src/services.ts` 的 `backupBeforeMigration`：
  1. 仅在已有数据库且目标迁移版本更高时执行；
  2. 通过 `VACUUM INTO` 在 `no_backup/triatlas/triatlas_workspace_backup_before_v<target>_<ts>.db` 生成一致性副本，失败中止迁移（原库保持不变）；
  3. 调用 `pruneBackupFiles({ prefix: 'triatlas_workspace_backup_before_', keep: 3 })` 清理旧迁移备份，日志记录 `pruned=` 数量。

## TriAtlasSecure 凭证命名空间与最小化清理

- 原生 `TriAtlasSecurePlugin.remove` 改为 `commit()` 同步落盘，失败则 reject；新增 `keys()` 返回当前实例已有键列表（仅键名，不返回密文）。
- `apps/mobile/src/adapters/secureStore.ts`：
  - 保持既有 `ai.apiKey` 等本地键不变（`createNativeSecretStore()` 仍直接映射），避免升级丢失 AI Key；
  - 同步凭证使用 `sync:<instanceId>:<accountId>:<key>` 命名空间（`syncCredentialNamespace` 对两段 URI 编码），可用 `createScopedSecretStore(base, namespace)` 包装 `SecretStore`；
  - `clearSyncCredentials(store, scope?)` 仅删除指定 instance+account 或全部 `sync:` 前缀的键，返回删除数量；绝不触碰 `ai.*` 业务键。
- 退出登录、解绑与移除本机副本只清理同步凭证命名空间内对应键或全部 `sync:` 前缀键，本地数据、附件、绑定关系与 AI Key 均不受影响；`apps/mobile/src/adapters/syncCredentialStore.ts` 通过 `clearSyncCredentials` 完成清理并调用原生侧同步 `commit()` 落盘。

## SQLite 驱动与测试

- `apps/mobile/src/adapters/nativeDriver.ts` 与 `communityDriver.ts` 分别封装原生 `TriAtlasSqlite` 桥接与 `@capacitor-community/sqlite`，两者都通过串行队列隔离事务与查询，并在事务失败时执行回滚。
- `apps/mobile/test/sqliteDrivers.test.ts` 用 `node:sqlite` 模拟两种桥接的存储行为，对两套驱动运行 `runDriverContract`（打开、迁移幂等、迁移失败保留数据、参数化读写、事务提交/回滚、万行批量写入）以及本地全量迁移、并发事务串行化和回滚断言；`VACUUM INTO` 备份项由真机探针与 Node 驱动测试覆盖，模拟桥中标记为跳过。
