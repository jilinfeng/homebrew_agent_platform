# Agent工作台

Agent工作台是一个可以自托管的个人 AI 助手，面向家庭和个人的日常任务。你可以在浏览器里整理一份购物清单、规划周末、起草消息，或回到之前的会话继续讨论。

项目想解决两个问题。第一，让日常对话和历史记录集中在一个可以随时回来的地方。第二，复用 Pi 的模型、会话和工具调用能力，把常用任务逐步变成可重复执行的流程。当前版本已提供本机单用户 Web 预览，使用本地 Qwen 对话。定时简报、知识资料和可复用技能按后续阶段接入。 [项目执行计划](plan/Agent工作台执行计划.md)

## 当前已实现

### P1 · Web 工作台预览

| 功能 | 当前体验 |
| --- | --- |
| 新建任务与快捷草稿 | 可直接输入新任务，也可从购物清单、周末安排或消息起草开始。快捷入口填写可编辑的草稿。 |
| 本地 Qwen 对话 | 文本边生成边显示，支持手动停止。回复可以显示 Markdown 列表、表格、代码和链接。 |
| 最近会话与搜索 | 最近会话按更新时间显示，可按标题或消息内容查找。刷新浏览器后可恢复并继续原会话。 |
| 中英文切换 | 导航、快捷任务、状态和错误提示随语言切换。浏览器记住语言偏好，后续回复默认采用所选语言，已有消息保留原文。 |
| 响应式界面 | 桌面显示侧栏，窄屏使用抽屉导航。 |

浏览器保存用于显示和搜索的消息，服务端使用 Pi 的 JSONL 会话记录维持上下文。当前预览默认监听本机回环地址，历史可在同一浏览器中恢复。 [P1 预览与启动说明](working/p1-workbench.md)

### P0 · Agent 内核与工具验证

- **Pi SDK。** 以 npm 依赖嵌入 Node.js Worker，提供模型会话、流式工具调用、自动压缩和 JSONL 会话重开能力。
- **模型冒烟入口。** 提供 Qwen、DeepSeek Flash 和 GLM-5.3-Flash 命令，验证工具调用、工具结果回传、压缩和重开后的继续执行。真实 Qwen 已在本机和容器中验证，DeepSeek、GLM 已通过本地模拟测试，真实云端验收待完成。
- **DeepSeek 联网冒烟。** Worker 通过 `pi-web-access` 分别调用 Search 和 Fetch，验证来源链接与 Markdown 正文。联网能力当前通过冒烟命令验证，Web 预览只连接 Qwen 对话。
- **Compose 和 CI。** Web 预览、一次性 Pi Worker 和 PostgreSQL 17.12 已纳入 Docker Compose。CI 检查自动化测试、Web 生产构建和 Worker 镜像构建。当前 Web 会话使用浏览器存储与 JSONL。

[P0 冒烟命令与配置](working/p0-worker.md)

## 待上线

- **P1 后续** · 登录、跨设备会话、Web 模型切换、联网工具和授权工作区文件。
- **P2** · 单次与周期任务、后台执行、运行历史和定时简报。
- **P3** · 专家与技能、MCP、资料库与长期记忆、登记脚本和沙箱执行。
- **P4–P5** · 个人版部署发布与恢复演练、多租户隔离。

定时任务、专家与技能、资料库在当前界面中显示「待上线」。 [分阶段执行清单](plan/分阶段执行清单.md)

## 快速开始

准备 Node.js `22.22.0` 和一个可用的 OpenAI 兼容 Qwen 推理服务。在仓库根目录安装依赖并启动 Web 预览。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run dev:web
```

打开 [本机工作台](http://127.0.0.1:3000/)。默认 Qwen 端点为 `http://127.0.0.1:8000/v1`。可用 `QWEN_BASE_URL` 和 `QWEN_MODEL` 分别覆盖默认端点与模型 ID。推理服务需要鉴权时设置 `QWEN_API_KEY`。 [本机配置](working/p1-workbench.md)

### 使用 Docker Compose

把 `.env.example` 复制为 `.env`，填写 Compose 所需的 `POSTGRES_PASSWORD`。如有需要，在同一文件配置 Qwen 端点和模型。Docker Desktop 默认通过 `host.docker.internal` 访问宿主机上的 Qwen。

```sh
docker compose --profile web up --build web
```

Web 端口默认仅监听宿主机的 `127.0.0.1:3000`，可用 `WEB_PORT` 修改。密钥通过服务端环境变量注入，`.env` 和 `keys/` 已排除出 Git。 [Compose 配置](../compose.yaml)

## 开发与文档

- `npm test` 运行模型与联网工具的本地模拟测试，`npm run build:web` 检查 Web 生产构建。
- [执行计划](plan/Agent工作台执行计划.md) 和 [分阶段执行清单](plan/分阶段执行清单.md) 记录技术方案、阶段目标及验收条件。
- [开发和验收手册](working/) 记录 P0 冒烟、P1 预览和 [Gitflow 发布流程](working/gitflow-and-deploy.md)。日常开发通过功能分支与 PR 合入 `develop`，正式版本从 `main` 打标签。
- [归档](archive/) 保存已完成或被替代的文档。
