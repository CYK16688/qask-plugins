# 请外援 · Qask Workbench

「请外援」让你在 DeepSeek Harness Desktop 或 Pi 里并排使用多个模型。拿不准方案时，把同一个问题广播给多个窗口，对照各自的回答，发现单个模型可能忽略的问题。方向定了，就让不同窗口同时开发功能、编写测试，再把选中的提交合回目标分支，减少逐项等待的时间。

## 并行分工

把一个项目拆成多个任务，交给不同模型同时完成。比如一个窗口实现搜索，另一个窗口编写测试。各自在独立的 Git 工作树里开发，互不覆盖。完成后可以交叉评审，选择要合入的改动。

![左窗实现笔记标题搜索，右窗补充三个边界测试](docs/images/parallel.png)

## 同题对比

把同一个问题交给多个模型，让它们基于相同的背景独立作答。并排看回答，用 **综合分析** 找出共识和分歧。若从已有对话发起，还能把选中的方案带回原对话继续。

![两个模型分别给出本地索引和服务端检索方案](dsh-plugin/media/hero.png)

## AI 网页多开

同屏使用 ChatGPT、Gemini、Claude 等网站。勾选想问的网站，输入一次就能同时提问，省去切换标签页和逐个粘贴。看到值得深挖的回答，还能在对应网页单独追问。

![ChatGPT 和 Gemini 并排打开，共用底部广播栏](docs/images/web.png)

## 安装或更新到最新版

支持 **DSH Desktop 0.4 系列**（从 0.4.0-rc.1 起）。

**首次安装**　打开 **插件 → 添加插件**，选择 **npm 官方源**，输入 `dsh-qask`。安装后核对版本，点 **立即启用**，再从侧栏打开 **请外援**。

**更新插件**　如果已安装 DSHMarket，在 **已安装** 中找到 **请外援**，有新版时点 **更新**。

**确保安装最新版**　只填包名或 `@latest` 有时会选到旧版。如果提示不兼容，或安装结果与 [npm 的 latest 版本](https://www.npmjs.com/package/dsh-qask) 不符，请先完全退出 DSH，再用 Desktop 随附的 `dsh` 和 npm 执行以下命令。

```sh
dsh plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

重新打开 DSH，点击侧栏的 **请外援**。[安装帮助](dsh-plugin/README.md#安装和升级) · [使用指南](dsh-plugin/docs/user-guide.md) · [npm](https://www.npmjs.com/package/dsh-qask)

**Pi** 用户请按 [Pi 安装指南](pi-plugin/README.md#安装) 安装扩展，在终端输入 `/qask` 即可打开。

---

截图来自 DSH Desktop 0.4.0-rc.1，前两张使用本地模拟模型演示。

[版本下载](https://github.com/CYK16688/qask-plugins/releases) · [构建与发布](dsh-plugin/docs/release.md) · [工作台架构](docs/workbench-architecture.md) · [AGPL-3.0-or-later](LICENSE) · [商业授权](COMMERCIAL-LICENSE.md)
