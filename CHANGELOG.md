# Changelog

## [1.5.1](https://github.com/tripatlas/tripatlas/compare/v1.5.0...v1.5.1) (2026-12-31)


### 问题修复

* **mobile:** 清理被覆盖的共享样式，让移动端构建符合体积预算 ([c1e2a1c](https://github.com/tripatlas/tripatlas/commit/c1e2a1cc8d1c12082e83c1a2171c40e4a0127ef8))
* **web:** 隔离行程与预算地图筛选，统一卡片交互并优化草稿与记账反馈 ([9dbbd44](https://github.com/tripatlas/tripatlas/commit/9dbbd44007e2eb7ea8c6001e7351f88ed68ca64a))

## [1.5.0](https://github.com/tripatlas/tripatlas/compare/v1.4.0...v1.5.0) (2026-12-31)


### 新功能

* **ai:** 独立维护原厂默认思考强度，支持服务端热更新并补齐主流型号依据 ([ab5e168](https://github.com/tripatlas/tripatlas/commit/ab5e1687255322bfa9b5845b905440d613ee6be4))


### 问题修复

* **ai:** 统一生效目录的模型识别，按原厂证据和家族共识展示默认思考强度 ([cc8365d](https://github.com/tripatlas/tripatlas/commit/cc8365dbb59066f3001b06b261d788f8ee3bafd1))

## [1.4.0](https://github.com/tripatlas/tripatlas/compare/v1.3.2...v1.4.0) (2026-12-31)


### 新功能

* **ai:** 展示站点声明的默认思考强度，区分原厂参考值与实际请求 ([ff9c6a8](https://github.com/tripatlas/tripatlas/commit/ff9c6a853d4490dc422e679368c37e418a460ee7))

## [1.3.2](https://github.com/tripatlas/tripatlas/compare/v1.3.1...v1.3.2) (2026-12-30)


### 问题修复

* **ui:** 为 Anthropic 和 Google Gemini 协议标明兼容，避免误解为仅限官方服务 ([4622377](https://github.com/tripatlas/tripatlas/commit/462237734ed59623e3536ef0b26cef0e8c9fba61))
* **ui:** 将协议名称简化为 Gemini 兼容 ([206489d](https://github.com/tripatlas/tripatlas/commit/206489dcaff2803b523b00d56d19a47723d1dc77))

## [1.3.1](https://github.com/tripatlas/tripatlas/compare/v1.3.0...v1.3.1) (2026-12-30)


### 问题修复

* **ai:** 支持三种兼容网关的思考强度配置，避免目录加载时重置档位并精简平台说明 ([5bde0c7](https://github.com/tripatlas/tripatlas/commit/5bde0c7e8f6b5fc59bc9895214f4e5f7308d5be2))

## [1.3.0](https://github.com/tripatlas/tripatlas/compare/v1.2.4...v1.3.0) (2026-12-30)


### 新功能

* **budget:** 按阶段复盘可比支出并追溯原账单 ([b69c559](https://github.com/tripatlas/tripatlas/commit/b69c559f0c1d127a43aa6a2428511b8a77903a4c))
* **expenses:** 优先展示最近流水，支持单笔分摊核对与记账后原位查看 ([72d61ee](https://github.com/tripatlas/tripatlas/commit/72d61eec927f5c09647ab564d9b7642351842b2b))
* **itinerary:** 突出路书时间线并支持地图选站与原位返回 ([0c9da95](https://github.com/tripatlas/tripatlas/commit/0c9da95f22ccb03a5b57c0332fba07cf4f8d165f))
* **mobile:** 核验离线行程与可见附件并按空间提示待发送数量 ([91644ae](https://github.com/tripatlas/tripatlas/commit/91644ae59855397f5f2b0b43b7d8f056f6170061))
* **plans:** 预览平移日期并用脱敏路线独立创建计划 ([d108507](https://github.com/tripatlas/tripatlas/commit/d1085075e87fb4f25251f255d2672f9c2c0cad48))
* **server:** 登录后只读预览团队邀请并阻止加入回收站计划 ([8b310e9](https://github.com/tripatlas/tripatlas/commit/8b310e921c98155de721257f8706ac7561f8b4a4))
* **share:** 创建链接前按公开页规则预览分享范围 ([d8b7e27](https://github.com/tripatlas/tripatlas/commit/d8b7e2736f2cbccbbe3e9da8aef959426199cd55))
* **ui:** 加入团队前展示计划名和角色，防止误接受失效或其他账号的邀请 ([0e28eec](https://github.com/tripatlas/tripatlas/commit/0e28eec18b796ad5f591614a2e0bd4aa3eb80462))
* **ui:** 按出行阶段展示计划，首次定位今天并保留会话内的行程位置 ([e19a4c9](https://github.com/tripatlas/tripatlas/commit/e19a4c92cb431477b7262cd22949923a41be058b))
* **ui:** 支持逐处审阅草稿并在查看当天行程后返回原处 ([7e9fb3a](https://github.com/tripatlas/tripatlas/commit/7e9fb3ac1a0c3aa1d3484ef070d985e18e8d194a))
* **ui:** 统一行程与草稿的地点地图入口并保留编辑位置 ([37581d8](https://github.com/tripatlas/tripatlas/commit/37581d8d14cb50d0175d774b0fa3b5f902d47216))
* 打通行程快记与详细分摊并支持安全重试 ([f3e47c0](https://github.com/tripatlas/tripatlas/commit/f3e47c0bcd17b7be30c8625cbc93a8a90745d36e))


### 问题修复

* **core:** 保留公开行程的交通方式标签 ([dea3d23](https://github.com/tripatlas/tripatlas/commit/dea3d237381f267cf59116e21c1ae54cd4d47627))
* **core:** 按成员可见范围汇总本地计划支出 ([32e7541](https://github.com/tripatlas/tripatlas/commit/32e7541a4e5a4305e76262a805a45510e2102af6))
* **core:** 补齐费用分类按钮初始选中状态，使挂载前后结构一致 ([09bd0ed](https://github.com/tripatlas/tripatlas/commit/09bd0ed8176b0643db1f301ee229687529f6825a))
* **expenses:** 统一结算可信状态并同步成员确认 ([55c0a19](https://github.com/tripatlas/tripatlas/commit/55c0a19e96ee6a3767bba7f0f4b49224aa6acae1))
* **import:** 防止旧文件覆盖输入并在采用结果不明时核对生效版本 ([5410510](https://github.com/tripatlas/tripatlas/commit/541051039a6c28838988728937efba9d2d4c245c))
* **mobile:** 接受邀请后同步可读副本并区分账号和匿名成员 ([cb786a2](https://github.com/tripatlas/tripatlas/commit/cb786a2a3119a76c6e5847503927a1e8ba56d47e))
* **mobile:** 离线冷启动恢复绑定账号身份，联网后自动重连同步 ([f26c5c2](https://github.com/tripatlas/tripatlas/commit/f26c5c2743eea8a59146093c971420f9a35e282b))
* **mobile:** 限定同步凭证清理范围，避免同名账号误删其他空间凭证 ([f6531a3](https://github.com/tripatlas/tripatlas/commit/f6531a30f5baa390c0e4b96300f6bf1496366de2))
* **server:** 按当前成员权限裁剪账单、幂等回执及票据读取 ([4f5f763](https://github.com/tripatlas/tripatlas/commit/4f5f763e244409679c8b587458b5c60b6f86f1a8))
* **sync:** 统一账单冲突识别，避免未解决冲突时误确认结清 ([e49e7b2](https://github.com/tripatlas/tripatlas/commit/e49e7b2846838643fa897b38676e135f75656262))
* **sync:** 采纳或应用草稿时同步返回日，避免覆盖并发改期 ([689ab57](https://github.com/tripatlas/tripatlas/commit/689ab57831ab187d3b9a50d147957d4559c8d820))
* **ui:** 为窄屏行程正文腾出空间并按目录内容调整地图高度 ([9b416b8](https://github.com/tripatlas/tripatlas/commit/9b416b80da33d835e73658b37e7bc39bae9ad841))
* **ui:** 优先展示冲突摘要与预览，区分读屏操作并折叠技术详情 ([8573c2e](https://github.com/tripatlas/tripatlas/commit/8573c2e2b21739c6334261df6ea9a306c88cbbcf))
* **ui:** 优化预算与导入布局，修正触控范围和跨操作残留反馈 ([c8aa4ec](https://github.com/tripatlas/tripatlas/commit/c8aa4ec2199e7089e6e84b69efc4d7dd814da0e6))
* **ui:** 保存计划资料期间锁定编辑以免后续输入丢失 ([cc937b9](https://github.com/tripatlas/tripatlas/commit/cc937b9e78b310e34a483437f0d7186c290adab8))
* **ui:** 保留草稿预加载后的基准对比结果与失败重试入口 ([9b82c52](https://github.com/tripatlas/tripatlas/commit/9b82c52e6bad8277f2d5a24a424c2ef5b3d05334))
* **ui:** 修正键盘遮挡与草稿标记，补齐快记、分享和冲突状态验证 ([446984f](https://github.com/tripatlas/tripatlas/commit/446984fcd71c1a0982f2d776f9be489e6ba9aae2))
* **ui:** 关闭计划操作弹窗后在下一帧恢复原卡片焦点 ([51cfadd](https://github.com/tripatlas/tripatlas/commit/51cfaddbd25f2e80527c3884f41d8fe5c3347fc1))
* **ui:** 区分个人与团队账单并支持行程外筛选和清除条件 ([862eab0](https://github.com/tripatlas/tripatlas/commit/862eab025e9d0f843b8902627b9c88abb5ff41fa))
* **ui:** 区分连接成功与配置保存状态，精简登录和计划列表提示 ([d537fa8](https://github.com/tripatlas/tripatlas/commit/d537fa8ee4db2a13f6aeb753af1a104e23f9ec25))
* **ui:** 去除单项阶段重复预算并区分账单主次金额 ([13c86f3](https://github.com/tripatlas/tripatlas/commit/13c86f358722c6a809fd5a0c987fc044bab0f3cd))
* **ui:** 合并跨天移动并保留草稿审阅位置与键盘焦点 ([3a861f3](https://github.com/tripatlas/tripatlas/commit/3a861f3d051f292559acabfe7a8c305ea039a44f))
* **ui:** 合并重复定位入口并按到访时段单选，修正草稿底栏和预算筛选间距 ([7a2efec](https://github.com/tripatlas/tripatlas/commit/7a2efec88c7bbdf65c24adebaed41c519428b2f5))
* **ui:** 在存档预览和恢复确认中展示时间与来源，避免选错同名存档 ([e181189](https://github.com/tripatlas/tripatlas/commit/e1811899d38f93864101e68ba91a9f89e02470b0))
* **ui:** 存档删除前展示秒级时间和来源，避免长名称截断与同名误删 ([c95cc80](https://github.com/tripatlas/tripatlas/commit/c95cc80e42f44576599a9b828ec9418c7992b93f))
* **ui:** 完整显示计划名称，让连续快记与跨页操作反馈保持可见 ([b4c55a2](https://github.com/tripatlas/tripatlas/commit/b4c55a25727af4437402ed8b7b0c04103b26ac2c))
* **ui:** 定位草稿日备注时展开原文并区分清空前后 ([4742c9a](https://github.com/tripatlas/tripatlas/commit/4742c9a82ff5a256ac040ee3669d4943e42fa8a9))
* **ui:** 恢复和清空前核对目标空间并提示缺件和待收尾状态 ([c17e534](https://github.com/tripatlas/tripatlas/commit/c17e534325f8a7702028614353b765129553b98d))
* **ui:** 手机快记和记账退出前确认未保存修改，补充防误触回归 ([ce488e9](https://github.com/tripatlas/tripatlas/commit/ce488e9968a93ba3f016093eb87a682596111eef))
* **ui:** 按实际恢复结果提示存档状态并只保留最近一次有效变更的撤销入口 ([f2db708](https://github.com/tripatlas/tripatlas/commit/f2db70851447c6d725bd5b24c600fcd7b02a5b1a))
* **ui:** 按权限展示分享操作并支持口令冷却后手动重试 ([25a1ab5](https://github.com/tripatlas/tripatlas/commit/25a1ab568c89eca00fc02782d901d24db4db6f99))
* **ui:** 收紧手机记账抽屉并修正通知位置和撤销时限 ([0947af5](https://github.com/tripatlas/tripatlas/commit/0947af5cc203e7b051d3d834086ee19262e493d8))
* **ui:** 无日期行程保留节点快记并在补日期后刷新整日记账入口，避免账单无法归入当天 ([2fda17f](https://github.com/tripatlas/tripatlas/commit/2fda17fb2996bc4590e3da78023a314bf2e410a3))
* **ui:** 无日期行程按唯一有效节点归集快记以免漏记小计 ([401735c](https://github.com/tripatlas/tripatlas/commit/401735c30393906ff65bb4a30d8ca56f1ac50c24))
* **ui:** 稳定记账结算摘要并统一手机记账抽屉与操作提示 ([3715051](https://github.com/tripatlas/tripatlas/commit/371505191909425553fc3020a74ce58874883ff9))
* **ui:** 绑定切换后重新订阅路由并补齐弱网导入回归 ([30cc627](https://github.com/tripatlas/tripatlas/commit/30cc627e6f38c8dfa9013dca492dd0f45b03d493))
* **ui:** 结算阶段汇总按可用宽度排列，避免大额差额断行和阶段名挤压 ([2386ad1](https://github.com/tripatlas/tripatlas/commit/2386ad16a231f9c303eccea2ee8a045e7dbbfef0))
* **ui:** 统一操作层级与触控尺寸，消除行程和分摊误触 ([0763fed](https://github.com/tripatlas/tripatlas/commit/0763fed7589713d5a2480d2ab9faaabb670f2e51))
* **ui:** 统一记账抽屉跟手交互与账单布局，改用独立地图定位按钮 ([c44518e](https://github.com/tripatlas/tripatlas/commit/c44518ea30caee13025669f957fd17cf727933ac))
* **ui:** 行程离开保存失败后恢复重试焦点，避免键盘操作中断 ([18cd776](https://github.com/tripatlas/tripatlas/commit/18cd77643397690e69029c5fdea604264020904f))
* **ui:** 让长行程导入错误可从底栏定位且不打断输入 ([3bdc653](https://github.com/tripatlas/tripatlas/commit/3bdc653da3c6eb6e5c054677e5f5a109e00177db))
* **ui:** 键盘浏览避开吸顶栏并隔离草稿下层导航 ([8ebd5b3](https://github.com/tripatlas/tripatlas/commit/8ebd5b3cc59a6152a8a2ca540926a657f4f8f9d9))
* **ui:** 防止快记重复提交并区分个人份额与整笔金额 ([ba3b2ea](https://github.com/tripatlas/tripatlas/commit/ba3b2eabee036661f6a84be638d4b8606fc90edc))
* **ui:** 隔离邀请与同步状态，保留未保存的配置并防止危险操作重复提交 ([62226a2](https://github.com/tripatlas/tripatlas/commit/62226a29109a439ff40df300493e59739a9ea489))
* **ui:** 预算复盘直接显示超支或结余金额，避免正负号歧义 ([682aa19](https://github.com/tripatlas/tripatlas/commit/682aa19a08f561c7077ab732a62b1df11c28050b))
* **workspace:** 持久化恢复与清空后的待办，重启后按原空间续做附件和绑定清理 ([7ff8391](https://github.com/tripatlas/tripatlas/commit/7ff8391a6507da4e0bd1114bb5bfc08373295f39))
* 保持计划卡片入口在预取时原样 ([38712f8](https://github.com/tripatlas/tripatlas/commit/38712f8f1bb4b1aa628418c3216c77cb4869a4eb))
* 延迟显示 Web 启动页以避免闪屏 ([582ee66](https://github.com/tripatlas/tripatlas/commit/582ee66fa59e1e0f156347597641c41121f24e00))
* 快记在权限或目标失效时关闭旧入口并隔离晚到结果 ([10f4cf0](https://github.com/tripatlas/tripatlas/commit/10f4cf0966e95e18dfdf137f204b652a272f3532))
* 统一进入行程时的加载状态，避免空态闪现 ([4de859b](https://github.com/tripatlas/tripatlas/commit/4de859b1eddd312b45c76f09351f9ee028d183e6))


### 重构

* **local-data:** 提取绑定与清理流程，按空间和代次校验预览归属 ([67cc04d](https://github.com/tripatlas/tripatlas/commit/67cc04d3ba96ef11802c2063ac92ac8948983529))
* **server:** 提取费用输入转换与命令构造，保留统一事务和回执处理 ([8607cce](https://github.com/tripatlas/tripatlas/commit/8607ccecec73d6f46493f561d0cf4f9187876faf))
* 将记账输入和抽屉规则迁回组件样式以缩小全局影响 ([fd35a5f](https://github.com/tripatlas/tripatlas/commit/fd35a5fb0ec57e50f3180353dde52b2f78428d31))
* 用稳定条目标识管理草稿审阅会话并验证切换基准 ([e433c31](https://github.com/tripatlas/tripatlas/commit/e433c313ede7275095a1ab0a7997b5d51a3d45f4))

## [1.2.4](https://github.com/tripatlas/tripatlas/compare/v1.2.3...v1.2.4) (2026-12-28)


### 问题修复

* 减少移动端启动与计划加载闪动 ([57c35c8](https://github.com/tripatlas/tripatlas/commit/57c35c8bd319a0c44c49f37c10ac2b967bb44565))

## [1.2.3](https://github.com/tripatlas/tripatlas/compare/v1.2.2...v1.2.3) (2026-12-27)


### 问题修复

* **mobile:** 修复启动闪动并完善更新提示 ([a0da3f6](https://github.com/tripatlas/tripatlas/commit/a0da3f6beed1d430e10bacadb9ea62552ef2d94a))

## [1.2.2](https://github.com/tripatlas/tripatlas/compare/v1.2.1...v1.2.2) (2026-12-27)


### 问题修复

* 修复公开分享页状态与口令交互 ([5220a88](https://github.com/tripatlas/tripatlas/commit/5220a8883e96f819f37ab6511032fec1c45153e3))
* 修复计划列表预取与进入反馈 ([626ce9b](https://github.com/tripatlas/tripatlas/commit/626ce9b959689be2418e23c92aaef9bd037bf84e))
* 对齐删除撤销提示与回收站恢复 ([c01c4ca](https://github.com/tripatlas/tripatlas/commit/c01c4cad009c59b10383a9e9619560c76e6b1176))
* 移除计划卡片菜单重复入口 ([b012306](https://github.com/tripatlas/tripatlas/commit/b012306a7f1c6088f4a44eefc4a97e13f6952e4d))
* 统一手机端返回标题栏几何规范 ([8989d4d](https://github.com/tripatlas/tripatlas/commit/8989d4d9803055ccfcda1951604365735b9c9b18))
* 补全本地备份表完整性校验 ([5468fa9](https://github.com/tripatlas/tripatlas/commit/5468fa9bbd2abcd4068279779f206709c82de401))
* 补齐本地恢复跨进程崩溃安全性 ([1168c08](https://github.com/tripatlas/tripatlas/commit/1168c083dad56b4496f49e71fa796d9861623933))
* 补齐草稿视图切换的无障碍语义 ([117fd0c](https://github.com/tripatlas/tripatlas/commit/117fd0c1f2e36f9db282c0d97f06ea4a49338cb6))


### 性能改进

* 批量读取计划列表摘要数据 ([80c2c3f](https://github.com/tripatlas/tripatlas/commit/80c2c3f6bcbb2a6c4cf2a21ea3f2d52676a76418))

## [1.2.1](https://github.com/tripatlas/tripatlas/compare/v1.2.0...v1.2.1) (2026-12-27)


### 问题修复

* **ui:** 统一地点详情与交通编辑样式并优化分组折叠与间距 ([599851a](https://github.com/tripatlas/tripatlas/commit/599851a066af94f725f4b468bc3a03b9a2e540a4))

## [1.2.0](https://github.com/tripatlas/tripatlas/compare/v1.1.1...v1.2.0) (2026-12-27)


### 新功能

* **ui:** 优化地点详情编辑栏样式并统一字段顺序与交通文案 ([4852764](https://github.com/tripatlas/tripatlas/commit/485276496e07dda69ea66ba5d69e347593568082))


### 问题修复

* **share:** 改写内联运行时注释避免触发分享页只读门禁 ([aa64eba](https://github.com/tripatlas/tripatlas/commit/aa64ebadae57ef7f90d91735b7d3b4ba771855fd))
* 修复应用草稿重复提示框及撤销后旧提示残留 ([4b33616](https://github.com/tripatlas/tripatlas/commit/4b336169c40d37eb94bdb9cc49bf074b1e268657))
* 修复记一笔关联预算项选择不关联时标签重叠 ([02cbea8](https://github.com/tripatlas/tripatlas/commit/02cbea86d2d977047d6cc5166980c1614d32ea36))


### 性能改进

* **ui:** 编辑面板增量更新不重载地图并按地点类型精简字段 ([64f8c68](https://github.com/tripatlas/tripatlas/commit/64f8c68f597e61812d9019cc3fd51453418c837d))

## [1.1.1](https://github.com/tripatlas/tripatlas/compare/v1.1.0...v1.1.1) (2026-12-27)


### 问题修复

* 修复草稿编辑与地图体验并统一地点卡片及安卓发布地图配置 ([cc63b89](https://github.com/tripatlas/tripatlas/commit/cc63b8959b3e58dc20142ae82f59163441ad4ed9))

## [1.1.0](https://github.com/tripatlas/tripatlas/compare/v1.0.3...v1.1.0) (2026-12-26)


### 新功能

* **brand:** 各端应用图标与顶栏品牌标统一为航线罗盘 ([4b72196](https://github.com/tripatlas/tripatlas/commit/4b72196247772bc189f7d4841e40abea083aadd8))


### 问题修复

* 补充新建计划后立即进入资料页的成员解析回归测试 ([f87872b](https://github.com/tripatlas/tripatlas/commit/f87872bc5fc0f721399745052caacdc70ff1a85c))

## [1.0.3](https://github.com/tripatlas/tripatlas/compare/v1.0.2...v1.0.3) (2026-12-26)


### 问题修复

* 修复安卓新建计划映射、生成行程页头空白与过时文案注释 ([6d29046](https://github.com/tripatlas/tripatlas/commit/6d290468dd32bff86aca99bd8471cc1b5345386e))

## [1.0.2](https://github.com/tripatlas/tripatlas/compare/v1.0.1...v1.0.2) (2026-12-26)


### 问题修复

* **auth:** 对齐注册策略默认值与数据库结构 ([01509b9](https://github.com/tripatlas/tripatlas/commit/01509b9a8e0614807c5544a158aa5be58c739ae0))

## [1.0.1](https://github.com/tripatlas/tripatlas/compare/v1.0.0...v1.0.1) (2026-12-26)


### 问题修复

* **admin:** 默认管理员口令下限恢复为 8 位 ([48bb4fa](https://github.com/tripatlas/tripatlas/commit/48bb4fa314fd51b8d2f959d9d57606113bb6e5ce))


### 依赖更新

* **deps-dev:** bump vite from 7.3.8 to 8.4.5 ([c1c9089](https://github.com/tripatlas/tripatlas/commit/c1c908924191d25a33d62fb495787831ca219c81))
* **deps:** bump the npm-minor-patch group across 1 directory with 6 updates ([62ce4f6](https://github.com/tripatlas/tripatlas/commit/62ce4f60a3d172c515f6dc9364df720b5320e468))

## [1.0.0](https://github.com/tripatlas/tripatlas/compare/v0.3.1...v1.0.0) (2026-12-26)


### 新功能

* **core:** 增加宿主返回端口并标记行程视图标签 ([ee76f70](https://github.com/tripatlas/tripatlas/commit/ee76f7023278c55f8be1de6d47e5a6261ce8fd8d))
* **handoff:** 支持可配置 HTTPS App Links 并展示服务器端点 ([5acce53](https://github.com/tripatlas/tripatlas/commit/5acce53eaa3985b25b9c2dbd26d18a7e72e78765))
* **mobile:** 适配计划工作区并更新移动端冒烟脚本 ([c810d02](https://github.com/tripatlas/tripatlas/commit/c810d02862435c26b630a032a979e5ab9fa30e8a))
* **sync:** 统一计划寄存器授权与冲突可解决性 ([9eace7b](https://github.com/tripatlas/tripatlas/commit/9eace7b0c349a9b3335bba7ebf6ccc1ebcf5c851))
* **ui:** 地图线路按段高亮、方向箭头与浮层日期筛选 ([e20f495](https://github.com/tripatlas/tripatlas/commit/e20f495b26b1288e6198fc39d2cc4b9643a4f2dd))
* **workspace:** 实现持久计划工作区与统一返回模型 ([efba756](https://github.com/tripatlas/tripatlas/commit/efba756c39fe60dfb5a689956daee20f2cd7e13d))


### 问题修复

* **admin:** 回收移出白名单的超管并提示默认管理员环境策略 ([9171d8e](https://github.com/tripatlas/tripatlas/commit/9171d8ee38edc58707564fa9574391f72c2d164c))
* **admin:** 提高默认管理员口令下限至 12 位并同步文档 ([cea9768](https://github.com/tripatlas/tripatlas/commit/cea97689a88c87b2710a11c72f3046c999196c79))
* **ai:** 复用已保存密钥时锁定端点并加固目录刷新与 MCP 令牌解析 ([0b7cdff](https://github.com/tripatlas/tripatlas/commit/0b7cdffbe75968ea7cfddea14ae9aa5e5727fc52))
* **auth:** 加固注册登录与重置防滥用并收紧默认注册策略 ([d99118c](https://github.com/tripatlas/tripatlas/commit/d99118c7c838390d215503607a70b4b7ffb975a3))
* **backup:** 收紧备份权限并隔离 pg_dump 口令 ([c8ccd80](https://github.com/tripatlas/tripatlas/commit/c8ccd80f7249c2009d17c239c28f31563d6a6c05))
* **ci:** 修复 Linux 门禁测试与移动端静态分包构建 ([a7b7fcc](https://github.com/tripatlas/tripatlas/commit/a7b7fccf4573f9887a44f55ab4db8517f4aa1283))
* **core:** guide_url 统一 http/https 白名单并同步运行时与基线 ([c903cff](https://github.com/tripatlas/tripatlas/commit/c903cff6b579b3fc6b1973fc318ca03b4bcc2ba2))
* **core:** 使用整数缩放计算人民币金额 ([ce4c514](https://github.com/tripatlas/tripatlas/commit/ce4c514eba2143a41e141e29a4e7c0b947368eb8))
* **core:** 完善账单分摊校验 ([83a6f7b](https://github.com/tripatlas/tripatlas/commit/83a6f7b2e2ee1d9df4627fee036eb70ecd3219ff))
* **core:** 导入、清空与恢复按操作者绑定校验权限 ([ac9ae94](https://github.com/tripatlas/tripatlas/commit/ac9ae94d0fdfb4c2efec750150597d50dbec3e6e))
* **core:** 拆分同步失败修复动作 ([86d199e](https://github.com/tripatlas/tripatlas/commit/86d199eed3239eab8a57ef4e2a6ba09a779d89cc))
* **core:** 支持账单更新清空可空字段 ([7c1ab68](https://github.com/tripatlas/tripatlas/commit/7c1ab68997c42763ebb7296d8f8571228b4f1ce2))
* **core:** 明确 MCP 与平台 AI 写回不要求基线令牌 ([259864c](https://github.com/tripatlas/tripatlas/commit/259864c33dcde95a5c3abed7f983616daacd7324))
* **core:** 移除 AI 协议与供应商层的主机名特判 ([148f35e](https://github.com/tripatlas/tripatlas/commit/148f35e5797f3a0276bf0f0541890d231c6d83bc))
* **core:** 统一多币种账单人民币分摊口径 ([1af258c](https://github.com/tripatlas/tripatlas/commit/1af258c11c799342b033b5de765ca6d570e18c8c))
* **core:** 统一行程外账单阶段投影 ([886a73c](https://github.com/tripatlas/tripatlas/commit/886a73c85820c55996d0880eb0b00253a0c1721a))
* **core:** 行程执行投影强制注入存储端口 ([8ee7f79](https://github.com/tripatlas/tripatlas/commit/8ee7f79e982d1e8dbed3712989451544cb087afc))
* **core:** 账单删除恢复同步推进计划版本 ([3ce8fc5](https://github.com/tripatlas/tripatlas/commit/3ce8fc5dee2057122f69b19a317842e9d748253a))
* **deploy:** 补齐编排环境变量并统一部署与合规文档 ([956b64c](https://github.com/tripatlas/tripatlas/commit/956b64c72723a0fe12b8bc4348bbb802736c85a3))
* **docker:** 固定基础镜像摘要并收敛容器权限 ([6507d53](https://github.com/tripatlas/tripatlas/commit/6507d53ef72ac281b67e53fc84ca444e24b485a8))
* **docker:** 转发入口脚本信号并提高停机宽限 ([89234eb](https://github.com/tripatlas/tripatlas/commit/89234ebb8ebe65fd1e81d2651fd0251f5cf6d8aa))
* **local-data:** 串行附件新增与 GC 并提交后删文件 ([7db73c1](https://github.com/tripatlas/tripatlas/commit/7db73c12be606ebe060796d04c76a2940a70bb68))
* **local-data:** 共享同步仅对成员移除类错误清理副本 ([47dba4d](https://github.com/tripatlas/tripatlas/commit/47dba4d189de7fc35d30df65916d556930ae955d))
* **local-data:** 加固维护闸门并发互斥与重入保护 ([66cf025](https://github.com/tripatlas/tripatlas/commit/66cf0258552719658e456e34b816c7e9fb277ba4))
* **local-data:** 基于完整投影判定冲突并校验解决权限 ([28c5acf](https://github.com/tripatlas/tripatlas/commit/28c5acf9af4ee3754a66fd52099fd8eff0276a42))
* **local-data:** 导出保留行程版本类型与派生来源 ([34edda1](https://github.com/tripatlas/tripatlas/commit/34edda1363bc2f3ec08e63ce0d7bfbc150222693))
* **local-data:** 拒绝打开高于当前版本的本地数据库 ([c601b61](https://github.com/tripatlas/tripatlas/commit/c601b611f3ba45a1cc728779db3daf12440b449b))
* **local-data:** 清空恢复本地数据时清理同步凭证 ([bfc156e](https://github.com/tripatlas/tripatlas/commit/bfc156ed990d57b3ed5c930c38cecb42a251dec9))
* **local-data:** 绑定确认前校验本地数据未变化 ([15596a5](https://github.com/tripatlas/tripatlas/commit/15596a5d89de90147e45cad188a3f57a9eb4d931))
* **local-data:** 统一备份中 deleted_at 空串为 NULL ([6ae78c0](https://github.com/tripatlas/tripatlas/commit/6ae78c05def6d5d8ffa8a0ba8088bf48f5dcfaf7))
* **local-data:** 隔离后轮换副本并继续本地写入 ([0a85df9](https://github.com/tripatlas/tripatlas/commit/0a85df94c5f72930814db7b4bf6bd18db168349b))
* **local-data:** 隔离损坏发件箱信封并显式报告基线损坏 ([0723b6e](https://github.com/tripatlas/tripatlas/commit/0723b6e6fd40964f22e468d86a1768b7249a7125))
* **mobile:** 冒烟脚本统一校验模拟器并支持真机开关 ([02e99e4](https://github.com/tripatlas/tripatlas/commit/02e99e4996dbca30bc7dd5d0c957ed1e97be8f99))
* **mobile:** 加固 Android 原生网络与更新插件并收敛文件暴露 ([5674b85](https://github.com/tripatlas/tripatlas/commit/5674b859ddbf6888458e74466272a3f1db205001))
* **mobile:** 发布密钥扫描覆盖全部敏感 VITE 变量与二进制条目 ([a5d5994](https://github.com/tripatlas/tripatlas/commit/a5d5994fd0ece711f98a118717bd1806883823a3))
* **mobile:** 补齐 SQLite 回退插件写入结果契约 ([2ea6269](https://github.com/tripatlas/tripatlas/commit/2ea62690e025c19d1966e30e8bc6fd4b32577565))
* **receipts:** 保留账单修订读取查询以维持并发回滚屏障 ([6a3e14f](https://github.com/tripatlas/tripatlas/commit/6a3e14f2ca4561ebd4b5fbe5c30eae6a03951ef5))
* **renderer:** 校验样式令牌值防止样式块注入 ([9ed1761](https://github.com/tripatlas/tripatlas/commit/9ed17619ac6a2e65ec3d1a6580f5d56f8e51f522))
* **server:** 已绑定草稿坐标写入走同步命令并维护搜索文本 ([d4ad605](https://github.com/tripatlas/tripatlas/commit/d4ad605fe8fac7b4f01767f7f54e37b726bdc710))
* **server:** 生产 HTTPS 守卫覆盖全部 API 并收紧 MCP CORS ([8386aef](https://github.com/tripatlas/tripatlas/commit/8386aefe59450116d6d14897130f17231585b62a))
* **server:** 统一票据与同步附件共享 blob 引用回收并收紧参与者权限 ([e0bc229](https://github.com/tripatlas/tripatlas/commit/e0bc229bff9811ce930159dbd3cb5b7344bca833))
* **server:** 补充安全响应头与 HTTPS HSTS ([c69c8af](https://github.com/tripatlas/tripatlas/commit/c69c8afd6feccc6e6d8784a7668242f1c2189f1f))
* **server:** 补齐 Web CSP 地图 SDK 所需能力修复地图不显示 ([90df2a7](https://github.com/tripatlas/tripatlas/commit/90df2a79a93f4aa093039d79f78573258a9d1060))
* **server:** 规范化已绑定计划写守卫的路径匹配 ([55ae638](https://github.com/tripatlas/tripatlas/commit/55ae6385a85461a12d9b1a7a0bc370e801a67d20))
* **share:** 有界缓存并原子化密码尝试与禁止缓存响应 ([1786ffb](https://github.com/tripatlas/tripatlas/commit/1786ffbeeed880dac755ca832955caa9027e0cbe))
* **sync:** 为附件 blob 增加本库上传登记与统一引用校验 ([990e222](https://github.com/tripatlas/tripatlas/commit/990e2229dcf503ad6a66c06704249c85aeb0bf0c))
* **sync:** 修复快照水合后的 Lamport 单调性校验 ([5ee828d](https://github.com/tripatlas/tripatlas/commit/5ee828d7d8916d68f77be709b55a10093974c831))
* **sync:** 成员管理复用角色层级授权 ([6672c29](https://github.com/tripatlas/tripatlas/commit/6672c29145c451979854af59b99f2121ce8fa567))
* **sync:** 校验同步附件内容魔数与声明类型一致 ([fdbbaaf](https://github.com/tripatlas/tripatlas/commit/fdbbaafe76792d92fca5dd5eb7d2ea77a37cc148))
* **sync:** 确定性派生行程版本编号 ([4484839](https://github.com/tripatlas/tripatlas/commit/4484839ef33709c32e95ec730cb6b24a9db2c1a3))
* **sync:** 私有草稿改用服务端序号与时间戳收敛 ([0966cc1](https://github.com/tripatlas/tripatlas/commit/0966cc111fb774732df98cb624dff41ef135d4d7))
* **sync:** 落地快照摘要与候选哈希校验 ([f0ba4ee](https://github.com/tripatlas/tripatlas/commit/f0ba4eecf423d4ca186eb75e27ae452c12b1b5cd))
* **sync:** 裁剪共享计划快照为计划作用域元数据 ([ad7b9e7](https://github.com/tripatlas/tripatlas/commit/ad7b9e72a3a1601474ac1c69419c4558307f6a6e))
* **sync:** 解绑后归一化本地所有权与账号关联 ([ef62437](https://github.com/tripatlas/tripatlas/commit/ef62437a45547b84b308265866f284f0ccffdaa7))
* **ui:** 为路由与计划覆盖层补错误边界和重试入口 ([cbeb53d](https://github.com/tripatlas/tripatlas/commit/cbeb53d42a2e83e02694063ae8853aab5ac9d345))
* **ui:** 交通详情字段按 Esc 不再关闭抽屉 ([c43ccc2](https://github.com/tripatlas/tripatlas/commit/c43ccc28157a889b0904e1be069ea5ba2c7b099a))
* **ui:** 修复存档查看过渡、地图首帧闪动并清理旧预取代码 ([d69c667](https://github.com/tripatlas/tripatlas/commit/d69c667b5ee721d7efd39254ddee76502161bb54))
* **ui:** 修复计划工作区、记账与移动端交互回归并补齐防回归门禁 ([80e4fb4](https://github.com/tripatlas/tripatlas/commit/80e4fb403a0a1181aad4075a49571316860c7900))
* **ui:** 修复记账表单金额精度与分摊回填 ([91ef920](https://github.com/tripatlas/tripatlas/commit/91ef920e8de7cdf15658097686a35be27254af54))
* **ui:** 冲突离开仅保存成功后放行并区分导入页生效版本状态 ([36abc90](https://github.com/tripatlas/tripatlas/commit/36abc9058243f8d324aec2597f40836721c8e081))
* **ui:** 创建草稿前先校验当前行程再丢弃旧草稿 ([945fbc8](https://github.com/tripatlas/tripatlas/commit/945fbc813d1fb0d44f87a94d74f895f0722dbefb))
* **ui:** 团队页邀请与分享弹窗内报错并禁用提交按钮 ([8d07240](https://github.com/tripatlas/tripatlas/commit/8d07240027c27e2d994f85863b3e36ec328ec618))
* **ui:** 地图浮层日期筛选标签统一为 D1 格式 ([d56317f](https://github.com/tripatlas/tripatlas/commit/d56317f25e2ee7ccc28eeeef30c67bf4819eee21))
* **ui:** 地图浮层补齐焦点圈定与历史标记清理 ([0626633](https://github.com/tripatlas/tripatlas/commit/0626633a0063f6a67f5af81bf213bc6b2965999b))
* **ui:** 恢复备份前预检并二次确认 ([ab13854](https://github.com/tripatlas/tripatlas/commit/ab13854c84194e6dbcb6d4b707124a59b1303f13))
* **ui:** 提升 AI 修改任务状态并支持工作区恢复提示 ([84ddb0c](https://github.com/tripatlas/tripatlas/commit/84ddb0cf2f05958640c653d8cc62535ac035191d))
* **ui:** 支持在交通详情中移除已追加的交通段 ([bc7ae89](https://github.com/tripatlas/tripatlas/commit/bc7ae899718204a41f852c6167656111ccb1650d))
* **ui:** 收紧导入路由并补齐模板返回与行程分区刷新 ([d6b1117](https://github.com/tripatlas/tripatlas/commit/d6b11171f505c780595b5b5b89d307c0a1bca718))
* **ui:** 新建计划防重复提交并忽略输入法组词回车 ([783c770](https://github.com/tripatlas/tripatlas/commit/783c7700e2decbe2571da60a97f97f6ca91762b6))
* **ui:** 消费一次性返回意图后清理存储条目 ([55b44da](https://github.com/tripatlas/tripatlas/commit/55b44da6f9d0c66af3cebff5cac8a1b667231706))
* **ui:** 消除计划与覆盖层闪动并修复多实例行程串选 ([983e207](https://github.com/tripatlas/tripatlas/commit/983e207fa73bd2cff74865071fced9cac02bb3b3))
* **ui:** 消除资料弹窗与地图首帧的视觉闪动 ([eb57184](https://github.com/tripatlas/tripatlas/commit/eb57184f6e3d0efc4c81a3b9a142cf12ff22a3a6))
* **ui:** 票据预览取消过期请求并回收预览地址 ([a434a61](https://github.com/tripatlas/tripatlas/commit/a434a6177226a0ef9e01a26d4c6a051cfe406688))
* **ui:** 稳定我的计划补充资料弹窗的加载过渡 ([a0b79d6](https://github.com/tripatlas/tripatlas/commit/a0b79d6425a9cf1daa7722fd460b3b5e5ccfab3b))
* **ui:** 统一弹层 Esc 按层级只关闭最上层 ([f764163](https://github.com/tripatlas/tripatlas/commit/f76416305dd209e439ab4ea7ae5b861ec4467773))
* **ui:** 统一移动端交互与导航体验并补齐回归守卫 ([a0e0169](https://github.com/tripatlas/tripatlas/commit/a0e0169ff489c43ec904c6d7962e3313acadb542))
* **ui:** 草稿工作台卸载保存改为可重试交接 ([d8a42b4](https://github.com/tripatlas/tripatlas/commit/d8a42b48584afd79821feaf3c70e4aa7819e5831))
* **ui:** 解除封禁显示进行中状态并支持失败重试 ([a581877](https://github.com/tripatlas/tripatlas/commit/a58187729bb8025a1a3021f4d757a788fc40e394))
* **ui:** 通过宿主端口订阅前后台与网络并移除震动直调 ([a12f1fe](https://github.com/tripatlas/tripatlas/commit/a12f1fed72bace4b5563214a2336d93a09fad24b))
* **ui:** 防止账单表单重复提交 ([aa4afee](https://github.com/tripatlas/tripatlas/commit/aa4afeec50b415ff887e4ffb9863ab4256d0c11d))
* **ui:** 预取成员后后台刷新权限 ([1d9a3c4](https://github.com/tripatlas/tripatlas/commit/1d9a3c4ec9e642c6c28b4ee4ef756eeb8e7d3435))
* **ui:** 预取计划记录与成员权限，从列表进入计划首帧不再闪骨架 ([84d9a78](https://github.com/tripatlas/tripatlas/commit/84d9a7826ee2c4821a0c62e7afef66563a244671))
* **visual:** 加固视觉回归容器权限与超时清理 ([4098c72](https://github.com/tripatlas/tripatlas/commit/4098c720e8649858e5cee10a2df0723761660164))
* **web:** 上传下载请求纳入统一取消管理 ([2652add](https://github.com/tripatlas/tripatlas/commit/2652add5ed3bc333fba610f36ad086cd3ddf482f))
* **web:** 会话恢复识别封禁账号并支持切换账号 ([d5d6e01](https://github.com/tripatlas/tripatlas/commit/d5d6e01162917bec015dc6e399ea194da9c36fc0))
* **web:** 保留 API 基地址路径前缀生成公共链接 ([85dee24](https://github.com/tripatlas/tripatlas/commit/85dee247135d84572845d37ba48e9f74bcae8c2e))


### 重构

* **core:** 收敛 fakeServer 与服务端共享规则 ([7d6eb2b](https://github.com/tripatlas/tripatlas/commit/7d6eb2bd37a2422fc3b13b244fcc722b1983c855))
* **db:** 收敛服务端迁移为单一初始化基线 ([670b69b](https://github.com/tripatlas/tripatlas/commit/670b69ba94ff5ee60de1bd8cd21715f92fab1623))
* **db:** 改为单一基线与 PostgreSQL 追加迁移 ([0df8342](https://github.com/tripatlas/tripatlas/commit/0df834283398b3951920150d2eca25ffc12a045f))


### 其他

* **release:** 准备 1.0.0 正式版发布 ([6252471](https://github.com/tripatlas/tripatlas/commit/6252471dd933357b8f4793bd04a15d9330c42826))

## [0.3.1](https://github.com/tripatlas/tripatlas/compare/v0.3.0...v0.3.1) (2026-12-25)


### 问题修复

* **sync:** 隔离账单并发冲突的读模型与结算 ([22cc19f](https://github.com/tripatlas/tripatlas/commit/22cc19ff9c60485df5642cb488c92257db52bec3))
* **trip,ui:** 时段总览独立编辑并清理只读提示与吸顶页签样式 ([96ad4ad](https://github.com/tripatlas/tripatlas/commit/96ad4ad5fc256982569dddc96185c49db6b01a00))
* **ui,core:** 修复行内编辑串文案并完善存档返回、提示与对比导航 ([2518028](https://github.com/tripatlas/tripatlas/commit/2518028a5fd24116c4e2557fa5ed9d15ef665fc8))
* **ui,server,sync:** 多端并发编辑改为显式冲突并安全解决 ([71a6d72](https://github.com/tripatlas/tripatlas/commit/71a6d72be069623d2f17217465814f295307fd2f))
* **ui,server:** 修复手机端布局、逐日对比、存档预览与保存失败 ([7bcc723](https://github.com/tripatlas/tripatlas/commit/7bcc7237dc7c505004a4f1dff9ec4ec78228ec62))
* **ui:** 冲突页原始值摘要改用共享颜色变量 ([dbc29dc](https://github.com/tripatlas/tripatlas/commit/dbc29dc4078f965687f1c1bc22f4ce84270bce01))

## [0.3.0](https://github.com/tripatlas/tripatlas/compare/v0.2.1...v0.3.0) (2026-12-24)


### 新功能

* **ai:** 优化修改范围滑动多选与场景候选 ([0fcd967](https://github.com/tripatlas/tripatlas/commit/0fcd967598f8952b14ee350135d4bc235515d8e6))
* **ai:** 按天范围天数调整以 AI 返回结果为准 ([e41862b](https://github.com/tripatlas/tripatlas/commit/e41862b935e8188c4205e2ace17ffaacad3fdcbb))
* **ai:** 支持多组 AI 配置并隐藏平台模型信息 ([13c321f](https://github.com/tripatlas/tripatlas/commit/13c321f26de840515b3039f56ea34dd42fc34e28))
* **ai:** 支持按日期范围改写行程与增减天数 ([0dc581e](https://github.com/tripatlas/tripatlas/commit/0dc581eb7c1939dcf7a511493d50723ca901100a))
* **ai:** 模型目录驱动思考强度并支持在线更新与维护 ([360c5f6](https://github.com/tripatlas/tripatlas/commit/360c5f6a4a27fcda5723009f7d2371dd98fd872d))
* **auth:** 支持可配置注册策略、邀请注册与邮箱验证 ([8ac8248](https://github.com/tripatlas/tripatlas/commit/8ac8248fda7031b606a5d19fcd207e9b1cd91365))
* **core:** 宽容解析外部 AI 补丁并提供改动摘要与纠错提示词 ([6acc5dc](https://github.com/tripatlas/tripatlas/commit/6acc5dc82a28debb4adec3e9638928b8fda9874c))
* **core:** 补丁失败分类埋点并容错模型自造提醒分类 ([91ca8d5](https://github.com/tripatlas/tripatlas/commit/91ca8d5b1777dd147de8b14655f3cc36e4a8013a))
* **drafts:** 保存 AI 修改说明并在评审页展示 ([e2ca989](https://github.com/tripatlas/tripatlas/commit/e2ca989c2b215a1d39f919ab968d2a3ef0cb6ba6))
* **geo:** AI 优先坐标与共享坐标交互 ([90b621a](https://github.com/tripatlas/tripatlas/commit/90b621a1d5e2f60032534204414769e60ef5e351))
* **geo:** 坐标解析接入草稿、版本与计划出发地持久化 ([d62f25a](https://github.com/tripatlas/tripatlas/commit/d62f25a2e6dc100a66dffe082817bd0aad49cbb8))
* **geo:** 展示定位状态并清理地图载荷重复点 ([587508a](https://github.com/tripatlas/tripatlas/commit/587508a2d677b2764e4b0f2ee6c3f704d14f0145))
* **geo:** 支持腾讯高德主备解析与平台两阶段坐标生成 ([f6c6d93](https://github.com/tripatlas/tripatlas/commit/f6c6d933cb2fcd12710640c271ed05acda81ef79))
* **geo:** 新增统一地理编码核心用例与服务端可插拔适配器 ([62c2045](https://github.com/tripatlas/tripatlas/commit/62c204533d8df06e0e3b1084e21e7629eb6aaa44))
* **itinerary:** 就地编辑改为自动暂存快照与显式封存版本 ([a3b6ab8](https://github.com/tripatlas/tripatlas/commit/a3b6ab87309f48e3958c3b10c2db478b7d16bf48))
* **itinerary:** 引入未封存快照与编号版本两层模型 ([cf52c29](https://github.com/tripatlas/tripatlas/commit/cf52c297f24d73ae382b4afe2e0b6d193351e32e))
* **itinerary:** 行程与草稿改为显式编辑模式并收紧头部与对比布局 ([e3d3496](https://github.com/tripatlas/tripatlas/commit/e3d3496add172d502c9bdd82060a4d5e831a0398))
* **itinerary:** 重构每日行程编辑、草稿工作台与存档 ([02fdd6c](https://github.com/tripatlas/tripatlas/commit/02fdd6c0b9a3845166104a13fb3e8bd262e19816))
* **live:** 时间轴投影驱动日卡与节点渲染 ([36e99da](https://github.com/tripatlas/tripatlas/commit/36e99da061eb6f91e51e28c9d9b37d32558c0e33))
* **mcp:** 正式写回工具默认关闭并由超管显式开启 ([84f1314](https://github.com/tripatlas/tripatlas/commit/84f1314eb417c3d49c4dafa3465ec5078b193e5d))
* **share:** 面向成员开放分享链接并完善创建与隔离规则 ([9e311c4](https://github.com/tripatlas/tripatlas/commit/9e311c4e31308f538840c01d59c5ed95e36e987c))
* **sync:** 增加本地变更去抖与前台定时同步并提示远端更新 ([9bc23f1](https://github.com/tripatlas/tripatlas/commit/9bc23f1c176075cf603930d2a0bbdb612d9846cf))
* **sync:** 本地层接入私有草稿增量同步 ([95cd10f](https://github.com/tripatlas/tripatlas/commit/95cd10f73867179443bea7002878cb93eec4d67f))
* **sync:** 版本命令支持未封存快照与封存 ([6a23edb](https://github.com/tripatlas/tripatlas/commit/6a23edb09d9b81db26654ac0ab9a4f0ffbd068be))
* **sync:** 自有在线计划自动纳入个人同步库 ([def116a](https://github.com/tripatlas/tripatlas/commit/def116accffba3e9b71e0a50c7aaaddf17b1b4fe))
* **sync:** 草稿仅作者可见并增加私有草稿同步通道 ([d2e03e9](https://github.com/tripatlas/tripatlas/commit/d2e03e9d143c9f1987e3ee5c26481844b2d1438b))
* **trip:** 支持交通段详情编辑并统一行内编辑图标 ([fe897ab](https://github.com/tripatlas/tripatlas/commit/fe897abcd4b46327cc8bdaba07dd8f3a655f5252))
* **trip:** 支持新增、编辑和删除每日备注 ([76e6d6d](https://github.com/tripatlas/tripatlas/commit/76e6d6dac8075b017fa0163bc054c029e7230688))
* **trip:** 统一坐标契约、可信坐标归一与手动补点 ([6fb820d](https://github.com/tripatlas/tripatlas/commit/6fb820d859d826d08c0743fdd58ad9fa1b825743))
* **trip:** 编译期输出统一时间轴与地点定位状态 ([f058031](https://github.com/tripatlas/tripatlas/commit/f058031f2cad1dff3ed8f6198513ce54af0ca76a))
* **ui:** 为全平台 Tab 切换增加滑动指示与内容滑入动画 ([526be8c](https://github.com/tripatlas/tripatlas/commit/526be8cc731d72c9cdde7c1b3e59d53bba6a2dab))
* **ui:** 优化地图选点坐标任务与地点目录布局 ([08eee4a](https://github.com/tripatlas/tripatlas/commit/08eee4a2edc9a751cb9adf9497c1c4b1d14bdf3c))
* **ui:** 优化行程与草稿工作台的共享界面与视觉基线 ([4354a98](https://github.com/tripatlas/tripatlas/commit/4354a9830fbfc198992bc75df77cf9796961eb8e))
* **ui:** 在草稿列表与评审页提示可见范围和同步状态 ([a4aec3e](https://github.com/tripatlas/tripatlas/commit/a4aec3e5093b77837175b512ef69c49de40c256b))
* **ui:** 外部 AI 补丁粘贴即校验、步骤引导与整份 JSON 兜底 ([64ffd24](https://github.com/tripatlas/tripatlas/commit/64ffd24a719037adb14a81bb86898d3aac95ad1e))
* **ui:** 新增草稿完整预览页 ([ce8034d](https://github.com/tripatlas/tripatlas/commit/ce8034dc291353d73376a8fe03e65f8a945e7cd7))
* **ui:** 草稿工作台支持对比修改与完整预览并改用悬浮决策胶囊 ([34fbd2b](https://github.com/tripatlas/tripatlas/commit/34fbd2b9d729d69315155a174f4839f941ea34df))


### 问题修复

* **account:** 收拢退出入口并修复退出后设备重复 ([9e7a09d](https://github.com/tripatlas/tripatlas/commit/9e7a09dd9ff3dffb6a5332d110576bd662fc8f37))
* **ai:** 优化改哪儿日期按钮与具体日期显示 ([83a6ef5](https://github.com/tripatlas/tripatlas/commit/83a6ef53b849df80569b30714cdb0c7855fafad4))
* **ai:** 修复推理模型生成截断误报并提高自动预算 ([fbfa8f5](https://github.com/tripatlas/tripatlas/commit/fbfa8f5dfe8bcac66a5dd70533f94d565e7bee9d))
* **ai:** 修复结构化输出 Schema 缺少地点坐标字段 ([3747f69](https://github.com/tripatlas/tripatlas/commit/3747f6939ba51dfdb344847ece0c6220e2fbb208))
* **ai:** 全局生成设置独立保存 ([373b623](https://github.com/tripatlas/tripatlas/commit/373b623bb0edd2a124456031ded5432a373d05cd))
* **ai:** 平台生成跟随供应商默认思考档位 ([2fc4914](https://github.com/tripatlas/tripatlas/commit/2fc49147718a055196f5f49647f07258039f5387))
* **ai:** 放宽流式生成原始响应体上限 ([63cd3ca](https://github.com/tripatlas/tripatlas/commit/63cd3ca456c187bb2e7f6f65a33a3efac0133c01))
* **ai:** 移除和 AI 改抽屉的生成后打开位置选择 ([d58b69b](https://github.com/tripatlas/tripatlas/commit/d58b69bef4ec0813be935e1117741e9152f46dcd))
* **ai:** 简化改哪儿日期按钮并保留逐日取消 ([7188512](https://github.com/tripatlas/tripatlas/commit/7188512b3ffb8f106a3bf9da8b42dee77ce04706))
* **ai:** 解析失败记录 failure_kind 并容忍整份行程 JSON 说明文字 ([c62e7bf](https://github.com/tripatlas/tripatlas/commit/c62e7bf4af5a53b9d81588003c07043185eefdab))
* **ai:** 调整模型目录维护布局并限制为仅超管可见 ([7f836fe](https://github.com/tripatlas/tripatlas/commit/7f836fe0062903e1de51746aecf8ac425fff7512))
* **ai:** 迁移 OpenCode 模型入口并适配按协议拆分的地址 ([1788db4](https://github.com/tripatlas/tripatlas/commit/1788db44295e3b781ff621ee79c0687c2aaf8021))
* **core:** 严格校验 setReminders、精细化提醒分类并稳健提取补丁 JSON ([e11618c](https://github.com/tripatlas/tripatlas/commit/e11618ce24e1c3766a4555a3e3a29b724abc690c))
* **core:** 收窄纠错提示词问题文案类型 ([b6ef3ca](https://github.com/tripatlas/tripatlas/commit/b6ef3ca0487aa0874d07f9cce86bdbd9c082ab5e))
* **drafts:** 改进草稿坐标解析体验与对比页布局 ([7541f76](https://github.com/tripatlas/tripatlas/commit/7541f7692057f168236c0764d58d3018030b895f))
* **drafts:** 桌面端逐日对比导航合并单行吸顶，改前文案统一为当前 ([152f668](https://github.com/tripatlas/tripatlas/commit/152f66855876cc05c2fa07387b38b148365d4a8b))
* **drafts:** 精简草稿页头与坐标操作，统一为共享地图选点工作台 ([0cd3cbf](https://github.com/tripatlas/tripatlas/commit/0cd3cbf119fd8e773745adf80db8093a1b6551af))
* **drafts:** 补齐本地与移动端草稿 AI 修改说明 ([b3f3a84](https://github.com/tripatlas/tripatlas/commit/b3f3a84b813e5f86b48f1e10ac4925364ea5d089))
* **draft:** 统一草稿列表与评审页的留意项统计口径 ([2c6ab2e](https://github.com/tripatlas/tripatlas/commit/2c6ab2e7be8250b6800befaa35ac9e77ef0720f6))
* **geo:** 完善坐标解析并支持草稿补点 ([1f9587f](https://github.com/tripatlas/tripatlas/commit/1f9587f8419f985a74fd8ae8f0ce40c7934cb5f7))
* **geo:** 统一坐标来源信任与行程诊断收尾 ([8536b64](https://github.com/tripatlas/tripatlas/commit/8536b6491f60f0d4a956e3d2f54197206b745301))
* **geo:** 补充离线省市中心回退并同步预算说明 ([cb536b2](https://github.com/tripatlas/tripatlas/commit/cb536b2b231e16a4b459aa7e2922a9ff613af6b5))
* **itinerary:** 补齐草稿存档回归并修复阶段收口问题 ([57164b7](https://github.com/tripatlas/tripatlas/commit/57164b7cbd0b8872bf89e8cecaddf4f80e952ca6))
* **mcp:** 关闭接入时自动关闭直写并保持默认关闭 ([90eb339](https://github.com/tripatlas/tripatlas/commit/90eb3398445ebb025a06e2e693275bbc77bf078c))
* **render:** 同步渲染基线快照并调整地图目录分组命名 ([c940a2d](https://github.com/tripatlas/tripatlas/commit/c940a2d6b01ea903ff1ad86624fef44090bec9b6))
* **share:** 分享页补齐时间轴渲染并对齐预览与草稿的移动端排版 ([b3b5574](https://github.com/tripatlas/tripatlas/commit/b3b55741ea529338b41dfa7e872ccd2c824976dc))
* **sync:** 区分地址校验与重定向错误并修复设置页乱码文案 ([7aae9ef](https://github.com/tripatlas/tripatlas/commit/7aae9efb6f7467270c012f557983338fd386ca43))
* **trip:** 将每日备注移出时间轴并让添加地点选择时段 ([faf3981](https://github.com/tripatlas/tripatlas/commit/faf3981ad492851b337a60b9c990915506e71472))
* **trip:** 将每日备注移到行程卡片底部 ([ad827e1](https://github.com/tripatlas/tripatlas/commit/ad827e15256dd992ace03988fedea9b882b33f33))
* **trip:** 结构化交通出发地并优化地图目录时段分组 ([7bedffb](https://github.com/tripatlas/tripatlas/commit/7bedffb9824cb2d1816570ce97a916119c550ea3))
* **ui:** 优化手机端草稿与行程页排版，桌面端地图选点改为侧栏面板 ([09aaaf6](https://github.com/tripatlas/tripatlas/commit/09aaaf6393485d32d607e4bcc055bee498d73854))
* **ui:** 优化行程内和 AI 改、外部接入配置与导入页体验 ([d392d6c](https://github.com/tripatlas/tripatlas/commit/d392d6cf27690ba4baecfc738f3b2c2c1646fa3d))
* **ui:** 保留批量解析候选并去除选点弹窗 ([6a0a8f6](https://github.com/tripatlas/tripatlas/commit/6a0a8f6baf9d78fd7a04d594e0cd56a5601c69cd))
* **ui:** 修正导入页导航与来源返回并精简外部 AI 提示词 ([e13e8b0](https://github.com/tripatlas/tripatlas/commit/e13e8b0ee4165b5833928b161e2e423a127bbaaa))
* **ui:** 修正草稿评审视图切换按钮配色并补充视觉基线 ([832443e](https://github.com/tripatlas/tripatlas/commit/832443eba2b270791fa68a16b7c7fbe723b31475))
* **ui:** 共享应用根统一注入设计令牌并修正导入操作栏底色 ([34ddaca](https://github.com/tripatlas/tripatlas/commit/34ddaca3ab1878f255fa53f18efd13673fec2cec))
* **ui:** 回到前台时刷新行程账单小计 ([5fcd223](https://github.com/tripatlas/tripatlas/commit/5fcd223cd0b8a405cdad915305c63f5804ae3779))
* **ui:** 回退误伤定制下拉的全局样式改动 ([93d7848](https://github.com/tripatlas/tripatlas/commit/93d78487bc4e1ffc7af39c0787c30fe8618f244b))
* **ui:** 在计划页始终提供立即同步入口并反馈结果 ([bb69d74](https://github.com/tripatlas/tripatlas/commit/bb69d74bfbfcbb4114d515a0f68fdc305b662696))
* **ui:** 存档预览改经同源渲染入口生成完整文档 ([ebe25c9](https://github.com/tripatlas/tripatlas/commit/ebe25c9fbaab2ec469fb3ece52f58708ed69c28e))
* **ui:** 对齐分享页行程视口并居中草稿预览决策胶囊 ([2ce9672](https://github.com/tripatlas/tripatlas/commit/2ce9672dee45d4d301a51daa6bdc13309749de17))
* **ui:** 将手机编辑工具条移到底部并补充保存版本提示 ([9002f8c](https://github.com/tripatlas/tripatlas/commit/9002f8ca71f82453754d5582052cb6b394b42754))
* **ui:** 平台全局 AI 状态显示已保存 Key 末四位 ([5927ebd](https://github.com/tripatlas/tripatlas/commit/5927ebd42aa44ba994fb984e06213b854f88ba4b))
* **ui:** 强化高级生成参数折叠入口的展开提示 ([8be8528](https://github.com/tripatlas/tripatlas/commit/8be8528575028bd76f110f0f0a22504bd879fbe1))
* **ui:** 悬浮呈现保存状态并修复预览与行内编辑体验 ([9dd08dc](https://github.com/tripatlas/tripatlas/commit/9dd08dc12cc3d0cabfd62f2141d75d4dbf71ed53))
* **ui:** 支持手机触屏长按拖动地点排序 ([ae024ed](https://github.com/tripatlas/tripatlas/commit/ae024ed42e91553ae6f0afdd09c73a65b37293c6))
* **ui:** 明确在线解析结果与候选操作 ([e8be925](https://github.com/tripatlas/tripatlas/commit/e8be92556d0ae771aa7089acd6de7d527b121221))
* **ui:** 来源返回改为回退历史避免多级返回反复跳转 ([3b8a7c1](https://github.com/tripatlas/tripatlas/commit/3b8a7c1ce3b539aecadcffbd9c5b88a9c01d2676))
* **ui:** 添加地点改用平台弹层并将详情面板改为移动端底部抽屉 ([fa25480](https://github.com/tripatlas/tripatlas/commit/fa25480719f2583f5d27e0cc221ca9645a580329))
* **ui:** 清理退出编辑后的撤销重做并收起过期保存提示 ([bf0ccc4](https://github.com/tripatlas/tripatlas/commit/bf0ccc438130958f3227c0535a3825b869218d3f))
* **ui:** 生成行程页 MCP 开启时分通道展示并精简提示文案 ([6a79388](https://github.com/tripatlas/tripatlas/commit/6a79388417c78621e668771a92526366f992fea6))
* **ui:** 移除 AI 只读文本与链接功能并限制多行输入高度 ([7a80997](https://github.com/tripatlas/tripatlas/commit/7a80997938e4c041039559f883912fbb1df14e09))
* **ui:** 统一地图选点与预览交互，明确缺失坐标标识并优化对比导航 ([224ac2f](https://github.com/tripatlas/tripatlas/commit/224ac2fe4a92105dc5fbd4758c315398b0d370a0))
* **ui:** 统一平台下拉控件样式并替换原生下拉 ([03bc345](https://github.com/tripatlas/tripatlas/commit/03bc3458b30c1ac2e594249f2c3707f5dd6b108c))
* **ui:** 统一手机记一笔入口为圆形加号并改用底部抽屉 ([fe95e8e](https://github.com/tripatlas/tripatlas/commit/fe95e8eb2a32a7995cd510356575a2f63d2e0af7))
* **ui:** 统一行程与草稿交互并优化提示、对比与应用流程 ([2302d0d](https://github.com/tripatlas/tripatlas/commit/2302d0d6541b947f160278dd85c8df0f345a8448))
* **ui:** 自动刷新期间已落库的暂存结果回写基线 ([7d28339](https://github.com/tripatlas/tripatlas/commit/7d28339e3553131e575e59ee4456a3e300fca960))
* **ui:** 自动暂存失败自动退避重试并重放并发冲突 ([0a649e2](https://github.com/tripatlas/tripatlas/commit/0a649e2bc224692b8ef4a4883c74e3f5975fdfd3))
* **ui:** 草稿空态改为去生成行程并移除行程页弱导入入口 ([f80bf19](https://github.com/tripatlas/tripatlas/commit/f80bf1980dff6c9148f287fd22672e73f5f76a02))
* **ui:** 行程页回到前台时静默刷新多端更新 ([e2433db](https://github.com/tripatlas/tripatlas/commit/e2433db5c83457984caa6cf64cbdfb8743e88d33))
* **ui:** 记账叠层按真实地点类型显示跳过与类别归属 ([33e18af](https://github.com/tripatlas/tripatlas/commit/33e18afa115b8acc35df91840f088cc6ef30750c))
* **ui:** 重构生成行程页外部 AI 流程与移动端适配 ([9dea461](https://github.com/tripatlas/tripatlas/commit/9dea461b61b572868a33915a827a053304cb344a))
* **ui:** 静默刷新接替显式加载时收起加载态 ([4cdc018](https://github.com/tripatlas/tripatlas/commit/4cdc0188273b9da9cd91ac09b09f4344e6d3fd05))


### 性能改进

* **ai:** 重排提示词以复用前缀缓存并记录命中 ([003a083](https://github.com/tripatlas/tripatlas/commit/003a0833b2f4eba0a7b68dd65a85642729750c6f))
* **ci:** 并行执行根校验快速门禁并前移失败反馈 ([2fa01bd](https://github.com/tripatlas/tripatlas/commit/2fa01bd9fe674b2b212fa397f22875ae1cffcb91))
* **ui:** 移动端折叠外部 AI 长提示词并固定补丁操作按钮 ([76c4627](https://github.com/tripatlas/tripatlas/commit/76c462775e5659d79c34177519999f8ab1c12ba7))
* **ui:** 限制高德地图单点聚焦最大缩放级别以消除桌面缩放卡顿 ([6e14b67](https://github.com/tripatlas/tripatlas/commit/6e14b67cfdb7456f596915d043cb3f681c65be00))


### 重构

* **db:** 合并未发布的本地与服务端数据库迁移 ([ab2f549](https://github.com/tripatlas/tripatlas/commit/ab2f54960909054e53098914637505eb177e0ecb))
* **repo:** 移除未发布兼容入口并统一事实来源与清理流程 ([dd11a38](https://github.com/tripatlas/tripatlas/commit/dd11a38005a6c058acb1d6e622e04e229b30f94a))
* **sync:** 取消在线专用计划类型并更新同步语义文档 ([2a4f621](https://github.com/tripatlas/tripatlas/commit/2a4f6214967162413703305f8593e6924384c851))
* **test:** 将张家界黄金样例移入测试夹具目录 ([571cbd3](https://github.com/tripatlas/tripatlas/commit/571cbd31647c399b4710732619e1c1994551ed2c))
* 清理旧 HTML 导入导出通道与历史文案 ([71c4e70](https://github.com/tripatlas/tripatlas/commit/71c4e70136fbdd5e53550c394f25913c52c99dda))
* 清理注释与提示词中多余的 Trip v1 术语 ([a3c6cd5](https://github.com/tripatlas/tripatlas/commit/a3c6cd532c0f251858e37c375b447ee05f35bbb6))

## [0.2.1](https://github.com/tripatlas/tripatlas/compare/v0.2.0...v0.2.1) (2026-12-20)


### 问题修复

* **ui:** 补齐外部 AI 生成与补丁预览闭环并统一页头 ([a351d6b](https://github.com/tripatlas/tripatlas/commit/a351d6bdb3dd412d2f26e7c86c5a7b275b14b78b))
