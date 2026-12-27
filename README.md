# 请外援 · Qask Workbench

在 DeepSeek Harness Desktop 或 Pi 里，让多个 AI 一起回答问题、分工写代码。

## 多模型对比

给笔记应用加搜索，该用本地索引还是服务端检索？把问题同时发给多个模型，并排看回答，再用 **综合分析** 比较方案优劣。

![两个模型分别给出本地索引和服务端检索方案](dsh-plugin/media/hero.png)

## 多模型并行开发

让一个模型实现搜索，另一个同时写测试。各自独立开发，完成后交叉评审，再按需合入代码。

![左窗实现笔记标题搜索，右窗补充三个边界测试](docs/images/parallel.png)

## AI 网页多开

同屏打开 ChatGPT、Gemini、Claude 等 AI 网站。勾选要提问的网站，在底部输入一次，就能对照各家的回答。

![ChatGPT 和 Gemini 并排打开，共用底部广播栏](docs/images/web.png)

## 安装

插件支持 **DSH Desktop 0.4 系列**（从 0.4.0-rc.1 起）。先打开一次 DSH，再完全退出，用 Desktop 自带的命令安装。

```sh
dsh plugin --profile desktop add dsh-qask@0.2.7
```

重新打开 DSH，点击侧栏的 **请外援**。[安装帮助](dsh-plugin/README.md#安装和升级) · [使用指南](dsh-plugin/docs/user-guide.md) · [npm](https://www.npmjs.com/package/dsh-qask)

**Pi** 用户请按 [Pi 安装指南](pi-plugin/README.md#安装) 安装扩展，在终端输入 `/qask` 即可打开。

---

截图来自 DSH Desktop 0.4.0-rc.1，前两张使用本地模拟模型演示。

[版本下载](https://github.com/CYK16688/qask-plugins/releases) · [构建与发布](dsh-plugin/docs/release.md) · [工作台架构](docs/workbench-architecture.md) · [AGPL-3.0-or-later](LICENSE) · [商业授权](COMMERCIAL-LICENSE.md)
