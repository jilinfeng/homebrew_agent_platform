# P1 Agent工作台

Agent工作台支持中英文切换、最近会话、按标题和消息内容搜索、模型切换及工作区文件。会话保存在服务端，可以在不同设备登录同一个账号后继续。界面语言保存在当前浏览器，新的回复默认使用所选语言。定时任务在 P2 接入，专家与技能、资料库入口显示「待上线」。 [P2 任务使用方式](p2-automation.md)

## Compose 启动

复制 `.env.example` 为 `.env`，设置 PostgreSQL 密码、`BETTER_AUTH_SECRET` 和浏览器实际访问的 `BETTER_AUTH_URL`。用 `openssl rand -hex 32` 生成独立的登录密钥。Compose 默认只监听宿主机回环地址。跨设备访问时由 HTTPS 入口转发到 Web 容器，并将 `BETTER_AUTH_URL` 设置为浏览器所用的 HTTPS 地址。

```sh
docker compose --profile web up --build -d
```

Compose 启动 PostgreSQL，由 `migrate` 应用 Better Auth 与业务迁移，然后启动 Next.js 和常驻 Pi Worker。用下列命令创建个人账号，密码从标准输入传递，至少 12 个字符。

```sh
read -rs 'account_password?账号密码：'
printf '%s\n' "$account_password" | docker compose --profile web run --rm --no-deps -T \
  migrate create-account owner@example.test
unset account_password
```

上面的密码读取命令使用 zsh。登录后服务端为该账号建立独立租户和工作区。公开注册关闭。

## 模型和文件

| 模型或能力 | Worker 配置 |
| --- | --- |
| DeepSeek | `DEEPSEEK_API_KEY` |
| GLM 中国区 Coding Plan | `ZAI_CODING_CN_API_KEY`，默认端点为 `https://open.bigmodel.cn/api/coding/paas/v4` |
| Qwen | `QWEN_BASE_URL`、`QWEN_MODEL` 和可选的 `QWEN_API_KEY`。Docker Desktop 默认通过 `host.docker.internal:8000` 访问本机 Qwen。 |
| Search 与 Fetch | 使用 Worker 的 DeepSeek 凭据，可由已配置的聊天模型调用。 |

聊天输入框的模型旁可以选思考强度。DeepSeek 提供关闭、低、高、最高，GLM 提供低、高、最高。Qwen 提供开关，需要端点支持 `chat_template_kwargs.enable_thinking`。模型回传的思考内容会在回复上方实时展开，答案开始输出时自动收起，之后可以点开回看。

每轮回复下方显示供应商回传的 token 用量和本轮耗时。输入包含缓存命中及缓存写入的 token，缓存命中率按本轮所有模型调用的缓存命中 token 除以总输入 token 计算。供应商缺少缓存数据时会显示「缓存命中率未回传」。

模型凭据通过 Worker 服务环境注入。项目的 `keys/` 目录排除在 Git 和 Docker 构建上下文之外。工作区工具只能访问当前已授权工作区的文件目录。右上角文件入口支持上传和下载 TXT、Markdown、CSV、JSON，单文件上限 64 KB。聊天可以列出、读取和写入这些工作区文件。文件名不支持目录。工作台校验文件名、实际目录、符号链接和硬链接，下载再次核对调用者在工作区的成员权限。

在普通对话里要求生成静态 HTML、CSV、Markdown、TXT 或 JSON 时，可以在回复下方预览、下载和复制文件链接。每轮最多交付八个文件，每个文件最大 256 KiB。HTML 预览在工作台的隔离框架内打开。下载提供原文件，复制的链接需登录所属工作区。

使用 Nginx 传输下载文件时，启动时使用产物配置。应用鉴权后交给 Nginx 内部路径发送文件。

```sh
docker compose -f compose.yaml -f compose.artifacts.yaml --profile web up --build -d
```

在同一浏览器、同一地址升级旧预览时，登录后可选择「导入本机预览会话」。旧浏览器记录会保留，重复导入复用已导入的会话。导入的正文可以搜索，也可以作为后续对话上下文。

## 会话与恢复

PostgreSQL 保存租户、工作区、会话索引、运行及按运行 ID 和序号保存的事件。一次运行完成后，Worker 将 Pi JSONL 更新为该会话的恢复点。同一个会话同一时刻只允许一个排队或运行中的写入者。浏览器刷新、断线或关闭时，Worker 继续运行，重新打开会话可从服务端快照及 SSE 序号接续。如果 Worker 在生成中重启，该次运行标记为中断，原会话仍可从上一个完成的恢复点继续。结果已准备好并进入发布后，重启会继续交付同一份产物。

`postgres-data` 保存数据库，`workspace-data` 保存 Pi JSONL 和工作区文件，`artifact-data` 保存聊天和自动化交付的文件。升级与重启时保留这些卷。P0 一次性冒烟仍通过 `smoke` profile 执行。 [P0 Worker 冒烟验证](p0-worker.md)
