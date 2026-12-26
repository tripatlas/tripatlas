# 第三方许可与署名说明

TripAtlas 项目源代码以 [MIT License](LICENSE) 发布。本文件汇总仓库内置或运行时分发的第三方数据、依赖与外部服务；各组件仍以其自身许可证/服务条款为准。

## 内置第三方数据

### Vonng/adcode（中国行政区划中心点数据）

- 用途：`packages/core/src/geo/chinaAdminCenters.ts` 内置的中国省级 / 地级行政区中心点（GCJ-02），用于城市 / 区域缺少坐标时的离线近似回退。
- 来源：<https://github.com/Vonng/adcode>（由高德行政区划公开数据整理）。
- 许可：[Creative Commons Attribution 4.0 International（CC BY 4.0）](https://creativecommons.org/licenses/by/4.0/)。
- 署名与改动说明：数据版权归 Vonng/adcode 及其贡献者所有；TripAtlas 仅提取省 34 条 + 地级 334 条行政区名称与中心点坐标，并以紧凑数组形式内置，未修改原始名称与坐标含义。

### models.dev 模型目录快照

- 用途：`packages/core/src/services/aiCatalog.generated.ts` 内置的模型推理强度档位、可关闭思考与输出上限等能力元数据；服务端也可在运行时从 `https://models.dev/api.json` 在线更新并缓存。
- 来源：<https://github.com/sst/models.dev> 与 <https://models.dev/api.json>。
- 许可：MIT License，Copyright (c) 2025 models.dev。
- 改动说明：TripAtlas 仅裁剪并压缩与能力判断相关的供应商/模型元数据生成快照；仓库内的 `npm run gen:ai-catalog -- --update` 可用于更新快照。

## npm 依赖

运行时与服务端依赖（包括 React、MUI、Emotion、React Router、dayjs、Leaflet、Express、multer、pg、zod、Capacitor 及社区 SQLite 插件等）以及开发/测试工具链按各自 `package.json` 声明的许可证分发，许可证文本见对应 npm 包（安装后位于 `node_modules/<包>/LICENSE`）。分发镜像或二进制产物时应保留随包附带的许可证与版权声明。

## 外部服务与在线内容

以下服务不随本仓库分发，启用相关能力时由部署方或用户直接访问并受其各自条款约束：

- **高德地图 / 腾讯位置服务**：在线地图 JS API、地图瓦片（包括示意地图使用的公开栅格瓦片）与服务端地理编码 WebService。
- **models.dev**：在线模型目录源（默认 `https://models.dev/api.json`）。
- **AI 模型服务**：用户或平台配置的 OpenAI 兼容、Anthropic Messages、Gemini generateContent 协议地址（如 OpenRouter 等）。
- **SMTP 邮件服务**：部署方在平台管理中配置的邮件发送通道。
- **GitHub Releases 与公开镜像**：Android 客户端更新检查、下载及镜像测速使用的公开分发线路。

第三方产品名称与商标归各自所有者所有，提及不构成背书或合作声明。
