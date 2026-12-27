<div align="center">

# Apsis · 星回

**基于开源 DeepSeek Harness (DSH) 构建的本地优先 AI 桌面空间——集成纯文本长期记忆、多伙伴客厅与 3D 星图。**

[English](./README.md) | 简体中文 · [官网](https://apsis.dangolab.com) · [中文文档](https://apsis.dangolab.com/docs/) · [下载安装包](https://apsis.dangolab.com/#download) · [llms.txt](https://apsis.dangolab.com/llms.txt)

[![Release](https://img.shields.io/github/v/release/Timetraveler0624/apsis?style=flat&color=d8be92)](https://github.com/Timetraveler0624/apsis/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Timetraveler0624/apsis/ci.yml?branch=main&style=flat&label=CI)](https://github.com/Timetraveler0624/apsis/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-9ccce0?style=flat)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-55697e?style=flat)](https://apsis.dangolab.com/#download)

</div>

![Apsis 任务模式与右侧实时 HTML 产物画布预览](./site/public/showcase/workspace-task.webp)

*任务模式下编辑本地互动明信片，右侧在产物画布中实时预览效果。截图中的对话由隔离本地剧本回放生成，不代表特定模型推理速度或性能基准。*

## 为什么做 Apsis（以及它的边界）

Apsis 在开源 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 与 Cordis 微内核之上以轻量插件形式构建，不硬分叉上游骨架。每项能力均为松耦合插件包（`@apsis-ai/*`），自定义雨夜桌面外壳也可以随时一键无损切回原版 DSH 界面。

- **你真正掌控的纯文本记忆**：长期记忆与叙事日记以纯 Markdown 文件存放在本地数据目录（正式版为 `~/.apsis/memory/`），可直接用 Git 或网盘同步；SQLite FTS5 与本地 ONNX 向量索引分离在 `cache/`，删掉也能随时重建。
- **不绑定单一模型厂商**：支持 DeepSeek（账号一键登录 / API Key / 中转）、OpenAI、Anthropic、Gemini、OpenRouter、自定义兼容端点以及本地 Ollama；密钥全部保存在本机独立凭据文件中，默认关闭全部遥测上报。
- **坦诚说明边界**：
  - Apsis 是本地桌面应用，并非云端托管 SaaS 服务。
  - 目录隔离（`prod` / `dev` / `clean` / `custom`）仅隔离 Apsis 自身的数据、记忆与配置，**不是**操作系统级文件系统沙箱。`apsis-task` 与 `apsis-creator`（含任务工具与插件定制能力）默认采用「完全放行」（`sandboxMode: "danger-full-access"`、`approvalPolicy: "never"`），以避免静默改写 Windows 目录 ACL；需要限制写入时可随时在输入框旁将权限盾牌切换为「只读检查」或更严格策略。
  - 当前为早期公开版本（`0.x`），Windows 与 macOS 安装包暂未购买商业代码签名，首次打开如遇系统拦截请参考 [下载与安装指南](https://apsis.dangolab.com/docs/getting-started/install/)。

## 快速开始

### 下载桌面安装包（推荐，免环境依赖）

正式桌面端内置了 Electron 自带 Node.js 运行时与私有 `pnpm`，普通用户**无需预装 Node.js、`pnpm` 或 `tsx`**，下载即可直接启动与安装工坊插件。

可直接前往 [官网下载区](https://apsis.dangolab.com/#download)（内置国内 Cloudflare R2 高速镜像）或 [GitHub Releases](https://github.com/Timetraveler0624/apsis/releases/latest) 获取对应安装包：

| 系统平台 | 安装包文件 | 自动更新方式 |
| :--- | :--- | :--- |
| Windows x64 | `apsis-<ver>-win-x64.exe` | 后台差分增量更新（`.blockmap`） |
| macOS Apple Silicon / Intel | `apsis-<ver>-mac-arm64.dmg` / `apsis-<ver>-mac-x64.dmg` | 自动检查更新 + 可信 HTTPS 下载入口（未签名） |
| Linux x64 | `apsis-<ver>-linux-x86_64.AppImage` | AppImage 自动更新源 |

正式版内置 GitHub Releases 与国内镜像（`https://dl.dangolab.com/apsis/`）双可信源，默认按系统语言择优并在失败或超时时自动互备，可在 **设置 → 系统** 随时切换。

### 从源码运行（开发者）

需预先安装 **Node.js `^24.22.3 || >=26.13.1`** 与 **`pnpm@11.28.5`**。开发模式默认隔离在 `~/.apsis-dev`，不会触碰原版 `~/.dsh` 或正式版 `~/.apsis`。

```bash
pnpm install
pnpm build
pnpm dev          # 浏览器模式：启动隔离开发宿主（~/.apsis-dev，端口 3180）
pnpm dev:desktop  # 桌面模式：直接启动带受管开发宿主的 Electron 桌面壳
pnpm test         # 运行全套单元测试与回归测试
```

无痕空沙盒（`pnpm dev:clean`）、三平台打包（`package:win` / `package:mac` / `package:linux`）与离线冒烟测试说明见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [数据目录参考手册](https://apsis.dangolab.com/docs/reference/data-and-storage/)。

## 核心能力

### 纯文本长期记忆与叙事日记

记忆按可见范围拆分为伙伴私密记忆、跨伙伴公共记忆与按天沉淀的叙事日记（默认凌晨 04:00 换日）。该伙伴的对话空闲 30 分钟后后台防抖整理（Dreaming），前台发消息立即礼让暂停。召回结合本地多语言 ONNX 向量（内置 `huggingface.co` 与 `hf-mirror.com` 免代理自动互备）与毫秒级 SQLite FTS5 关键词降级；每条召回结果均在聊天流内透明可见，支持二步一键遗忘并写入防复生记录。

### 独立伙伴与多伙伴客厅

为不同场景创建多位独立 AI 伙伴，绑定不可变 `agentId`、支持 20 份历史回滚的托管 `SOUL.md` 或外链本地 Markdown 人设文件，并可单独指定偏好模型。打开**客厅**可邀请多位伙伴同台讨论，支持「情境发言 / 指定发言 / 全员回复」三种路由、严格单轮控制、你发消息即刻打断接力；每位伙伴只看到属于自己的记忆视角，私密记忆互不串流。

![多伙伴客厅中林间与潮生围绕雨夜明信片依次接力回复](./site/public/showcase/lounge.webp)

*多伙伴客厅：每位发言伙伴只能看到自己的私密记忆投影，群聊内容绝不反向写入个人长期记忆。*

### 3D 星图与多浮窗工作画布

切入**星图**即可按伙伴或工作区视角总览全部会话。支持同时展开多颗行星会话浮窗对照阅读、拖拽合并或拆出标签、按 `Alt+T` 一键平铺并还原布局；将旧会话拖入归档黑洞外环可随时无损复原，拖入中心奇点仅清理 Apsis 内部记录与独占记忆，绝不删除本地硬盘上的文件夹与源码。

![3D 星图中的日常对话星系与环绕轨道会话](./site/public/showcase/star-atlas.webp)

*3D 星图支持伙伴与工作区双视角切换、多标签浮窗并排对照以及可逆黑洞归档。*

### 分模式工作台与可扩展生态

- **开窗定模式，守住前缀缓存**：首句发出前自由选择 **对话**（保留记忆与联网等轻量能力，避开本地文件与终端等工程工具干扰）、**任务**（本地文件、终端、差异审阅与工具链）或 **创造**（具备任务工具，并开放插件市场与自定义预设），发出首句后锁定；闲聊转工程随时 `/mode task` 一键交接。
- **清爽的长对话工作流**：`/btw` 旁路追问不破缓存且可一键转正；修改提问时，仅在末尾空闲且未调用写文件或命令等副作用工具的轮次原地重发，修改更早历史轮次或已触发外部操作的末轮则自动安全分叉；支持历史版本切换、9 种常见音视频格式（单文件最高 100 MiB）聊天气泡内流式播放，以及默认脱敏的内置 `/feedback` 反馈。
- **开箱可用的工程与自动化套件**：图形化 **MCP 服务器** 与隔离 `${credential:REF}` 凭据库、自动探测系统 PATH 启用的 **Auto LSP**、**Agent Team** 与预置 **ACP** 外部子代理底座、首次调用懒启动且支持手动接管的本地 **CDP 浏览器**、后台**自动化触发器**，以及内置 `apsis-doc` 自文档——直接用自然语言就能让伙伴帮你配置 Apsis。

## 架构与隔离边界

仓库采用轻量单仓多包结构（`apps/host`、`apps/desktop` 与 11 个 `@apsis-ai/*` 标准 DSH 插件包），基于 **DSH `0.3.0-rc.5`**（`Cordis 4.2.1`、`React 19.3.1`、`Electron 44.11.5`）。

```text
+-------------------------------------------------------------------+
|  apps/desktop（Electron 桌面壳、托盘、全局热键、双源差分更新）      |
+-------------------------------------------------------------------+
|  apps/host（DSH_HOME 四模式隔离：prod / dev / clean / custom）     |
|    |-- 预设装配：bundle-app                                        |
|    |-- 核心底座：core-infra, llm-pi, memory, agent-profile         |
|    |-- 协作扩展：group-chat, btw, triggers, web-providers, browser |
|    +-- 呈现外壳：ui-shell（根插槽 UI 接管，可随时无损退回原生）     |
+-------------------------------------------------------------------+
|  本机磁盘：~/.apsis/memory/（纯文本真源） | cache/（可重建索引）    |
+-------------------------------------------------------------------+
```

- **严格目录分离**：`prod` 使用 `~/.apsis`（端口 `3181`，热键 `Alt+Shift+S`）、`dev` 使用 `~/.apsis-dev`（端口 `3180`，热键 `Alt+Shift+D`）、`clean` 使用临时空目录；任何模式或符号链接指向 `~/.dsh` 都会在启动时被硬拦截。
- **界面完全可逆**：在 **设置 → 系统**（或 `/ui-mode`）停用 `@apsis-ai/ui-shell` 即可一键切回原版 DSH 界面，零状态残留。

## 文档与社区

| 入口 | 链接 |
| :--- | :--- |
| 官网与国内镜像下载 | [apsis.dangolab.com](https://apsis.dangolab.com) |
| 官方文档（简体中文 / English） | [中文文档](https://apsis.dangolab.com/docs/) · [English Docs](https://apsis.dangolab.com/en/docs/) |
| 常用指南 | [接入第一个模型](https://apsis.dangolab.com/docs/getting-started/first-model/) · [长期记忆与日记](https://apsis.dangolab.com/docs/guides/memory-and-journal/) · [客厅与 3D 星图](https://apsis.dangolab.com/docs/guides/lounge-and-atlas/) · [隐私与安全模型](https://apsis.dangolab.com/docs/reference/privacy-and-security/) |
| AI 机器可读索引 | [llms.txt](https://apsis.dangolab.com/llms.txt) · [llms-full.txt](https://apsis.dangolab.com/llms-full.txt) |
| 参与与治理 | [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [CHANGELOG.md](./CHANGELOG.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) |

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源；第三方开源组件署名详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
