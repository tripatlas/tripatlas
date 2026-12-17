# TODO

本文件记录尚未完成的工作与后续设计边界。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)。

## Android 设备流程自动化与 CI

- [ ] 建立 GitHub Actions 持续集成：根校验、PostgreSQL 集成测试、服务端/Web/移动端构建与 Android debug APK 构建。
- [ ] 扩展 `apps/mobile/scripts/device-smoke.mjs`：增加 `--faults` 故障注入（升级失败、恢复事务中途失败、低存储写入失败），在可清数据的模拟器上隔离执行并保证清理；补充对应单测。
- [ ] 可选：增加定时模拟器流水线运行 `device:smoke --install --write --lifecycle --faults`。

## 后续单独设计

以下内容不属于当前首版本地运行链路，不在本地数据层预留空壳实现：

- [ ] 跨设备同步与可选远程服务端连接：单独设计协议、身份与数据合并规则；远程连接不能自动把本地空间变成账号离线档案。
- [ ] 浏览器端本地离线存储（例如 SQLite WASM/OPFS 适配器）。
- [ ] PC 桌面客户端与 iOS 客户端。
