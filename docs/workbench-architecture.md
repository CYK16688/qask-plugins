# 请外援：共享核心与独立宿主

## 目录与依赖

| 目录 | 职责 |
| --- | --- |
| `workbench-core/src` | 工作台、广播批次、结果、Git 快照/应用/回收、历史数据；共享 API 与工具定义 |
| `workbench-ui/src` | 布局、设置、广播、结果和网页窗口；聊天组件与浏览器能力由宿主注入 |
| `dsh-plugin/src` | DSH 服务与事件适配、原生聊天、侧栏、插件入口；兼容旧模块导出 |
| `pi-plugin/src` | Pi 原生会话/实时主线、队列、团队、审批、桌面窗口与聊天渲染 |
| `dsh-plugin/src/theme.css` | DSH 原生设计变量映射和原生聊天尺寸适配 |
| `pi-plugin/theme.css` | Pi 独立颜色、字体、圆角、阴影 |
| `workbench-adapters` | 旧构建、测试及模块路径的兼容入口，业务实现已移入 Pi 插件 |

宿主在插件入口组装 `ComparisonService`。原生会话、权限、归档、模型、投递和采纳上下文由 `ComparisonNative` 的各项接口提供。宿主适配层负责工具注册，把原生事件转换为共享格式。共享工具接收 sessionId、events、callId、子任务身份与取消信号。

`WorkbenchRuntime` 承接工作目录、Git 工作树、快照、清理和排他操作。DSH 和 Pi 从各自入口注入同一个本地 Git 实现，通过各自的 `WorkbenchStore` 保存状态。界面、API 与服务读取宿主的同一份 `WorkbenchPolicy`。例如 DSH 的工作树和脏目录规则在服务入口执行，Pi 则保留只读工作台的入口。两端以相同 HTTP 契约测试验证 API 和兼容路由。

新增宿主时，原生会话和权限由宿主适配。复用本地 Git 后端要求目标仍提供兼容的路径、文件系统和进程语义。Web 或远程宿主可以由其后端实现这些接口，需要单独验证 Git、文件系统和协调能力。共享 UI 的设置、刷新、提交确认分别维护，Git 回执核验由核心的 `comparison-receipts.ts` 承担。

共享 UI 使用 `--qask-*` 外观变量。DSH 注入自己的原生聊天组件，Pi 注入连接真实 Pi 会话的聊天组件；不要求 Pi 模仿 DSH 内部服务。网页 bridge 也是注入项，缺少嵌入能力时不假装已适配。

## 状态归属与清理

| 操作 | 负责模块 | 约束 |
| --- | --- | --- |
| 广播投递 | `workbench-core/src/broadcast-delivery.ts` | 按批次核对会话、采纳轮次和附件。宿主事件只重排已取得原生序号的消息。 |
| 采纳后清理 | `workbench-core/src/adoption-cleanup-queue.ts` | 服务持有工作台和工作树分配锁。队列在重启后重新读取任务，核对令牌和有效期，关闭时取消定时器。 |
| 清理详情 | `workbench-ui/src/adoption-cleanup-status.ts` | 每个任务按令牌隔离弹窗和错误提示。重试或保留都要提交对应令牌。 |
| 推送提示 | `workbench-core/src/git-push-hint.ts` | 从 Git 配置解析远端和完整分支映射。目标不明确时隐藏命令。 |
| 原生会话记录 | `dsh-plugin/src/workbench-records.ts` | 打开存储和恢复备份时校验记录。永久删除确认后移除该会话的凭据、归属和采纳正文，保留移除标记。 |
| 内嵌网页面板 | `dsh-plugin/src/web-panels.ts` | 工作台 ID 决定面板和草稿归属。独立入口使用单独的键。删除时释放对应面板并拒绝晚到的回执写回。 |

修改持久化类型后，从仓库根目录运行 `node workbench-core/test/support/generate-state-schema.mjs` 更新校验表。运行 `npm run verify --prefix dsh-plugin` 可同时检查类型、构建、共享核心、共享界面及 DSH 测试。

## 运行时工具边界

插件的运行时工具限于 Git 原生命令和当前宿主官方提供的原生工具、服务与界面。DSH、Pi 和后续适配的宿主都遵循这条规则。第三方插件、第三方 Git 客户端和其他外部应用均不作为用户完成操作的前提。

分支、提交和工作树的状态以本地 Git 为准。工作台在宿主内把这些状态与窗口、会话和采纳决定对应起来，让用户查看差异、确认合入、分别选择要清理的工作树和本地分支，再进入下一轮。适配层探测官方可选能力，例如 DSH 的本地变更面板。宿主缺少展示能力时，工作台可以用 Git 提供的数据自行呈现。涉及写入或删除时，只有能核实权限、占用和归属才开放操作。

Pi 的 `/qask` 入口使用 Pi SDK 的终端交互。DSH Desktop 提供原生网页承载。Pi 在 macOS 14 及以上使用两个插件随包提供的 WebKit 窗口。图形工作台只连接当前 Pi 实例的本地地址，AI 网站使用独立的窗口和数据域。两端使用同一个网页投递适配器。

写入试做先探测当前系统能否建立隔离。macOS 使用 Seatbelt，Linux 使用插件自带的静态程序创建命名空间与系统调用过滤。系统策略拒绝时保留只读操作。进程锁和 Git 清理在 Linux 读取 `/proc`，在 macOS 使用随包的原生程序。发布包携带可执行文件和对应源代码。[Pi 平台支持](../pi-plugin/README.md)

## 数据兼容

DSH 使用宿主 `storageDomain` 的 `qask_workbench` 域保存工作台状态、会话归属、采纳上下文及复测凭据。首次启动读取并校验旧 `state.json`，提交到宿主存储后保留原文件供查阅。完整备份在同一锁内读取状态和宿主记录。已经迁移的域缺失时，插件只开放恢复接口，直到用户确认用完整备份恢复并重启。对于宿主拒绝打开的损坏介质，恢复页可以列出备份，修复后端后再写入。同一个 `DSH_HOME` 只允许一个实例运行 Qask，因为域的缓存和变更通知限于当前进程。Pi 沿用自己的状态存储。[DSH 存储实现](../dsh-plugin/src/workbench-storage.ts)

会话目录、原生历史和忙闲状态以宿主为准。正式归属在创建候选前预留，待会话日志持久化后绑定其原生身份。历史候选须由已导入的窗口和原生记录共同印证。工作台记录缺失时，Qask 根据持久归属和仍存在的原生会话重建可查看的分组。归属冲突、已卸载的成员和已删除的工作台不参与恢复。恢复分组只通往原生会话，状态备份仍用于恢复留有完整记录的工作流程。

升级保留原 run、session、request ID、继续执行引用、浏览器键和已登记工作树地址。历史记录的名称属于对应的持久化协议。

## 名称与升级兼容

| 用途 | 名称与兼容规则 |
| --- | --- |
| 项目、安装与运行时 | 仓库为 `qask-plugins`，产品为 Qask（请外援），DSH 包和插件 ID 为 `dsh-qask`，Pi 包为 `pi-qask`。 |
| 工作台 API | 新客户端使用 `/qask/api`，例如 `/qask/api/settings.get` 和 `/qask/api/workbench.recovered`。旧 `comparison.*` 方法与 `/multipane/api` 由同一处理器和鉴权接受。 |
| DSH 配置和窗口 | 保留 Cordis 条目 `multipane` 和既有面板 ID，使配置覆盖、固定面板和已有布局继续匹配。 |
| 物理存储和工作树 | 两端的新 profile 都使用 `plugin-data/qask`，其下 `workbench` 存放状态文件与锁，`snapshot-vault` 存放快照。DSH 的权威状态域为 `qask_workbench`。已有 profile 继续使用原有状态目录、锁、快照库和已登记的工作树路径。新建的插件托管 Git 工作树统一写入 `plugin-data/qask/worktrees`。同时发现两套状态目录时，插件要求先核对数据。 |
| 业务代码 | `comparison` 表示对比流程，`workbench` 表示工作台。它们用于各自的业务模块和类型。 |

每个宿主显式配置工作台状态、快照库和会话删除任务的目录。有旧版窗格数据的宿主可同时配置其读取位置。DSH 适配层从现有 `DSH_HOME` 解析历史路径，Pi 从自己的数据目录解析。同一个存储实例始终使用创建时配置的状态目录和快照库。低层快照操作需要所属宿主的数据作用域，缺少作用域会直接报错。

两个插件分别打包，安装后的运行文件无需查找仓库内另一插件的源码。

DSH 和 Pi 使用 Node 主线程持有进程间租约，串行发布状态变更，并让快照回收等待快照访问结束。快照从当前状态释放后进入队列，保留的备份仍能保护其快照。旧版本遗下且没有释放记录的快照会保留。重新引用以后，下一次有记录的释放可以把它加入队列。

新备份绑定实际数据目录与快照库，按所属配置轮换。默认配置的旧版备份在用户确认来源后可以恢复。恢复时重新核对状态、快照和 Git 对象，并保存当前状态用于回退。备份恢复依赖快照库，同一个 profile 和快照库的所有进程需要一起升级。

在 POSIX 上，文件后端先同步 Git 对象、引用和快照清单，再发布引用它们的状态。恢复先同步用于回退的备份，再发布恢复结果。回收开始前重新核对并同步决定对象保留范围的状态和备份目录。使用宿主存储后端时，宿主负责其状态事务的持久性。

自动测试启动器强制隔离 DSH_HOME 和 QASK_WORKBENCH_DATA_DIR。目录隔离测试同时验证被保护目录原文件字节不变，历史兼容测试验证记录、ID 和未知字段保留。

## 构建与验证

```sh
npm ci --prefix dsh-plugin
npm run verify --prefix dsh-plugin
npm ci --prefix pi-plugin
npm run verify --prefix pi-plugin
node --test workbench-core/test/*.mjs workbench-ui/test/*.mjs
```

DSH 产物是 `dsh-plugin/lib`，含共享 ESM chunks 与宿主原生 client bundle。Pi 产物是 `pi-plugin/dist`，插件入口 `pi-plugin/extension.mjs`；旧 `workbench-adapters/dist/pi` 仍输出兼容安装包。

常规 CI 和发布共用的打包校验会先运行共享测试。依赖检查允许共享 UI 使用核心，核心只依赖自身和 Node 内置模块。主题检查自动发现有包清单的 `*-plugin` 目录。使用共享 UI 的宿主在根或 `src/` 提供一份 `theme.css`。仅使用核心的宿主可以提供自己的界面。

共享功能变更应跑两端测试；宿主 SDK 改动先改该宿主 adapter。主题变更仅改本端 theme。每次升级必须再验证主线唤起、继承上下文、两模型广播、结果选择/带回、继续执行及重启恢复；mock provider 测试不能替代真实模型验收。

## 宿主能力边界

- Pi 已进入原生 steer 队列的单条消息不能可靠单独撤回；工作台排队阶段可取消，不将未确认取消标成成功。
- 实施能力由真实沙箱探测和权限决定，不用提示词代替写入隔离。Pi Windows 等未验证能力不能宣称与 DSH 等同。
- 测试“通过”需要可归属的真实退出码。`cd ... && node --test` 等组合命令仍保守标为报告结果；独立 `node --test` 才能确认为本轮复测。
- 新宿主在自己的 `<name>-plugin/` 接入会话恢复、上下文边界、模型选择、队列投递、子任务汇总、权限、结果事件和继续执行。实测至少覆盖消息取消结果、事件顺序和结果归属，以及持久化后重启恢复。
- 工作树清理、多轮采纳、从已有结果续聊、合入后的主线接续和新一轮广播的工作树隔离是独立的宿主策略。适配层按实际支持声明，UI 和服务端使用一致的策略。

## 验证

[DSH 桌面验证](../dsh-plugin/docs/mount-verification.md) · [共享状态检查](verification/invariants-2026-12-09.md) · [Pi 验证](../pi-plugin/README.md)
