# P1 Agent工作台

Agent工作台支持中英文切换、最近会话、按标题和消息内容搜索、模型切换及工作区文件。会话保存在服务端，可以在不同设备登录同一个账号后继续。界面语言保存在当前浏览器，新的回复默认使用所选语言。每个账号使用独立的个人工作区，账号之间的项目、会话、文件和模型凭据相互隔离。 [后台任务使用方式](p2-automation.md) · [工作区技能、记忆及连接器](p3-capabilities.md)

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

上面的密码读取命令使用 zsh。首次登录后，服务端自动创建该账号唯一的个人工作区。公开注册关闭。

## 模型和文件

| 模型或能力 | 工作区配置 |
| --- | --- |
| DeepSeek | 导入 `deepseek` 模型凭据。 |
| GLM 中国区 Coding Plan | 导入 `glm` 模型凭据。默认端点为 `https://open.bigmodel.cn/api/coding/paas/v4`。 |
| Qwen | 使用 `QWEN_BASE_URL` 和 `QWEN_MODEL` 设置推理端点。为工作区绑定端点密钥，或为允许无鉴权访问的端点绑定 `local`。 |
| Search 与 Fetch | 使用当前工作区的 DeepSeek 凭据，可由已配置的聊天模型调用。 |

首次登录生成工作区后，管理员可通过「工作区诊断 → 工作区配置」绑定凭据。也可从该账号的 `GET /api/workspace` 响应取得工作区 ID，由部署账号通过命令导入初始模型凭据。Web、Worker 和迁移服务使用同一个至少 32 字符的 `P3_CREDENTIAL_SECRET` 保护凭据。使用发布 Compose 时，给以下命令附上该实例的 Compose 配置和环境文件。 [管理端配置步骤](gitflow-and-deploy.md#发布-a2-模型与能力配置)

```sh
read 'workspace_id?工作区 ID：'
read -rs 'model_key?模型密钥：'
printf '%s\n' "$model_key" | docker compose --profile web run --rm --no-deps -T \
  migrate import-model-credential "$workspace_id" deepseek
unset workspace_id model_key
```

聊天输入框的模型旁可以选思考强度。DeepSeek 提供关闭、低、高、最高，GLM 提供低、高、最高。Qwen 提供开关，需要端点支持 `chat_template_kwargs.enable_thinking`。模型回传的思考内容会在回复上方实时展开，答案开始输出时自动收起，之后可以点开回看。

每轮回复下方显示供应商回传的 token 用量和本轮耗时。输入包含缓存命中及缓存写入的 token，缓存命中率按本轮所有模型调用的缓存命中 token 除以总输入 token 计算。供应商缺少缓存数据时会显示「缓存命中率未回传」。

右上角文件入口支持上传和下载 TXT、Markdown、CSV、JSON，单文件上限 64 KB，文件名不支持目录。聊天可导入获授权的工作区文件。用户在聊天中明确要求保存到工作区时，Agent 会发起确认，获批后写入文件。项目会话使用所属项目的工作目录，文件和命令工具在宿主监督程序提供的沙箱内执行。下载仅对该工作区所属账号开放。 [聊天沙箱宿主配置](gitflow-and-deploy.md#聊天沙箱宿主配置)

在普通对话里要求生成静态 HTML、CSV、Markdown、TXT 或 JSON 时，可以在回复下方预览、下载和复制文件链接。每轮最多交付八个文件，每个文件最大 256 KiB。HTML 预览在工作台的隔离框架内打开。下载提供原文件，打开下载链接需登录产物所属的账号。

## 项目工作目录与产物版本

首条消息发送前选择项目。发送区的「工作目录」允许在每轮选择项目内的已有目录，沙箱将该目录挂载为 `/work`。普通项目使用共享文件，Git 项目按会话使用独立工作副本。未选择项目时使用本轮临时目录。

聊天顶栏的「文件与产物」打开右侧边栏。文件页签按需展开目录，可预览 Markdown、CSV、静态 HTML、JSON 及文本源码。Git 会话可切换到共享版本，也可以从侧栏的「审阅变更」进入当前工作副本。运行持有文件锁时，侧栏保留最近一次读取的内容，运行结束后自动刷新。

点击回复下方的产物卡打开对应版本。产物页签可浏览会话或项目历史，每份产物显示发布时间、来源和 SHA-256。选择「用作输入」或在发送区选版本后，Worker 会按 ID 导入固定版本的副本。同名文件重新发布后，之前保存的输入引用仍指向原版本。

使用 Nginx 传输下载文件时，启动时使用产物配置。应用鉴权后交给 Nginx 内部路径发送文件。

```sh
docker compose -f compose.yaml -f compose.artifacts.yaml --profile web up --build -d
```

## 会话与恢复

PostgreSQL 保存账号、工作区、会话索引、运行及按运行 ID 和序号保存的事件。一次运行完成后，Worker 将 Pi JSONL 更新为该会话的恢复点。同一个会话同一时刻只允许一个排队或运行中的写入者。浏览器刷新、断线或关闭时，Worker 继续运行，重新打开会话可从服务端快照及 SSE 序号接续。如果 Worker 在生成中重启，该次运行标记为中断，原会话仍可从上一个完成的恢复点继续。结果已准备好并进入发布后，重启会继续交付同一份产物。

`postgres-data` 保存数据库，`workspace-data` 保存 Pi JSONL 和工作区文件，`artifact-data` 保存聊天和自动化交付的文件。同一数据格式下的升级和重启沿用这些卷。由旧版成员模型切换到个人工作区时，使用新数据库和空数据卷。P0 一次性冒烟仍通过 `smoke` profile 执行。 [P0 Worker 冒烟验证](p0-worker.md)

## 聊天中的人工确认

新会话默认使用「请求批准」。发送前可以在输入框切换为「帮我批准」，让 Agent 自动批准当前会话的常规受控操作。模式随每轮消息提交，重新打开会话时沿用最近一轮的设置。管理员设为「每次人工确认」的工具仍会发出审批请求。

每轮回答正文上方的「审批记录」按状态汇总已处理的操作，默认收起。展开后可按时间顺序查看每项操作的工具、命令或目标文件和处理结果。等待人工确认的请求始终单独显示。

操作需要人工确认时，会话显示工具确认卡。卡片提供命令或目标文件、已有内容和拟写入内容。发起人可在工作台批准一次，或拒绝并结束本轮。确认有效期为一小时。等待期间可关页，也可用同一账号从另一设备打开会话处理。

Worker 在等待期间归还沙箱名额，保留本轮工作文件与已暂存产物。恢复时重新校验工具参数和目标文件。文件有变化时，会话显示新的确认请求。如果 Worker 在工具执行期间中断且结果待核对，先检查目标，再决定是否另行提交。任务取消或请求过期时，本轮结束。

管理员可以在管理后台对工作区停用受控工具。停用会使尚未执行的待确认请求失效，重新启用工具后需要发起新的操作。工作区策略沿用平台工具配置和变更审计。

人工确认随聊天 Worker、Web、数据库迁移、沙箱镜像及宿主监督程序一并更新。用 `bash scripts/verify-workbench.sh` 验证审批和恢复链路，用真实 x86 沙箱模式复验 Bash、项目目录及暂存文件。 [发布手册](gitflow-and-deploy.md)

## 飞书通知

管理员在工作区配置中绑定飞书群机器人的 Webhook，可填签名密钥并发送连接测试。工作台「通知」页可以调整订阅和查看投递记录。已连接的工作区默认订阅待审批和失败，完成通知按需开启。聊天和定时任务使用相同设置。

群消息显示运行状态和工作台链接。手机打开后，使用运行所属账号登录，可定位到对应审批或运行产物。部署时将 `BETTER_AUTH_URL` 配为飞书用户手机能访问的地址。

运行状态和通知入队一起提交。限流等可确认未发送的情况最多尝试四次；超时、响应丢失或发送中 Worker 中断时，记录为「结果待核对」。关闭订阅、更换目标或审批已处理时，尚未发送的通知记为「已跳过」。管理员可在运行详情核对事件 ID、尝试次数、结果和目标凭据版本。

`bash scripts/verify-workbench.sh` 在一次性数据库中使用本地飞书替身验证投递。将 `P5_TEST_CHROME` 指向本机 Chrome 可执行文件，可以同时验证手机视口下登录、切换账号和回到指定运行。真实沙箱联验沿用 `P5_TEST_REAL_SANDBOX=1` 和本地构建的 `P3_RUNNER_IMAGE`。
