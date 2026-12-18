# Changelog

## [0.2.0](https://github.com/tripatlas/tripatlas/compare/v0.1.0...v0.2.0) (2026-12-18)


### 新功能

* **backup:** 本地备份升级 v2 并长期兼容 v1 导入 ([df30b83](https://github.com/tripatlas/tripatlas/commit/df30b83dd15b83f1d3968c3284b63cf0869f5a56))
* **blob:** 增加内容寻址存储、上传暂存配额与旧票据对账迁移 ([0f843a0](https://github.com/tripatlas/tripatlas/commit/0f843a0567960704c855680664d48e075835a602))
* **core:** 引入空间绑定操作者上下文并执行核心服务权限守卫 ([2b95212](https://github.com/tripatlas/tripatlas/commit/2b9521216624bf5bb06baee1c94a71026a39a171))
* **core:** 限定绑定空间离线编辑范围并补齐只读与匿名成员守卫 ([b3b442e](https://github.com/tripatlas/tripatlas/commit/b3b442e581c676b05080075bf2d86c46fe2a7903))
* **data:** 统一行程版本、成员与附件模型 ([4e5657c](https://github.com/tripatlas/tripatlas/commit/4e5657cb04829abb4070167e408c3732ae39594a))
* **import:** 重做导入确认、草稿评审与放弃草稿流程 ([0089812](https://github.com/tripatlas/tripatlas/commit/0089812b918cd975156630b1a467be60d3bf0c1a))
* **itinerary:** 版本不可变改造并以 version_id 贯穿草稿、AI、MCP 与分享 ([708f8f4](https://github.com/tripatlas/tripatlas/commit/708f8f4f1ecc49fca9b54c59dcde58137b02e9c5))
* **local-data:** 增加本地同步元数据表并统一清空与备份剥离规则 ([14a3906](https://github.com/tripatlas/tripatlas/commit/14a3906668ba9a12bee5602ec04f3b27d1aff87c))
* **local-data:** 增加维护闸门并在备份恢复清空期间只读独占 ([eed95d5](https://github.com/tripatlas/tripatlas/commit/eed95d57971b6e41ab621fdb61e6fc3efb1f92f5))
* **mobile:** 关闭 Android 系统备份并隔离同步凭证命名空间 ([992026d](https://github.com/tripatlas/tripatlas/commit/992026d70782caf02b78903195a7cce099cd4460))
* **scripts:** 提供统一跨平台的 Node 一键启动脚本 ([74272cd](https://github.com/tripatlas/tripatlas/commit/74272cd7330ac0299c99e10f447992d4ac562858))
* **server:** 加固同步接口请求体、配额与限流 ([c615c7b](https://github.com/tripatlas/tripatlas/commit/c615c7b3b147b6dff02237c5c85cfa42232ce312))
* **server:** 命令层支持附件登记与墓碑删除 ([89c7e74](https://github.com/tripatlas/tripatlas/commit/89c7e7421c5e417036495606819c04e11852b7f8))
* **server:** 增加单实例锁、实例 epoch 恢复与一致性备份 ([0159aa4](https://github.com/tripatlas/tripatlas/commit/0159aa4f964e7c69692abc92924facc8578db39e))
* **server:** 增加历史回填命令行入口 ([d0a62df](https://github.com/tripatlas/tripatlas/commit/d0a62dfaf2ad6deded25ddbd238e09a272bbe828))
* **server:** 增加同步体检命令行 ([818775c](https://github.com/tripatlas/tripatlas/commit/818775c8fa73078a8a5edcb6494f01b0768fa7f1))
* **server:** 增加同步协议 blob 接口并实现历史回填 ([8343830](https://github.com/tripatlas/tripatlas/commit/8343830634af85b20f5c4ecd1364d2758fbd812f))
* **server:** 增加同步计划实体数量配额限制 ([6fd127e](https://github.com/tripatlas/tripatlas/commit/6fd127e7e3d1f36ddc5a9cf2bc8a1dcce5a06bf1))
* **server:** 实现计划彻底清除屏障与 epoch 提升 ([11a386b](https://github.com/tripatlas/tripatlas/commit/11a386b3c894de10c372cb7dda4396b0517b74e8))
* **server:** 生产环境强制 HTTPS 并脱敏错误日志 ([8939a60](https://github.com/tripatlas/tripatlas/commit/8939a6005491bb9d9fed46df293eb617d25dd4a8))
* **server:** 绑定流程增加附件暂存区与发布校验 ([2a8577b](https://github.com/tripatlas/tripatlas/commit/2a8577b02efa66c8f65355e393989a021a802b05))
* **server:** 落地同步计划库、设备凭证、命令层与同步协议 ([1948929](https://github.com/tripatlas/tripatlas/commit/19489295d0018595065f8f141bb30ba561930ad2))
* **sync:** 定义共享投影契约并修复搜索与分享缓存派生 ([8a032e4](https://github.com/tripatlas/tripatlas/commit/8a032e4d3e01964916efee2f486a32afa6b1dc3d))
* **sync:** 实现客户端同步协调器、core 同步端口与 SyncPort 装配 ([5eb534c](https://github.com/tripatlas/tripatlas/commit/5eb534c85670b27aa231e248fe02ea1a7887972b))
* **sync:** 实现绑定空间命令物化读模型并收敛组合命令事务 ([4e1f617](https://github.com/tripatlas/tripatlas/commit/4e1f6176cf1440e97685cb058a5c4a98f742b38e))
* **sync:** 新增共享同步内核与设计基线 ([3576524](https://github.com/tripatlas/tripatlas/commit/3576524cb1d9ab9ef2c120925b6af10407dd3230))
* **sync:** 补齐同步资格条件、能力矩阵与共享错误文案 ([18d2763](https://github.com/tripatlas/tripatlas/commit/18d2763bd3f70290b340ef8f764a1f982e2ab97c))
* **web:** 已绑定计划接入同步命令层与冲突界面 ([38b092a](https://github.com/tripatlas/tripatlas/commit/38b092a40f930742fa2ad3a803272738aaf80535))


### 问题修复

* **drafts:** 精简草稿与确认页文案并重做改动对比和评审预览 ([18ab7e5](https://github.com/tripatlas/tripatlas/commit/18ab7e56019e89724baec7a909cdfc9ddf4f5183))
* **drafts:** 重做草稿列表与确认页交互，阻止无改动升级版本 ([d5370d8](https://github.com/tripatlas/tripatlas/commit/d5370d83f7bc548bec8662cf41984474ab23e26f))
* **import:** 严格导入门禁、草稿对比与移动端滚动修复 ([d57195d](https://github.com/tripatlas/tripatlas/commit/d57195d5785695c1179dc79d8df59b322f71f3d3))
* **review:** 修复导入返回链路并重做草稿确认与差异定位 ([7c6fb4d](https://github.com/tripatlas/tripatlas/commit/7c6fb4dabc3b02b092059e93b3f087ff0d2cb7de))
* **server:** 加固迁移器与事务链路并修复并发竞态 ([ec53683](https://github.com/tripatlas/tripatlas/commit/ec536831863cc414b3c5c24923b92063662cccb2))
* **server:** 草稿采纳改为单事务并防止并发重复落版本 ([7d94a12](https://github.com/tripatlas/tripatlas/commit/7d94a12db33d7c8b5d9d2f90a52fcc1a78605406))
* **ui:** 优化移动端 Web 布局与交互 ([093ae07](https://github.com/tripatlas/tripatlas/commit/093ae0737617b44b4c9408b297f8827681219a7b))
* **ui:** 恢复行程吸顶页签并新增全屏地图跳转浮层 ([03d8901](https://github.com/tripatlas/tripatlas/commit/03d8901f86de40f21c6f72fc698d3a810c3fbc4a))
