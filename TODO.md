# TODO

本文件记录尚未完成的工作与后续设计边界。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)。

## Android 设备验收

- [ ] 在 API 37 模拟器上执行 `npm run device:smoke --workspace=@tripatlas/mobile -- --install --write --lifecycle --faults --low-storage`，确认升级失败、恢复事务回滚与低存储故障注入及其清理流程实测通过。
- [ ] 可选：增加定时模拟器流水线运行上述设备冒烟，不阻断主 CI。

## 后续单独设计

以下内容不属于当前首版本地运行链路，不在本地数据层预留空壳实现：

- [ ] 跨设备同步与可选远程服务端连接：单独设计协议、身份与数据合并规则；远程连接不能自动把本地空间变成账号离线档案。
- [ ] 浏览器端本地离线存储（例如 SQLite WASM/OPFS 适配器）。
- [ ] PC 桌面客户端与 iOS 客户端。
