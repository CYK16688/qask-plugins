# 请外援 · dsh-qask

「请外援」是 DeepSeek Harness Desktop 的多模型工作台，可以把同一项目的不同模块分给多个模型并行开发，完成后按需合入代码，也可以把同一个问题交给不同模型，比较各自的方案后更快选定做法，还能同屏使用多个 AI 网站，一次输入、对照回答。

**适用版本**　DeepSeek Harness Desktop 0.4.x（从 0.4.0-rc.1 起）。仍使用 DSH 0.3 的用户请先升级宿主。

以下截图来自 macOS 上的 DSH Desktop 0.4.0-rc.1，使用临时项目和本地模拟模型展示操作。

## 安装和升级

### 在 DSH 里安装

1. 打开 **插件 → 添加插件**，选择 **npm 官方源**。
2. 输入 `dsh-qask`，点击 **安装**。
3. 在安装完成页核对版本，点击 **立即启用**，从侧栏打开 **请外援**。

**提示版本不兼容，或实际装到了旧版？** 搜索结果展示的版本可能与安装结果不同。请查看 [npm 的 latest 版本](https://www.npmjs.com/package/dsh-qask)，在包名后加上 `@` 和该版本号重新安装，或使用下方命令自动获取最新版。直接输入 `dsh-qask@latest` 也可能受发布时间限制。

### 通过插件市场更新

如果已安装 DSHMarket，打开 **已安装**，找到 **请外援**，有新版时点击 **更新**。按提示完成更新后，在插件详情页核对版本。没有安装 DSHMarket，或更新后仍是旧版时，可直接使用下面的命令。

### 用命令行安装或升级

先启动一次 DSH Desktop，再完全退出。以下命令需要 npm 和 Desktop 随附的 `dsh`。每次执行都会先查询 npm 的 `latest` 版本，再将具体版本号交给 DSH 安装。

```sh
dsh plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

如果终端里的 `dsh` 版本不同，macOS 可直接执行以下命令。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

### 从 GitHub 下载安装脚本

下载 [install-desktop.mjs](https://raw.githubusercontent.com/CYK16688/qask-plugins/main/dsh-plugin/scripts/install-desktop.mjs)，完全退出 DSH，在下载目录运行 `node install-desktop.mjs --latest`（Node.js 22.12+）。脚本从 npm 官方源查询最新版，通过 Desktop CLI 安装，核对插件注册和实际版本。查询或核对失败会报错。

### 安装后

重新打开 DSH，在侧栏点 **请外援**，选择项目和各窗口的模型。已有会话可从输入区动作列表进入，第一窗保留原对话。升级后可在 **设置 → 备份与恢复 → 宿主接口检查** 查看当前能力。

## 并行分工

![两个窗口分别实现笔记搜索和编写测试](https://raw.githubusercontent.com/CYK16688/qask-plugins/main/docs/images/parallel.png)

1. **分工**　让一个窗口写搜索逻辑，另一个补测试。在各自输入框下达任务，用广播交代共同约束。新增可写窗口使用独立 Git 工作树，项目没有首个提交时，先核对要纳入的文件。
2. **评审**　在工作树菜单点 **代码评审**，默认用两个新建的只读窗口检查差异。新文件按需勾选。评审意见可以带回原工作台，核对后再发送。
3. **合入**　在各窗 **选择文件并提交**，再点 **合入代码**。确认目标分支、来源窗口和文件。可以逐窗合入或一次合入多路，冲突解决后重新预检。合入只更新本地分支。
4. **继续**　如果多个窗口做的是同一道题，点 **采纳** 选定一路，核对合入与清理范围，再从选定版本继续多窗对话。来自原会话的任务也可以 **带回原对话**。删除工作树前请检查未提交文件。

![合入代码预检中选择目标分支和来源窗口，核对提交与文件](https://raw.githubusercontent.com/CYK16688/qask-plugins/dsh-qask-v0.2.7/dsh-plugin/media/worktree.png)

## 同题对比

![把笔记搜索需求广播给两个窗口，分别对照本地索引与服务端检索方案](https://raw.githubusercontent.com/CYK16688/qask-plugins/dsh-qask-v0.2.7/dsh-plugin/media/hero.png)

例如给笔记应用加搜索，先在项目菜单选 **只读多窗对话**，无需初始化 Git。勾选两个窗口，在底部广播栏发一次问题。之后可以单独追问一个窗口，或在 **历史记录 → 广播轮次** 找回当时的回答。

同一轮至少有两个文字回答后，点 **综合分析** 会直接发送本轮问题、回答、相关改动和测试记录。默认使用主线模型，独立工作台使用第一窗。要先看材料或换模型，点旁边的箭头，选 **选择窗口和模型**。

![综合分析可选择接收窗口、模型并预览本轮材料](https://raw.githubusercontent.com/CYK16688/qask-plugins/dsh-qask-v0.2.7/dsh-plugin/media/compare.png)

## AI 网页多开

![同屏打开 ChatGPT 和 Gemini，使用底部广播栏提问](https://raw.githubusercontent.com/CYK16688/qask-plugins/main/docs/images/web.png)

从工作区菜单或工作台顶部打开 **网页对话**。默认并排显示 ChatGPT 和 Gemini，可选七个预设或添加自定义网站。勾选要接收消息的网站再广播。自定义网址默认只填草稿，附件需要在网页内手动发送。网页显示发送状态未确认时，先核对网站记录，避免重复发送。

**用量和隐私**　各模型分别计费。默认允许 Agent 自主请外援，可在设置中关闭。综合分析、评审和网页广播可能把代码或对话交给其他模型或网站，请先检查材料。网页添加附件时就可能开始上传。

[完整使用指南](https://github.com/CYK16688/qask-plugins/blob/main/dsh-plugin/docs/user-guide.md) · [安装与构建](https://github.com/CYK16688/qask-plugins/blob/main/dsh-plugin/docs/release.md) · [桌面验证](https://github.com/CYK16688/qask-plugins/blob/main/dsh-plugin/docs/mount-verification.md) · [npm](https://www.npmjs.com/package/dsh-qask)

## 许可证

[AGPL-3.0-or-later](https://github.com/CYK16688/qask-plugins/blob/main/LICENSE) · [归属声明](https://github.com/CYK16688/qask-plugins/blob/main/NOTICE) · [商业授权](https://github.com/CYK16688/qask-plugins/blob/main/COMMERCIAL-LICENSE.md)

发布包的 `release-source/` 包含对应源码和构建脚本。
