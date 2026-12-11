# Agent工作台

Agent工作台是一个可以自托管的个人 AI 助手，面向家庭和个人的日常任务。你可以在浏览器里整理购物清单、规划周末、起草消息，也可以换一台设备继续之前的会话，或设定定时任务生成每日简报。

工作台复用 Pi 的模型、会话和工具调用能力，通过 PostgreSQL 和常驻 Worker 保存执行状态，让聊天和后台任务在关闭网页后继续运行。 [早期执行计划](archive/Agent工作台执行计划.md)

## 当前已实现

### P5 · 多租户与聊天沙箱

2026 年 12 月 11 日发布 `v0.3.0` 并完成生产验收。工作区按租户隔离成员权限、会话、文件、任务和凭据。聊天的文件工具与 Bash 在断网沙箱中执行，并按租户执行默认配额。普通项目共享文件，Git 项目按会话保留工作副本并经审阅合入。已发布的产物可按版本下载，Worker 重启后可以恢复暂存交付。 [P5 验收与发布记录](archive/分阶段执行清单.md#p5--多租户开放) · [v0.3.0 发布](https://github.com/jilinfeng/homebrew_agent_workshop/releases/tag/v0.3.0)

### P4 · 个人版发布

个人版已于 2026 年 12 月 10 日发布 `v0.1.0`，已在部署机验证升级、备份恢复和移动端访问。 [P4 发布验收](working/gitflow-and-deploy.md#v010-发布验收)

### P3 · 工作区能力

- 支持导入、匹配和指定版本的工作区技能，按任务连接 Context7，并管理跨会话记忆。
- 聊天可发布文件供预览和下载，定时任务可在通过预检的 Linux 沙箱中执行已登记的脚本。

[P3 工作区能力使用手册](working/p3-capabilities.md)

### P2 · 后台任务与每日简报

- 支持一次性、按 Cron 周期和立即运行的任务。可暂停定时触发、取消排队或生成中的运行，并查看运行历史。
- 内置每日简报可以从聊天或定时任务触发。Worker 搜索并读取公开来源，生成附来源的中文 Markdown，完成后可在运行历史中查看和下载。

[P2 后台任务使用手册](working/p2-automation.md)

### P1 · Web 工作台

| 功能 | 当前体验 |
| --- | --- |
| 新建任务与快捷草稿 | 直接输入新任务，或从购物清单、周末安排、消息起草等可编辑草稿开始。 |
| 模型与工具 | 在已配置的 Qwen、DeepSeek 和 GLM 之间切换。回复可以流式显示 Markdown，支持手动停止。联网搜索和网页读取使用当前工作区的 DeepSeek 凭据。 |
| 登录与会话 | 登录同一账号即可跨设备查看会话，按标题和消息内容搜索。浏览器断线后可重新打开会话并接续生成。 |
| 工作区文件 | 上传和下载 TXT、Markdown、CSV、JSON 文件。聊天可以在当前账号的工作区列出、读取和写入这些文件。 |
| 中英文与移动端 | 界面和新回复跟随浏览器中选择的语言，历史消息保留原文。窄屏使用抽屉导航。 |

PostgreSQL 保存会话索引、运行和事件。Pi 的 JSONL 会话记录保存在工作区卷中，用于恢复对话上下文。 [P1 启动手册](working/p1-workbench.md)

### P0 · Agent 内核与工具验证

- Pi SDK 以 npm 依赖嵌入 Node.js Worker，提供模型会话、流式工具调用、自动压缩和 JSONL 会话重开。
- 独立冒烟入口验证 Qwen、DeepSeek 和 GLM 的工具调用、结果回传及会话恢复。联网冒烟通过 DeepSeek Search 和 Fetch 验证来源链接和网页正文。

[P0 冒烟命令与配置](working/p0-worker.md) · [P0 验收记录](archive/p0-validation.md)

## 快速开始

在仓库根目录将 `.env.example` 复制为 `.env`，为迁移、Web 和 Worker 配置各自的数据库密码，并设置 `BETTER_AUTH_SECRET` 和浏览器实际使用的 `BETTER_AUTH_URL`。云模型和每日简报使用所属工作区的凭据。启用聊天文件与命令工具时，按发布手册配置 Linux x86_64 宿主监督程序。 [模型与账号配置](working/p1-workbench.md) · [聊天沙箱宿主配置](working/gitflow-and-deploy.md#聊天沙箱宿主配置)

```sh
docker compose --profile web up --build -d
```

按 [P1 启动手册](working/p1-workbench.md) 创建账号后，打开 [本机工作台](http://127.0.0.1:3000/) 登录。Compose 会启动 PostgreSQL、数据库迁移、Next.js 和常驻 Pi Worker。Web 端口默认监听宿主机的 `127.0.0.1:3000`，可用 `WEB_PORT` 修改，并同步更新 `BETTER_AUTH_URL`。 [Compose 配置](../compose.yaml)

## 后续工作

- **管理后台** · 配额配置和用量查看、凭据发放和轮换、租户开通和停用，以及平台审计。

## 源码目录

| 目录 | 职责 |
| --- | --- |
| [`app/`](../app/) | Next.js 页面和 HTTP API 路由。 |
| [`src/workbench/`](../src/workbench/) | 登录和 HTTP 请求入口。聊天、产物和工作区分别放在 `chat/`、`artifacts/` 和 `workspaces/`。 |
| [`src/orchestrator/`](../src/orchestrator/) | 后台 Worker 入口，领取和执行聊天任务，启动自动化任务消费者。 |
| [`src/agent-runtime/`](../src/agent-runtime/) | Pi 会话、模型选项、用量统计和 `web/` 联网工具。 |
| [`src/automations/`](../src/automations/) | 定时任务、队列、后台简报和报告发布。 |
| [`src/capabilities/`](../src/capabilities/) | 工作区技能、记忆、MCP 连接器和脚本能力。 |
| [`src/database/`](../src/database/) | PostgreSQL 连接与事务、数据库初始化和 `migrations/` 下的 SQL。迁移编号独立于文件路径。 |
| [`scripts/`](../scripts/) | 开发冒烟和数据库升级验收入口。 |
| [`sandbox/`](../sandbox/) | Linux 脚本沙箱和宿主机运行器。 |

## 开发与文档

本地开发使用 Node.js `22.22.0` 和 npm `10.9.4`。在仓库根目录运行 `npm ci --ignore-scripts --no-audit --no-fund` 安装依赖。`npm test` 运行自动化测试，`npm run build:web` 检查 Web 生产构建。

- [分阶段执行清单](archive/分阶段执行清单.md) 保存 P0 至 P5 的执行与验收记录。[P5 第一阶段验收](archive/P5第一阶段实施与验收清单.md) 单独记录成员授权、迁移和 RLS。
- [开发和验收手册](working/) 收录启动说明、验收记录及 [Gitflow 发布流程](working/gitflow-and-deploy.md)。日常开发通过功能分支与 PR 合入 `develop`，正式版本从 `main` 打标签。
- [归档](archive/) 保存已完成或被替代的文档。
