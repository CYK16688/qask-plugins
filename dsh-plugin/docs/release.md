# 请外援的构建与发布

`CYK16688/qask-plugins` 同时维护 DSH 插件和 Pi 扩展。日常开发在同一仓库进行，发布时选择其中一个包。Qask 桌面应用在 [Qask 仓库](https://github.com/CYK16688/Qask) 单独构建和发布。

## 安装

**DSH**　先启动一次 DSH Desktop 以初始化配置，再完全退出。使用 DSH 自带的 CLI 安装，重新打开应用后，在侧栏选择「请外援」。

```sh
dsh plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

这条命令需要 npm。每次运行都会先查询 npm 的 `latest` 版本，再交给 DSH 安装。直接让 DSH 解析 `@latest` 时，随附的 pnpm 可能因发布时间限制选到旧版。

如果 macOS 提示 `profile "desktop" is managed exclusively by the Electron application`，终端调用的是另行安装的 CLI。改用桌面应用随附的命令：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

从仓库根目录运行 `node dsh-plugin/scripts/install-desktop.mjs --latest` 也可安装 npm 正式版。它会校验 Desktop 配置和实际安装的模块，避免把遗留的 `link:` 开发快照误认成同版本的正式包。安装后在插件详情页核对版本和运行状态。开发快照和手动指定的旧 tarball 仍对应各自构建时的版本。

DSH 图形界面的 **添加插件** 由宿主解析包名。新版本刚发布时，搜索结果可能显示最新版本，安装器却选中更早的包。已有安装还可能沿用旧的版本范围。升级时建议使用上面的命令或脚本。请使用 npm 官方源并填写 `dsh-qask@版本号`，版本号以 [npm latest](https://www.npmjs.com/package/dsh-qask) 为准。若所在环境有发布时间限制，请遵守本地策略，无需关闭全局检查或强行允许不兼容的旧版。

此前通过 `add github:CYK16688/dsh-qask` 安装的用户，升级时请改用上述 npm 命令，或把 `add` 后的整个参数换成经过验证的本地 `.tgz` 路径。GitHub 的 `main` 现在同时存放两个插件的源码。使用其他 profile 时，将 `desktop` 换成相应名称。旧包 `dsh-multipane` 的用户可在新版安装成功后，在同一 profile 执行 `dsh plugin --profile desktop remove dsh-multipane`。

**Pi**　从源码安装见 [Pi 安装与用法](https://github.com/CYK16688/qask-plugins/tree/main/pi-plugin#readme)。拿到 Actions 构建的 Pi tarball 后，也可以将它解压到长期保留的空目录，安装运行依赖，再把该目录交给 Pi。例如在存放 tarball 的目录运行以下命令，将文件名换成实际版本：

```sh
mkdir -p "$HOME/.local/share/pi-qask"
tar -xzf pi-qask-X.Y.Z.tgz -C "$HOME/.local/share/pi-qask" --strip-components=1
npm install --prefix "$HOME/.local/share/pi-qask" --omit=dev
pi install "$HOME/.local/share/pi-qask"
```

Pi 扩展通过已安装的 Pi 宿主加载 SDK，随包源码的开发依赖锁定了用于构建和回归测试的 SDK 版本。

## 在 macOS 上验证当前 DSH Desktop

在 `dsh-plugin` 目录执行以下命令。脚本使用已安装的 DeepSeek Harness、独立的 Electron 用户目录和 DSH 配置、临时 Git 仓库，以及两个只在本机响应的模拟模型。它会打开一个中文桌面窗口，退出后清理测试目录。运行期间不要操作测试窗口。

```sh
npm ci
npm run test:desktop
```

脚本检查原生分窗、独立模型选择、广播、综合分析、侧栏恢复、工作树与 Forge 评审预览失效、强制只读评审、提交和合入。它直接检查模拟模型收到的材料以及 Git 文件内容。真实模型质量、在线 PR 和第三方网站登录需另外验证。

自定义安装位置时，将 `DSH_DESKTOP_BINARY` 指向可执行文件。验证已解压的安装包时，将 `QASK_DESKTOP_PACKAGE` 指向含 `package.json` 和 `lib/` 的包目录。验证 Better Sidebar 共存时执行以下命令。

```sh
QASK_BETTER_SIDEBAR="$HOME/.dsh/profiles/desktop/node_modules/dsh-better-sidebar" npm run test:desktop
```

### DSH 升级验收

1. 在新版 DSH 上运行 `npm run test:desktop`，检查实际宿主版本和六项接口。使用隔离配置，不影响日常桌面。新宿主无需登记版本号。
2. 发布时运行 `npm run release`。桌面验收通过后，脚本自动记录系统、架构、实际 DSH 版本、插件版本及运行文件的 SHA-256。将 `docs/desktop-validation.json` 与源码一起提交。同一构建在不同宿主上的通过记录会合并，运行文件变化后重新记录。
3. GitHub 发布 npm 或 GitHub Release 前会核对实际 tarball，缺少实测记录或运行文件不同都会阻止发布。普通 CI 与仅打包不要求桌面记录。该记录仅用于发布核验，不限制用户升级 DSH。

## 真实模型的发起时机

在 DSH 插件目录使用支持 Zstandard 的 Node.js 版本。准备一份只包含模型提供方和默认模型的 DSH 补丁。密钥通过提供方的环境变量传入。此检查会向该提供方发送合成任务并产生实际用量。

```sh
export QASK_MODEL_PATCH=/path/to/model-only.yml
export QASK_PROVIDER=provider-id QASK_MODEL=model-id
QASK_EVALUATE_INTENT=explicit npm run test:desktop
QASK_EVALUATE_INTENT=proactive npm run test:desktop
```

`explicit` 用例验证旧版配置升级后的明确请求，`proactive` 用例验证自主判断。两组都应收到允许主动发起的提示。设置 `QASK_NO_PRESET=1` 可验证无预设时外援沿用主线模型。设置 `QASK_EVALUATE_INTENT=workbench` 会使用指定的真实模型完成双窗广播、历史切换、默认窗口综合分析和只读双窗评审。该模式会向模型发送合成问题和临时仓库中的示例改动，产生调用费用。

用 `QASK_CASES=independent,changed` 选择对应模式下的用例。每组使用临时 Desktop 配置和临时 Git 仓库，保留旧版确认偏好以验证直接启动。真实调用可能创建工作树、启动额外模型并产生费用。用 ask-count 验证先在对话中询问数量、再按答复开窗。脚本读取该次会话的模型、当前权限、工具事件及工作台记录。输出中的 `callMs` 从用户回合开始计至发起工具调用，包括模型等待和之前的工具耗时。超时、模型不符或工具登记失败均不能算通过。模型可以自主选择是否求助，主动模式的预期是该样例的评测目标。

## 从源码打包

进入目标插件目录后运行以下命令。DSH 需要 Node.js 22.12+，Pi 需要 22.19+。

```sh
npm ci
npm pack
```

DSH 的 `prepack` 执行完整验证；本地发布 Pi 前另执行 `npm run verify`。两个包均含运行文件、许可证及 `release-source/`：解包后，可在 `release-source/dsh-plugin/` 或 `release-source/pi-plugin/` 执行 `npm ci && npm run build` 重建对应版本。生成的包、编译目录和随包源码由构建产生。

DSH 的版本和中文简介取自 `dsh-plugin/package.json`，构建同步 README 首段、中文元数据和锁文件版本。随包源码包含文档配图，本地执行 `npm run release` 会依次运行完整验证、真实 Desktop 冒烟和 `dist-pkg/` 组装。请使用安装了 DSH Desktop 的环境，清除指定其他安装包或单项场景的 `QASK_*` 测试变量。冒烟失败时不会重新组装，旧产物仍可能留在目录中。Linux 上的 `npm pack` 和 GitHub 发布工作流没有桌面环境，发布前需在相同源码版本上完成桌面验证。

在源码仓从 `dsh-plugin/` 执行 `npm run install:desktop` 可安装本地开发版。先启动一次 DSH Desktop 初始化 profile，再完全退出。安装器会确认 profile 及其本地模块都指向这次构建的快照。Windows 需先在 DSH Desktop 中安装终端命令，使随附的 `dsh.cmd` 能通过 PATH 找到。

## 维护者发布流程

1. 在目标插件目录更新包版本和锁文件，将修改合入 `main`，等待插件 CI 通过。两个包使用各自的版本号。
2. 打开 [npm 发布工作流](https://github.com/CYK16688/qask-plugins/actions/workflows/publish-npm.yml)，选 `main`，将 `package` 设为 `dsh-qask` 或 `pi-qask`，在 `version` 填该包清单中的版本。保留所有复选框的默认值即可运行验证，从本次运行的 Artifacts 下载并解压得到 tarball。单独勾选 `check_trust` 可在不发布新版本的情况下验证目标包的 npm OIDC 授权。
3. 需要长期公开的下载地址时，勾选 `github_release`。工作流将本轮验证的 tarball 和 SHA-256 上传至 [GitHub Releases](https://github.com/CYK16688/qask-plugins/releases)，标签为 `包名-v版本号`。两个插件分别打标签。已有版本发布后若代码变化，应先升版。
4. 要发布到 npm，再运行同一工作流并勾选 `publish`。工作流发布本轮选择的包。`pi-qask` 首次公开发布后，Pi 用户也可用 `pi install npm:pi-qask` 安装。

npm 的可信发布授权按包配置。为目标包绑定 GitHub 所有者 `CYK16688`、仓库 `qask-plugins`、工作流 `publish-npm.yml`，并允许直接发布。Pi 首次上架时，如果包名尚未归属维护者，可由有权限的 npm 账号首次发布已验证 tarball，随后在该包设置中绑定可信发布。DSH 的授权只适用于 DSH 包。[npm 可信发布说明](https://docs.npmjs.com/trusted-publishers/)

## 验证范围

安装到自定义 profile 前，请检查合成配置中已启用 `dsh-storage`、`dsh-storage-domain`，以及为 `qask_workbench` 提供持久化的后端。可用 `dsh --profile <name> --dump-config` 核对自定义 profile。默认桌面 profile 的基础组合提供这些服务。每个 `DSH_HOME` 同一时间只运行一个 Qask 实例。用不同数据目录启动第二个实例可以隔离两个工作台存储。

插件 0.2.7 的清单声明 `>=0.4.0-rc.1 <0.5.0-0`，使用 `dsh.manifestVersion: 1`。新版依赖 DSH 的会话正文、模型菜单、输入锁和状态服务。发布前按[装载验证](https://github.com/CYK16688/qask-plugins/blob/main/dsh-plugin/docs/mount-verification.md)核对版本、原生对话和工作区成员。单元测试中的路径、进程和能力模拟仅覆盖接口行为，桌面交互需要在每个目标系统上运行 DSH。

DSH 宿主升级时，在隔离 Desktop profile 安装待发布的 tarball，复核以下宿主内部接口。版本范围只约束插件准入，接口行为以目标宿主验证为准。

- **采纳后继续**。先使用宿主 Session 模块导出的记录接口，必要时只读查询 Loader 已链接的模块，校验记录接口与当前 Session 实例匹配。验证采纳上下文持久化并能在重启后读回。
- **各窗独立选模型**。模型目录适配需要会话作用域内可替换的 `store` 和 `sessions` 字段。验证布局窗和任务窗分别保存所选模型，缺少预期字段时提示用户，关窗后原生选择器恢复。
- **永久删除**。已加载的空闲会话通过 Cordis Fiber 中匹配归属的原生生命周期效果释放。宿主提供会话投影缓存时，冷会话清理通过 `sessionProjectionCache.table` 按会话 ID 删除并复核。验证缓存契约变化时保留日志，以及日志已删除但缓存清理失败时，重启可继续执行原确认任务。
- **工作树操作**。宿主发送消息的准入和文件候选查询通过包装已有原生方法接入。验证宿主方法无法安全包装时，原生发送仍可使用，依赖实时占用证据的工作树回收停止。
