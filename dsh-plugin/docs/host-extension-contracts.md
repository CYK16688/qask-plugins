# DSH 扩展点需求

Qask 使用 `main` 和 `sidebar.panellist` 注册面板与全局入口，并通过 `sidebar.workspaces.session.menu.item` 注册会话操作。

## DSH 0.4 的接入边界

插件仅支持 DSH 0.4 系列（从 `0.4.0-rc.1` 起）。窗口由 `sessionData.create` 写入初始事件与继承范围，再交由 `agents.createFromData` 装配。启动前检查路由、会话、事件和模型目录接口，打开存储后核对读写接口与初始值格式，再按实际宿主能力启用各项操作。平台判断、宿主服务和原生界面装配都留在 `dsh-plugin`。已有工作台、采纳记录、分支和会话沿用各自的数据协议。

| 功能 | 插件如何接入 |
| --- | --- |
| 工作台请求 | 路由声明认证要求，核对宿主传入的 owner 和请求生命周期 |
| 模型目录 | `modelController.catalog()` 读取目录，`llm.isModelInCatalog` 与 `resolveCallConfig` 校验选择和推理等级 |
| 分窗选择 | 通过 `conversation.input.model` 插槽复用原生控件。每窗保存独立选择和提交状态，按该窗自己产生的事件确认模型。模型按钮不写全局默认值 |
| 会话正文 | 用 `sessions.retain` 请求 `facets: {conversation: true}`，卸载时释放引用 |
| 组合状态 | 从 `uiSession.sessionStatus` 读取状态。前台窗口显示正文后才通过 `mark` 同步已读 |
| 目录和网页 | `desktop-capabilities.ts` 在使用时读取 `uiWorkspace.pickDirectory` 和 `dshDesktop.browser`。只在浏览器提供获取、释放和打开请求订阅三项能力时显示网页入口 |

`native-agent-capabilities.ts` 集中处理 Agent 装配、模型写入、权限预设和会话释放。原生 Agent 创建时还要使用 DSH 会话控制器内部的预设装配和图片请求串行队列。删除或释放会话时需要确认 DSH 对应的生命周期句柄。宿主升级要重新验证这些约定，无法确认归属时保留会话。DSH 的原生 `/model` 命令仍按宿主规则保存默认模型，分窗选择请使用输入框的模型按钮。

## 项目下的工作台分组

`dsh-client-ui-sidebar/src/client/contract/slots.ts` 中的 `sidebar.workspaces` 负责整个工作区浏览器。`dsh-client-ui-workspace/src/client/contract/slots.ts` 提供会话行装饰、行操作和菜单贡献。Qask 需要一个可向指定工作区提交分组和成员引用的注册接口，由 DSH 管理混排、选中状态和键盘导航。

工作台需携带贡献者命名空间及其稳定分组 ID，成员引用使用 DSH 会话 ID。DSH 保有原生工作区与会话记录，现有置顶、归档、搜索和权限仍由宿主决定。卸载贡献者或段落加载失败后，普通会话行可继续访问。原生列表目前缺少分组插槽，Qask 通过工作区行标识挂载组合行。`workspace-tree.ts` 识别原生顶层和嵌套分组中的工作区行，排除其他任务树。升级需检查行标识、虚拟滚动和键盘导航。

## 输入与工作树

- `conversation.blocks` 在尚未选择模型或选择正在写入时暂停该窗输入。模型按钮保持可用。释放时只撤销本插件持有的输入锁。
- 清理请求带上当前客户端仍在提交的会话。服务端核对工作目录、Agent 运行状态、队列、广播和建窗状态。无法读取活动会话时拒绝清理。
- 插件无法跨客户端提前感知发送操作。其他客户端已点发送、宿主尚未入队时，当前客户端看不到该请求。通过 `agent/pre-step` 在首次模型调用前再次检查窗口模型及工作目录。若清理先完成，按记录恢复原分支。分支已确认删除时终止本轮，保留历史。
- 原生 `@` 和 `/` 查询使用 `inputTriggers.registerSource`。文件查询恢复工作树后由 `refreshOpenMenu()` 重新请求原生候选，文件定位、文件夹和会话引用仍由 DSH 处理。普通历史浏览及后台预热不触发恢复。

## 空白会话归属

DSH 的「新建会话」会复用工作区内的空白成员。新工作台的空白窗口先登记在组合中，首次执行时通过 `workspace.attachSession` 加入原工作区。继承了对话轮次的会话可以直接加入。升级首次加载时仅取消已核实归属且仍为空白的旧工作台窗口的工作区成员关系，保留组合、会话日志、分支和工作树。跳过已归档、身份不符或已有对话的成员。

## 兼容标识

包名和 Cordis 插件名采用 `dsh-qask`。工作台 API 客户端使用 `/qask/api`，例如 `/qask/api/workbench.recovered`。`/multipane/api` 与旧 `comparison.*` 方法经过同一处理器和鉴权。已安装 Cordis 条目 ID 和面板 ID 继续指向升级后的组件，以保留宿主配置覆盖与固定状态。历史浏览器键、记录协议及 Git 工作树地址由各自的持久化协议保留。 [名称与升级兼容](../../docs/workbench-architecture.md#名称与升级兼容)
