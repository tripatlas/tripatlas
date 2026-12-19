# 本地模拟器 HTTPS 冒烟测试证书（仅测试，禁止用于生产或任何真实环境）

`apps/mobile/scripts/sync-https-smoke.mjs` 使用本目录证书在本机 `127.0.0.1`
启动 TLS 终止反向代理，供 Android 模拟器通过 `https://10.0.2.2:<port>` 访问。

- `ca.crt` / `ca.key`：自签名测试 CA（仅用于模拟器本地调试）。
- `server.crt` / `server.key`：由测试 CA 签发，SAN 为 `10.0.2.2`、`127.0.0.1`、`localhost`。
- 同一 `ca.crt` 仅以 debug-only Network Security Config 注入 debug APK
  （`apps/mobile/android/app/src/debug/res/raw/sync_smoke_ca.pem`）；
  release 构建不包含该证书与信任配置。
- 这些文件只用于本地设备冒烟，不随正式包发布，也不包含任何真实账号、测试地址或线上凭据。
