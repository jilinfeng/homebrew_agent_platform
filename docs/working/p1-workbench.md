# P1 Agent工作台

Agent工作台支持中英文切换、最近会话、按标题和消息内容搜索、模型切换及工作区文件。会话保存在服务端，可以在不同设备登录同一个账号后继续。界面语言保存在当前浏览器，新的回复默认使用所选语言。登录后可以切换获授权的工作区。 [后台任务使用方式](p2-automation.md) · [工作区技能、记忆及连接器](p3-capabilities.md)

## Compose 启动

复制 `.env.example` 为 `.env`，分别设置 `POSTGRES_PASSWORD`、`WORKBENCH_WEB_DB_PASSWORD` 和 `WORKBENCH_WORKER_DB_PASSWORD`，以及 `BETTER_AUTH_SECRET` 和浏览器实际访问的 `BETTER_AUTH_URL`。三项数据库密码各自独立。用 `openssl rand -hex 32` 生成独立的登录密钥。Compose 默认只监听宿主机回环地址。跨设备访问时由 HTTPS 入口转发到 Web 容器，并将 `BETTER_AUTH_URL` 设置为浏览器所用的 HTTPS 地址。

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

| 模型或能力 | 工作区配置 |
| --- | --- |
| DeepSeek | 导入 `deepseek` 模型凭据。 |
| GLM 中国区 Coding Plan | 导入 `glm` 模型凭据。默认端点为 `https://open.bigmodel.cn/api/coding/paas/v4`。 |
| Qwen | 使用 `QWEN_BASE_URL` 和 `QWEN_MODEL` 设置推理端点。如果端点需要密钥，导入 `qwen` 模型凭据。 |
| Search 与 Fetch | 使用当前工作区的 DeepSeek 凭据，可由已配置的聊天模型调用。 |

首次登录生成工作区后，由部署账号按工作区导入授权的模型凭据。Web、Worker 和迁移服务使用同一个至少 32 字符的 `P3_CREDENTIAL_SECRET` 保护凭据。使用发布 Compose 时，给以下命令附上该实例的 Compose 配置和环境文件。

```sh
read 'workspace_id?工作区 ID：'
read -rs 'model_key?模型密钥：'
printf '%s\n' "$model_key" | docker compose --profile web run --rm --no-deps -T \
  migrate import-model-credential "$workspace_id" deepseek
unset workspace_id model_key
```

聊天输入框的模型旁可以选思考强度。DeepSeek 提供关闭、低、高、最高，GLM 提供低、高、最高。Qwen 提供开关，需要端点支持 `chat_template_kwargs.enable_thinking`。模型回传的思考内容会在回复上方实时展开，答案开始输出时自动收起，之后可以点开回看。

每轮回复下方显示供应商回传的 token 用量和本轮耗时。输入包含缓存命中及缓存写入的 token，缓存命中率按本轮所有模型调用的缓存命中 token 除以总输入 token 计算。供应商缺少缓存数据时会显示「缓存命中率未回传」。

右上角文件入口支持上传和下载 TXT、Markdown、CSV、JSON，单文件上限 64 KB，文件名不支持目录。聊天可导入获授权的工作区文件。用户在聊天中明确要求保存到工作区时，Agent 会发起确认，获批后写入文件。项目会话使用所属项目的工作目录，文件和命令工具在宿主监督程序提供的沙箱内执行。下载会再次核对调用者在工作区的成员权限。 [聊天沙箱宿主配置](gitflow-and-deploy.md#聊天沙箱宿主配置)

在普通对话里要求生成静态 HTML、CSV、Markdown、TXT 或 JSON 时，可以在回复下方预览、下载和复制文件链接。每轮最多交付八个文件，每个文件最大 256 KiB。HTML 预览在工作台的隔离框架内打开。下载提供原文件，复制的链接需登录所属工作区。

使用 Nginx 传输下载文件时，启动时使用产物配置。应用鉴权后交给 Nginx 内部路径发送文件。

```sh
docker compose -f compose.yaml -f compose.artifacts.yaml --profile web up --build -d
```

在同一浏览器、同一地址升级旧预览时，登录后可选择「导入本机预览会话」。旧浏览器记录会保留，重复导入复用已导入的会话。导入的正文可以搜索，也可以作为后续对话上下文。

## 会话与恢复

PostgreSQL 保存租户、工作区、会话索引、运行及按运行 ID 和序号保存的事件。一次运行完成后，Worker 将 Pi JSONL 更新为该会话的恢复点。同一个会话同一时刻只允许一个排队或运行中的写入者。浏览器刷新、断线或关闭时，Worker 继续运行，重新打开会话可从服务端快照及 SSE 序号接续。如果 Worker 在生成中重启，该次运行标记为中断，原会话仍可从上一个完成的恢复点继续。结果已准备好并进入发布后，重启会继续交付同一份产物。

`postgres-data` 保存数据库，`workspace-data` 保存 Pi JSONL 和工作区文件，`artifact-data` 保存聊天和自动化交付的文件。升级与重启时保留这些卷。P0 一次性冒烟仍通过 `smoke` profile 执行。 [P0 Worker 冒烟验证](p0-worker.md)

## 聊天中的人工确认

Agent 发起 Bash、编辑或覆盖项目文件、保存工作区文件时，会话显示工具确认卡。卡片提供命令或目标文件、已有内容和拟写入内容。发起人可在工作台批准一次，或拒绝并结束本轮。确认有效期为一小时。等待期间可关页，也可用同一账号从另一设备打开会话处理。

Worker 在等待期间归还沙箱名额，保留本轮工作文件与已暂存产物。恢复时重新校验租户权限、工具参数和目标文件。文件有变化时，会话显示新的确认请求。如果 Worker 在工具执行期间中断且结果待核对，先检查目标，再决定是否另行提交。任务取消、成员撤权或请求过期时，本轮结束。

人工确认随聊天 Worker、Web、数据库迁移、沙箱镜像及宿主监督程序一并更新。用 `bash scripts/verify-p5-upgrade.sh v0.1.1` 验证审批和恢复链路，用真实 x86 沙箱模式复验 Bash、项目目录及暂存文件。 [发布手册](gitflow-and-deploy.md)
