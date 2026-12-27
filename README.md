# 请外援 · Qask Workbench

在 DeepSeek Harness Desktop 或 Pi 里并排使用多个模型。把同一个问题广播给几个窗口，比较各自的答案。也可以让不同窗口分别实现功能、补测试，再把选中的提交合回目标分支。

[DSH 插件](dsh-plugin/README.md) · [Pi 扩展](pi-plugin/README.md) · [npm](https://www.npmjs.com/package/dsh-qask) · [版本下载](https://github.com/CYK16688/qask-plugins/releases)

![DSH 双窗对比笔记搜索的两种实现](dsh-plugin/media/hero.png)

上图为 DSH Desktop 0.4.0-rc.1 实际界面，示例内容由本地模拟模型提供。

## 在 DSH 里怎么用

| 想做什么 | 从哪里开始 |
| --- | --- |
| 先讨论方案 | 项目菜单选 **只读多窗对话**。广播问题，等两窗回答后点 **综合分析**。 |
| 从已有对话请外援 | 在输入区动作列表选 **请外援**，第一窗沿用原会话。可预览结果并 **带回原对话**。 |
| 并行开发 | 分窗布置任务，每个新增可写窗口使用独立 Git 工作树。选文件提交，再预检并 **合入代码**。 |
| 交叉评审 | 工作树菜单选 **代码评审**，默认新开两个只读窗口，可把意见带回原工作台。 |
| 选定方案继续 | 点 **采纳**，检查合入和清理范围。下一轮可从选定提交继续，各窗保留对话。 |
| 并排用 AI 网站 | 打开 **网页对话**，勾选网站后广播。自定义网站默认只填草稿。 |

模型调用会分别产生用量。发送前请检查代码、附件与接收方。[DSH 图文说明](dsh-plugin/README.md) · [使用指南](dsh-plugin/docs/user-guide.md)

## 安装

### DeepSeek Harness Desktop

dsh-qask 0.2.7 仅支持 DSH 0.4 系列（从 0.4.0-rc.1 起）。先启动一次 DSH Desktop，让应用创建桌面配置，然后完全退出。使用 DSH Desktop 随附的 `dsh` 命令从 npm 安装插件。

```sh
dsh plugin --profile desktop add dsh-qask@0.2.7
```

刚发布时，DSH 随附的 pnpm 可能因最短发布时长限制选到旧版。请保留命令中的版本号。如果组织策略要求等待，可稍后再装。

如果 macOS 上的 `dsh` 提示 `desktop` 配置只能由 Electron 管理，直接调用应用随附的 CLI。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-qask@0.2.7
```

重新打开 DSH Desktop，在侧栏选择「请外援」。[DSH 使用说明](dsh-plugin/README.md)

### Pi

安装 Pi 和 Node.js 22.19 或更高版本后，从源码构建并安装 `pi-qask` 扩展。

```sh
git clone https://github.com/CYK16688/qask-plugins.git
cd qask-plugins
npm ci --prefix pi-plugin
npm run build --prefix pi-plugin
pi install "$(pwd)/pi-plugin"
```

重新启动 Pi。在终端输入 `/qask` 接续当前会话，或用 `/qask new` 打开独立工作台。[Pi 使用说明](pi-plugin/README.md)

如果只想在桌面上并排使用 AI 网站，可以直接安装 [Qask 桌面版](https://github.com/CYK16688/Qask)。

## 开发与发布

`workbench-core/` 管理广播、结果、工作树和合入，`workbench-ui/` 提供共享界面。`dsh-plugin/` 和 `pi-plugin/` 分别接入各自宿主的会话、模型、审批和原生交互。两个插件各自维护版本号、依赖锁文件和安装包。

从仓库根目录运行目标插件的命令。DSH 需要 Node.js 22.12 或更高版本，Pi 需要 Node.js 22.19 或更高版本。

```sh
npm ci --prefix dsh-plugin
npm run verify --prefix dsh-plugin

npm ci --prefix pi-plugin
npm run verify --prefix pi-plugin
```

发布从本仓源码构建，每个插件包都附带对应源码与许可证。[发布流程](dsh-plugin/docs/release.md) · [工作台架构](docs/workbench-architecture.md) · [AGPL-3.0-or-later](LICENSE) · [商业授权](COMMERCIAL-LICENSE.md)
