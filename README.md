# 请外援 · Qask Workbench

**一个任务，多个 AI 一起做。** 在 DeepSeek Harness Desktop 或 Pi 里，让不同模型各做一版，选中一版继续。也可以把项目拆开并行开发，最后合入各自的成果。

## 多模型对比

在当前对话里点 **请外援**，多个模型就能基于同一段对话各自出方案，不用重新交代背景。并排看回答，用 **综合分析** 对照分歧、代码改动和测试结果，再把选中的方案带回原对话。

![两个模型分别给出本地索引和服务端检索方案](dsh-plugin/media/hero.png)

## 多模型并行开发

让一个模型写搜索功能，另一个同时补测试。各自在独立的 Git 工作树里改代码，即使改到同一个文件，也不会互相覆盖。还可以让多个模型交叉评审，预览冲突后再选择要合入的改动。

![左窗实现笔记标题搜索，右窗补充三个边界测试](docs/images/parallel.png)

## AI 网页多开

同屏使用 ChatGPT、Gemini、Claude 等网站。勾选想问的网站，输入一次就能同时提问，省去切换标签页和逐个粘贴。看到值得深挖的回答，还能在对应网页单独追问。

![ChatGPT 和 Gemini 并排打开，共用底部广播栏](docs/images/web.png)

## 安装或更新到最新版

支持 **DSH Desktop 0.4 系列**（从 0.4.0-rc.1 起）。先打开一次 DSH，再完全退出。在已安装 npm 的终端里，使用 Desktop 自带的 `dsh` 执行以下命令。

```sh
dsh plugin --profile desktop add "dsh-qask@$(npm view dsh-qask@latest version)"
```

重新打开 DSH，点击侧栏的 **请外援**。[安装帮助](dsh-plugin/README.md#安装和升级) · [使用指南](dsh-plugin/docs/user-guide.md) · [npm](https://www.npmjs.com/package/dsh-qask)

**Pi** 用户请按 [Pi 安装指南](pi-plugin/README.md#安装) 安装扩展，在终端输入 `/qask` 即可打开。

---

截图来自 DSH Desktop 0.4.0-rc.1，前两张使用本地模拟模型演示。

[版本下载](https://github.com/CYK16688/qask-plugins/releases) · [构建与发布](dsh-plugin/docs/release.md) · [工作台架构](docs/workbench-architecture.md) · [AGPL-3.0-or-later](LICENSE) · [商业授权](COMMERCIAL-LICENSE.md)
