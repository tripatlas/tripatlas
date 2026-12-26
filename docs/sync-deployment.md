# 同步服务端部署与客户端接入

本文描述 TripAtlas 同步服务端与客户端（当前正式支持 Android 与 Web）的 HTTPS 部署要求。字段与协议语义以 [sync-design.md](sync-design.md) 为准。

## 1. 受支持拓扑

- 仓库根 Docker Compose 默认只把服务端口发布到宿主机 `127.0.0.1`（SQLite 形态 `127.0.0.1:8080`，`postgres` profile `127.0.0.1:8081`）；`postgres` profile 必须设置非空 `POSTGRES_PASSWORD`（`db` 容器空口令拒绝启动）。Compose 的基础镜像固定 digest，三个服务启用 `no-new-privileges` 与 `cap_drop: ALL`（仅保留入口降权与目录属主修正所需的五项能力）。口令含 `@ : / # ? %` 等 URL 保留字符时，设置 `POSTGRES_PASSWORD_ENCODED` 为同一口令的 URL 编码形式，或在根 `.env` 显式提供完整且已 URL 编码的 `DATABASE_URL`；使用 `postgres` profile 时根 `.env` 不要保留 SQLite `file:` 的 `DATABASE_URL`。SQLite 与 PostgreSQL 形态不能原地切换，迁移方式见 [README](../README.md)。容器健康检查使用 `/readyz`，`/healthz` 为存活探针。
- 公网只暴露受支持的反向代理（Caddy 或 Nginx），由代理终止 TLS 并转发到同一主机或私有网络内的 TripAtlas 应用；生产环境必须经 HTTPS 反向代理对外提供访问，不要把默认的 8080 端口直接暴露到公网。
- 应用只监听回环或私有地址（`HOST=127.0.0.1` 或容器/VPN 私网地址，`PORT=8080`），不要将 Node 端口直接暴露到公网，也不要让代理通过明文网络跨主机连接应用。
- 单实例运行：服务端使用实例锁；不要在同一数据库上启动多个实例。
- `TRUST_PROXY=true` 仅在确实位于可信反向代理之后启用，并设置 `TRUSTED_PROXY_COUNT=1`（每增加一层受控代理递增）；不要对公网直连的实例启用。
- 生产环境（`NODE_ENV=production`）下全部 `/api` 路径（认证、同步、计划、草稿、票据、管理、AI、MCP、公开分享读取等，含 `OPTIONS` 预检；仅 `GET`/`HEAD /api/health` 健康探针除外）在 `req.secure` 为假时返回 `403 HTTPS_REQUIRED`。路径匹配前会归一化大小写、重复斜杠、点段与百分号编码（含重复编码），无法解码的路径同样拒绝。`req.secure` 取直接 TLS 或受信代理转发的 `X-Forwarded-Proto: https`（受 `TRUST_PROXY` 与 `TRUSTED_PROXY_COUNT` 约束，未受信来源伪造该头无效）；代理需正确转发协议（Caddy 自动处理，Nginx 设置 `X-Forwarded-Proto`）。
- 安全响应头由应用统一设置：所有响应带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: DENY` 与 CSP（API/静态资源为 `default-src 'none'; frame-ancestors 'none'`；Web 入口与公开分享页为 `default-src 'self'` 并显式允许内联样式/运行时、地图 SDK 的 `'unsafe-eval'`/`blob:` 及高德、腾讯已知域名（含 `*.gtimg.com` 瓦片与 `*.qpic.cn` 样式接口），见 `apps/server/src/middleware/securityHeaders.ts`）。HTTPS 请求（`req.secure` 为真，含受信代理转发的 `X-Forwarded-Proto: https`）额外下发 `Strict-Transport-Security: max-age=31536000; includeSubDomains`；代理层可保留相同 HSTS 作为兜底，但不要配置不同值。确认整站 HTTPS 可用后再启用长 `max-age`。
- 升级前先做一致性备份并停止旧实例，新版本启动时依次执行 `wait-for-db` 与 `migrate-cli`；不得让较早版本程序直接指向已前进的数据库，需要回退时停写并用升级前备份走受控恢复 CLI（`--backup <备份目录> --apply`）。SQLite 与 PostgreSQL 不可原地切换，也不可跨引擎恢复备份；迁移须新建目标引擎实例并用离线账号导入导出 CLI 按账号迁移。详见 [README](../README.md#部署升级回退与数据库切换)。

## 2. Caddy 示例

```caddyfile
sync.example.com {
    encode zstd gzip

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        -Server
    }

    reverse_proxy 127.0.0.1:8080
}
```

应用进程环境：

```text
NODE_ENV=production
HOST=127.0.0.1
PORT=8080
TRUST_PROXY=true
TRUSTED_PROXY_COUNT=1
CORS_ORIGINS=https://app.example.com
```

同源托管时省略 `CORS_ORIGINS`；Android WebView `fetch` 回退或本地调试需要时再按 §4 追加 `https://localhost`。

## 3. Nginx 示例

```nginx
server {
    listen 443 ssl http2;
    server_name sync.example.com;

    ssl_certificate     /etc/ssl/tripatlas/fullchain.pem;
    ssl_certificate_key /etc/ssl/tripatlas/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options nosniff always;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;
        proxy_read_timeout 180s;
        client_max_body_size 0;
    }
}
```

`/api/sync/v1/*` 的推送、绑定暂存与快照请求可能超过普通 JSON 体积，代理层不要套用更小的请求体限制或过短的读超时；应用自身负责鉴权、限流、配额与请求体上限。代理与回环/私网之间的 HTTP 转发不得跨越不可信网络。

## 4. CORS 来源

`CORS_ORIGINS` 是逗号分隔的精确来源白名单（scheme + host + port，不带路径或末尾斜杠）。空列表表示不允许任何跨域来源；Web 与 API 同源托管时浏览器请求不跨源，无需配置 `CORS_ORIGINS`。Web 前端部署在不同 origin 时，生产环境必须显式写入其实际 origin（如 `https://app.example.com`），例如：

```text
CORS_ORIGINS=https://app.example.com,https://localhost
```

- 只允许精确 origin，不使用 `*`；除预留宿主 WebView 本地来源（§4.1）与显式开发调试外，不要加入 `http://` 明文来源。MCP 端点 `POST /api/mcp` 同样只对白名单来源返回 `Access-Control-Allow-Origin` 与预检应答，不输出通配 `*`。
- 桌面应用、CLI 等非浏览器 MCP 客户端不执行浏览器 CORS 检查，凭 `Authorization: Bearer <token>` 直接访问即可；浏览器内 MCP 客户端需将其实际来源加入 `CORS_ORIGINS`。
- Android 端 WebView 的本地 origin 是 `https://localhost`（Capacitor 从包内资源加载），与开发机的 `http://localhost:<port>` 不同。正式 Android 包的账号、同步与平台请求走独立原生 `TriAtlasSyncHttp` 插件，不受 WebView CORS 限制；不要把 `https://localhost` 当作原生通道可用性的前提，也不要将其暴露给不受信任的 Web 页面。仅当使用 WebView 发起的跨域请求（开发期 fetch 回退、浏览器调试或本地测试服务）时，才将 `https://localhost` 加入白名单。
- 开发机的 `http://localhost:<port>` 仅在显式调试场景按实际端口加入，不写入生产配置。
- 来自不在白名单 origin 的 `OPTIONS` 预检返回 `403`；修改 `CORS_ORIGINS` 后需重启服务端。

## 4.1 预留客户端宿主来源（暂不纳入当前方案）

以下宿主骨架暂不纳入当前方案，来源配置保留供后续真机/桌面验收使用；后续补齐时以 Android 为能力基线。

- 桌面端（Tauri 2）加载包内 Web 资源，macOS 的 WebView 来源为 `tauri://localhost`，Windows/Linux 为 `http://tauri.localhost`。当桌面端以绝对 `VITE_API_BASE_URL` 访问独立部署的服务端且走 WebView `fetch` 时，需要把对应来源加入 `CORS_ORIGINS`（生产仍要求 HTTPS 服务端地址；同步通道本身由共享 Web 客户端经 HTTPS 发往服务端）。
- iOS 宿主（Capacitor）本地来源为 `capacitor://localhost`；后续正式包同步与在线扩展请求走 Swift `TriAtlasSyncHttp` 原生通道，不受 WebView CORS 限制。仅在 WebView 回退或调试场景下按需将本地来源加入白名单。
- 桌面端与 iOS 都不关闭系统 TLS 校验、不跟随跨源重定向、不把测试服务器地址写入包内；桌面端构建期通过 `VITE_API_BASE_URL` 注入部署地址，iOS 同步服务器地址由用户在应用内显式输入。

## 5. 客户端 TLS 与调试开关

- 客户端同步通道只接受 HTTPS；自签证书或证书链不受信任时，原生插件以 `TLS_ERROR` 失败并显示证书校验提示，不提供跳过证书校验的选项。测试环境请为测试域名配置受系统信任的证书（Android 测试构建可使用测试 CA 签发的证书；iOS 使用系统信任链）；不要为正式包加入放行自签证书的配置。
- 本地双端设备冒烟（`apps/mobile/scripts/sync-https-smoke.mjs`）是唯一例外且仅存在于测试构建：同一测试 CA 只通过 `apps/mobile/android/app/src/debug` 的 debug-only Network Security Config 信任（`src/main` 与 release 不包含测试 CA 或该信任配置），服务端与代理使用随机端口/临时数据目录，地址不进入包内。Android 17（API 37）本地网络保护会阻断应用访问 `10.0.2.2` 等本地地址，冒烟脚本使用仅 debug manifest 声明的 `ACCESS_LOCAL_NETWORK` 并在启动后 `pm grant`；release 不声明该权限，生产同步服务器应使用公网可达的 HTTPS 域名（而非 RFC1918/局域网地址）。
- 调试回环 HTTP 需要开发构建显式设置 `VITE_SYNC_ALLOW_INSECURE_LOCALHOST=true`，且只允许 `localhost` / `127.0.0.1` / `::1`；正式构建忽略该开关。
- 正式包不内置任何测试服务器地址；服务端地址由用户在设置内显式输入。
- 应用不接管系统代理或禁用 TLS 校验；原生同步通道禁止跨源重定向，3xx 响应直接拒绝，不向重定向目标转发 `Authorization` 头。

## 6. PostgreSQL SSL

- 生产 PostgreSQL 连接启用 `DB_SSL=true`；驱动对服务端证书执行严格校验（`rejectUnauthorized: true`）。
- 使用私有 CA 或自签服务端证书时，把 CA 证书放入受控文件并通过 Node 的 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` 提供给服务进程、备份/恢复 CLI 与 `pg_dump`/`pg_restore`；不要让数据库连接串跳过证书校验。
- PostgreSQL 的 `sslrootcert` 可通过 `DATABASE_URL` 参数配合 libpq 工具；Node 驱动使用系统信任库或 `NODE_EXTRA_CA_CERTS`。
- 连接主机名必须与数据库证书 SAN 匹配；不要通过关闭校验或把 `DB_SSL=false` 绕过证书错误。

## 7. 预留客户端宿主骨架（暂不纳入当前方案）

两端仅保留骨架代码与本地静态测试，不维护独立 CI 或发布流水线，也不进入正式发布流程；后续任务见 [TODO.md](../TODO.md#暂不纳入当前方案)。

- 桌面端骨架（Tauri 2）：`apps/desktop` 当前仅复用 `apps/web` 在线共享 UI 与宿主桥，尚未提供本地 SQLite、离线空间与同步能力，后续计划改用 Electron + 共享本地客户端运行时重构。
- iOS 宿主：`apps/ios` 使用 XcodeGen 工程（iOS 16+、Capacitor Swift Package、链接 `libsqlite3`），版本号由 `scripts/release/version.mjs` 从根 `package.json` 计算，经 `apps/ios/scripts/build.mjs` 以 `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` 注入。当前仅支持本地 macOS 构建验证；补齐原生插件、真机冒烟、签名与 App Store 分发后再恢复独立 iOS CI 与发布流程。
