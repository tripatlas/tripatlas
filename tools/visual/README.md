# 共享 UI 视觉回归

独立于应用测试的确定性截图比对工具，用于捕获共享 React UI（`@tripatlas/ui/online`）的视觉与布局回归。

## 范围与边界

- 共享 UI 场景固定 fixtures、能力档案、字体（Noto Sans SC Variable）、时区、时钟、随机数、动画与视口，阻断全部外部网络（地图走共享降级示意图）。
- 基线按视口分别维护：`desktop`（1440×900）、`mobile`（411×923）与 `mobile-360`（360×800），各自与自身历史基线比较。
- 移动端先按 `mobile` 原尺寸审核字体、间距、层级与触控，再用 `mobile-360` 检查窄屏重排、遮挡和误触；桌面布局独立验收。基线一致不代替视觉审核。
- 不做 Web 与 Android 像素对比：平台能力差异、宿主安全区与原生选择器不属于共享 UI 回归；能力矩阵由行为测试覆盖，Android 宿主差异由 `layout:smoke` 的固定样例链路覆盖（安全区、44px 触控、软键盘、地图降级、横竖屏溢出）；导航、返回键、手势等仍需设备冒烟或人工复核。
- 覆盖页面：登录、接受邀请、本地设置（含 AI 服务卡片）、计划列表、行程详情、账单、团队（含分享链接区）、导入（含粘贴长 JSON）、同步冲突、草稿工作台（改动清单 / 逐日对比）、存档面板、公开分享页、计划资料（弹窗）；以及动态场景：账号删除确认弹层、计划列表空态/错误态/加载态、计划删除确认弹层、记账表单弹层、行程节点「记一笔」面板（桌面就地展开 / 移动底部抽屉）。
- 每个场景截图前默认断言页面根不得横向溢出；只有声明了 `checks` 且 `targets` 匹配当前视口的场景才追加对应检查。可用检查：`visible-within-viewport`（打开的对话框、底部抽屉或提示面板完整位于视口内）、`chrome-geometry`（壳层顶栏/底栏/内容区几何与安全区）、`sticky-head-visible`（滚动后 `.sidehead` 仍吸顶）、`compact-toolbar`（工具条与筛选 chip 视觉高度 28–36px）、`fixed-import-layout`（手机导入页固定视口、单一滚动区、输入框不自滚）。动态场景通过 `tools/visual/run.mjs` 的步骤（等待就绪元素、`click`、`scrollTo`、`fill`）与 `fixtureData.ts` 的 fixture 变体生成，数据与时钟保持确定性。

- `web-startup` 单独加载实际 Web 入口 HTML，校验启动提示的显示延迟与布局。
- `invite` 检查登录后预览的长计划名是否完整换行、接受按钮是否可见且能命中；在 360px 截图后追加 320×640 检查，不实际加入计划。
- `receipt-long` 检查手机票据弹窗中的连续长文件名、已有票据和操作组；`conflicts-long` 检查最后一个候选提交失败及原位重试后的提示归属和可见性。触控检查通过命中测试核实按钮上下边缘，导入页检查三步进度、当前步骤标记及主动查看错误后的焦点和底栏遮挡。`archive-preview` 检查只读说明、时间和来源是否截断，打开恢复确认核对目标再取消，并在窄屏追加 320px 检查。确认恢复相同内容后，检查返回行程仍能看到「无需恢复」，且没有误报自动存档或出现撤销入口。
- `settings-ai-test` 用示例地址、模型和非密钥占位符验证 AI 连接成功结果在视口内；连接测试由 fixture 返回固定结果，不发送外部请求。

## 使用

本地与 CI 都以固定 Playwright 镜像（`mcr.microsoft.com/playwright:v<package-lock 中的 playwright 版本>-noble@sha256:…`，digest 登记在 `tools/visual/config.mjs`，未登记的版本会直接失败）为唯一渲染环境：

```bash
# 与已提交基线比较（失败时在 tools/visual/artifacts/ 输出实际图与 diff）
npm run visual:docker:test

# 显式更新基线（需要时运行并审阅截图差异后再提交）
npm run visual:docker:update

# 只跑部分视口或页面
npm run visual:docker:test -- --target=desktop --page=itinerary,expenses-create

# 只跑布局与交互检查，不截图或读写基线
npm run visual:docker:test -- --check-only --target=mobile --page=itinerary,expenses-create-after-delete

# 更新单个场景的基线（更新前后都要查看实际图与 diff）
npm run visual:docker:update -- --target=mobile --page=plans-delete-confirm
```

- 需要本机已安装并启动 Docker（Docker Desktop / daemon）；容器内首次运行会按 `package-lock.json` 自动 `npm ci`，依赖缓存于命名卷 `tripatlas-visual-node_modules`。
- `tools/visual/artifacts/` 为临时对比产物，不提交。
- 差异阈值默认 0 像素；可通过 `VISUAL_MAX_DIFF_PIXELS` 临时放宽排查，但不得用放宽阈值代替修复或审阅基线差异。
- 固定镜像内已包含与依赖版本一致的 Chromium、系统库与字体，Windows 本机无需安装 Playwright 浏览器；**不要用其他浏览器或平台生成/提交基线**。
- 宿主机直跑（本机已安装 Playwright 浏览器时）：`npm run visual:test` / `npm run visual:update`。本地未安装浏览器时可用已装 Edge/Chrome 做快速预览：`VISUAL_CHANNEL=msedge npm run visual:test`；此模式不得用于 `--update`。
- 容器以宿主机当前用户身份（`--user`，Windows 回退 `1000:1000`）运行，启用 `--init`、`--cap-drop ALL` 与 `no-new-privileges`；首次运行会先用仅含 `CHOWN` 能力的一次性容器把依赖卷改归当前用户。
- 运行超时默认 10 分钟、Docker 外层超时默认 15 分钟，可分别用 `VISUAL_RUN_TIMEOUT_MS` 与 `VISUAL_DOCKER_TIMEOUT_MS` 调整；超时或收到 `SIGINT`/`SIGTERM` 时会关闭浏览器与测试服务器并删除容器。
- 基线路径：`tools/visual/baseline/<target>/<page>.png`。

## 新增或修改场景

- 截图后用挂起的资料保存验证标题不可继续输入，切换到单日多行备注夹具验证清单定位确实可见；行程记账与预算阶段用 Shift+Tab 检查焦点命中，避免吸顶栏遮挡。手机行程与草稿地图另验证单日目录按内容占高、手动收放以及全部日期可滚动。
- 单项预算阶段的金额与差额只在摘要展示，展开后保留项目、原单和不同的不可比原因。桌面账单主金额突出、次金额弱化，两者共用详情入口。

- 新增页面、弹层、表单、空态、错误态、加载态或其它影响视觉/布局的交互时，在 `tools/visual/run.mjs` 增加场景，在 `tools/visual/src/fixtureData.ts` 提供确定性数据；等待业务就绪使用稳定 `data-testid` 或明确结构选择器，固定延迟只允许用于字体与动画收尾，不能用来掩盖业务状态未就绪。
- 场景可声明 `fixture`、多步 `steps`（`waitFor` / `click` / `press` / `scrollTo` / `fill`，可按 `targets` 区分桌面与移动端）与额外的 `checks`（见上文可用检查）。
- `plans` 与 `expenses` 在截图前核对可见金额；账单详情和手机结算展开在独立页面检查，不改变截图状态。可从仓库根目录用 `npm exec --workspace=@tripatlas/ui -- vitest run ../../tools/visual/expenseScenario.test.mjs --root ../..` 单独核对真实分摊、结算和摘要是否符合共享的手算期望。
- 每日行程与草稿地图场景用键盘触发地点定位；草稿编辑另检查手机地点地图按钮的 44px 热区及其与编辑按钮不重叠。桌面行程与预算用鼠标检查筛选栏箭头、滚轮与拖动不误选；手机检查不显示箭头。
- 手机账单详情、记账和行程快记场景用 Chromium 触控事件验证拖动中的位移、遮罩渐隐与短拖复位，再截图比较。
- 行程地图滑向编辑、横滑日期和记账底栏两键间双向滑动均不得触发点击。删除账单须先确认，删除后再记账时检查备注内容、焦点与分摊选择。
- `expenses-confirm-discard` 检查手机抽屉的放弃确认框、默认焦点以及选择「继续编辑」后金额保持不变。
- 预算复盘检查展开项悬停样式、筛选行间距与点击命中；桌面草稿检查决策栏居中。桌面行程和草稿在地点卡片、交通卡片与地图站点间交替选择，检查跨天同名地点的单选、旧卡片边框残留、重复坐标按钮及再次点击取消选中。
- 手机行程、草稿编辑与删除后再次记账场景在截图后验证交互：真实触点打开地图而不误入编辑；键盘选中的日期、未预先滚动即选中的预算类别均完整进入横向滚动区；最后一位均分成员可完整滚动至底部操作栏上方且保留 44px 热区，均分成员可独立勾选、备注可获得焦点。`--check-only` 同样运行这些检查，但不截图。
- `mobile` 为 411 × 923 主视口。`itinerary` 在九日样例外再加载一天和三十天样例，检查首尾、方向键、焦点与今天标记；`import-pasted` 模拟旋转至 923 × 411 的粗指针环境；`draft-compare` 检查修改前文本不过度划线，并额外用 320px 宽和 150% 按钮文字检查操作栏。额外检查不写入主视口图片，文字压力测试不等同于系统大字或浏览器缩放。
- `conflicts-loading`、`conflicts-denied`、`conflicts-readonly` 分别固定权限未返回、成员已移除、服务端禁止解决冲突，三者均不得展示保留候选操作。`offline-missing` 固定本机缺一份长文件名附件，检查文件名与重新检查入口，不下载实际附件。
- 本机完成视觉夹具构建后，可从仓库根目录执行 `node tools/visual/draft-review-walk.mjs`，用本机 Playwright Chromium 复核跨天移动的新增与删除标记、删除标签对比度、键盘逐处审阅及焦点返回。该脚本读取 `tools/visual/dist`，不更新基线，不替代 Docker 比对。
- 场景必须先在固定镜像中运行并查看实际图与 diff，确认变化符合预期后再用 `--update` 写入基线；不要通过删除场景、覆盖基线或放宽断言/阈值来让失败通过。
- 影响渲染、布局或交互呈现的共享 UI 改动，提交前运行完整 `npm run visual:docker:test`；仅调试时使用 `--target` / `--page` 定向运行。

## 工作区性能实验

从仓库根目录运行 `node tools/visual/workspace-benchmark.mjs 3`，参数是每组重复次数。使用已安装的 Playwright Chromium；使用本机 Chrome 时设置环境变量 `PLAYWRIGHT_CHANNEL=chrome`。脚本单独构建临时页面，使用真实时钟，不写视觉基线。输出为逐行 JSON，仅在本地分析，不提交环境或测量结果。

每轮分别用 1 天 2 笔、30 天 2 笔、1 天 300 笔合成数据，各在新浏览器上下文浏览 12 张卡，只打开第一份计划，再从列表返回同一计划。`first` 和 `return` 分组统计点击至壳、正文可见及实际切日生效的毫秒数（含自动化操作开销）。记录中位数与慢样本；小样本不推断线上分位数。`otherReads` 是未打开计划的累计预取读取数，`openedWithoutNewBundleRead` 表示打开前已有读取且进入时未额外读取，不代表所有缓存都命中。`before`、`after` 用来区分刷新与重复请求。

`edit` 在访问全部分区后试填行程，不提交。`editMs` 从回到行程后准备进入编辑计到输入生效且焦点仍在输入框。隐藏面板 DOM 变动数不是 React 渲染次数；可用时记录的堆内存受垃圾回收影响。固定桌面环境、重复次数和浏览器版本后再比较，不把合成服务耗时当作网络、SQLite 或 Android 真机性能。
