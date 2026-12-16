# 阶段 0 技术探针结果

> 目的：验证本地优先路线（WebView 内跑共享核心 + 原生 SQLite + 外部模型直连）可行后再迁移业务代码。
> 探针只使用探针表与测试场景，不包含任何业务实现或 platform 业务代码。

## 1. 环境

| 项 | 实测值 |
|---|---|
| Node / npm | Node 24.22.3 / npm 11.1.0（由 Node 22.14 原位替换升级） |
| Capacitor | core / cli / android 9.2.0（依赖范围 `^9.0.0`，锁定见 `package-lock.json`）；社区 SQLite 插件锁定 `9.0.0` |
| Android 构建 | AGP 9.4.1、Gradle 9.8.2、JDK 25（Android Studio 自带 JBR）、compileSdk/targetSdk 37、minSdk 26 |
| 构建工具 | Android Studio 2026.2.3、SDK Platform android-37.0、build-tools 36.0.0（构建时由 Gradle 自动解析依赖） |
| 运行环境 | AVD `Pixel_10a`（Android 17 / API 37，x86_64，Play Store 镜像） |

补充：

- 仓库路径包含非 ASCII 字符时，AGP 默认拒绝构建；`apps/mobile/android/gradle.properties` 已加入 `android.overridePathCheck=true`。CI 建议检出到纯 ASCII 路径。
- Hyper-V 动态端口保留范围会覆盖模拟器默认的 5554/5555，模拟器启动报 `too many emulator instances`；本机用显式端口启动即可：
  `emulator -avd Pixel_10a -ports 7400,7401 -no-window -no-snapshot-load -no-boot-anim -no-audio -gpu swiftshader_indirect`。
- 应用为 Capacitor WebView 壳 + 原生插件，App 内不启动 Node，也不启动本地 HTTP 服务。

## 2. 运行方式

```bash
# 在仓库根目录安装
npm install

# 构建移动端页面并同步到 Android 工程（Android 构建时 JAVA_HOME 指向 Android Studio 自带 JBR）
npm run build --workspace @tripatlas/mobile
cd apps/mobile && npx cap sync android
cd android && ./gradlew assembleDebug

# 安装到模拟器/设备并查看探针日志
adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb shell am start -W -n com.tripatlas.app/.MainActivity
adb logcat -v brief | grep "\[PROBE\]"
```

外部模型凭证写在本机 `apps/mobile/.env.local`（已被 `.gitignore` 忽略，模板见 `apps/mobile/.env.example`），不入库、不写进文档。

## 3. 驱动契约实测

同一份 `packages/local-data/src/contract.ts` 在 Node（`node:sqlite` 单测）与 Android 探针页（两种驱动）上运行：

| 检查项 | `node:sqlite`（单测） | 自写薄插件（系统 SQLite） | 社区插件 9.0.0（SQLCipher） |
|---|---|---|---|
| 引擎版本 | 3.54.1 | 3.50.6（AVD API 37 系统库） | 3.54.1（随包 SQLCipher） |
| 打开与版本 | 通过 | 通过 | 通过 |
| 迁移到最新（`PRAGMA user_version`） | 通过 | 通过 | 通过 |
| 重复迁移幂等 | 通过 | 通过 | 通过 |
| 参数绑定 CRUD（引号/中文） | 通过 | 通过 | 通过 |
| 事务提交可见 | 通过 | 通过 | 通过 |
| 事务抛错完全回滚 | 通过 | 通过 | 通过 |
| 迁移失败保留旧版本与数据 | 通过 | 通过 | 通过 |
| 单事务批量写入 10000 行（200 行/批） | 通过 | 通过（约 468–2020 ms，波动大） | 通过（约 716–2395 ms，波动大） |
| `VACUUM INTO` 备份可独立打开且行数一致 | 通过 | 通过（约 24–25 ms） | 通过（约 24 ms） |
| 契约总计（单次实测） | 通过 | 10/10，约 2.8–4.1 s | 10/10，约 1.0–3.5 s |

说明：时间为模拟器 + 软件 GPU 下的多次实测范围，仅用于同轮对比，不作为性能基线；两种驱动均支持 `VACUUM INTO` 一致性备份，不直接拷贝 WAL 数据库文件。

## 4. 持久化与启动

- 每次冷启动/杀进程重启在探针库追加一条 `session <时间>` 记录，并在启动时输出已有条数：
  - 首次安装启动：`persist.before=0` → `persist.after=1`
  - `am force-stop` 后重启：`persist.before=1` → `persist.after=2`
  - 再次重启：`persist.before=2` → `persist.after=3`
- 启动耗时（模拟器，非生产基线）：
  - `adb shell am start -W` 的 `TotalTime`：首次安装后约 6.5 s，后续杀进程重启约 4.4 s / 3.2 s。
  - 页面内 `boot.toDoubleRafMs`：约 0.9–1.0 s（包内资源加载 + 双 rAF 首屏）。
- 探针页可手动读取/写入 SQLite，数据在杀进程重启后仍在。

## 5. 外部模型直连

- 结论：WebView `fetch` 可直连 OpenRouter，无需平台服务端代理。
  - 模型 `nvidia/nemotron-3.5-super-vl:free`：HTTP 200，单次约 2.9 s，回复 `"ok"`。
  - 免费模型存在上游限流：`z-ai/glm-5.3:free` 等返回 429（`Provider returned error`）。这属于上游限流，不是 CORS 或网络不可达；AI 生成需按 429 单独展示并可重试/切换模型。
- OpenRouter 预检允许 `Access-Control-Allow-Origin: *` 与 `Authorization` 头。
- 另外实测：OpenCode 的免费模型接口在不带 OpenCode 客户端身份、无密钥直连时返回 429 `FreeUsageLimitError`（提示仅 OpenCode 客户端可用），因此不作为 App 直连方案。
- 探针阶段 key 通过构建期 `VITE_OPENROUTER_KEY` 注入调试包；正式实现必须改为用户在运行期填写并存入系统安全存储，不能打进发布包或日志。

## 6. 结论与待决事项

阶段 0 验收项均通过：不启动 Node/本地 HTTP 服务、SQLite 写入与重启持久化、事务/迁移回滚、一致性备份、外部模型直连、APK 构建。

驱动初步建议：

- **优先采用 `@capacitor-community/sqlite@9.0.0`**：随包自带 SQLCipher/SQLite 3.54.1，版本不随 Android 系统变化；`VACUUM INTO` 与事务语义已验证；可选加密能力。代价是引入原生 SQLCipher（有加密出口自分类合规提示）、包体增大、该大版本发布很新，需要锁精确版本并持续验证升级。
- **自写薄插件作为备选**：依赖系统 SQLite（AVD API 37 上是 3.50.6），零第三方原生依赖；但在 Android 8（API 26）设备上系统 SQLite 约 3.18，不支持 `VACUUM INTO`、UPSERT、窗口函数等，且版本随系统碎片化。若选这条路，需要自带新版本 SQLite/SQLCipher 或彻底避开这些语法并改用原生备份 API。另当前薄插件参数只绑定字符串/数字/null，不支持 BLOB。
- 待补验证：在 API 26 镜像/实机上复跑契约（当前只在 API 37 AVD 上执行）；release 构建（R8）冒烟；数据库异常中断/磁盘不足场景；原位备份恢复替换与附件随库一致性尚未实现；探针结果仅代表模拟器，不代表低端真机冷启动耗时。
