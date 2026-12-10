# Agent工作台执行计划

采用 `@earendil-works/pi-coding-agent` 作为 Agent 运行内核。任务由提示词和标准 `SKILL.md` 驱动。工作台负责模型配置、用户和工作区、运行记录、后台调度及文件权限。首版在指定部署机上运行，支持电脑和手机访问，数据结构从第一天保留租户归属。

# 项目背景与需求

建设一个可在指定机器上自托管的通用 Agent 工作台，通过同一套响应式 Web 界面支持电脑和手机。首版覆盖个人使用，并为后续多租户保留身份、工作区和运行权限边界。优先在成熟开源内核上二次开发，复用 Pi 原生能力和适合服务端运行的扩展。

## 功能需求

- **指定模型。** 主模型可选择 DeepSeek V4.1 Flash（官方模型 ID `deepseek-flash`）或 GLM-5.3-Flash（`glm-5.3-flash`）。聊天和定时任务均可使用指定模型。

- **联网与文件。** Agent 可以搜索公开网页、读取网页正文，并读写授权工作区内的本地文件。搜索结果保留可打开的来源链接。

- **会话记忆。** 保存对话和工具结果，支持恢复原会话及按需查询旧会话，在长会话中自动压缩上下文并继续执行。

- **跨会话长期记忆。** 用户偏好、项目约定和已确认的决策可以保存、检索、修改或删除。新会话和后台任务都能读取其权限范围内的长期记忆。

- **可扩展能力。** 支持加载 Agent Skills 标准的 `SKILL.md` 及其参考资料、脚本和资产，并可配置 MCP 服务。技能和 MCP 按工作区授权。

- **后台运行和自动化。** 支持单次运行、定时或周期性运行、立即运行、暂停与取消。任务既可向 Agent 提交提示词，也可直接执行已登记的脚本。关闭浏览器后由 Worker 继续执行，用户可在电脑或手机上查看状态、历史和产物。

- **多租户演进。** 首版按用户和工作区记录归属。开放给多个租户时隔离会话、长期记忆、工作区文件、自动化任务、执行环境和模型及 MCP 凭据。

## 已确定的技术与部署约束

- **Agent 内核。** 使用 Pi Agent SDK。业务步骤由系统提示词、用户任务描述和标准 Skill 驱动，Agent 通过工具调用循环执行，业务编排限定在提示词和 Skill 这两种形式。

- **搜索接入。** 复用已有的 DeepSeek 官方搜索，通过 `pi-web-access` 接入 Pi Worker。`web_search` 走 Search API，`fetch_content` 走 Fetch API。聊天和定时任务共用搜索配置，凭据由 Worker 在服务端读取。

- **轻量脚本沙箱。** 使用 Bubblewrap + systemd/cgroup v2，限制输入和输出目录，默认断网，超时后清理整个任务进程组。在 x86 部署机上与已启动守护进程、已预拉镜像的 Docker 做启动耗时对比，并验证目录隔离、默认断网和超时清理。

- **最终部署。** 部署在环境配置指定的 x86 Linux 主机。在该机完成模型、联网工具、脚本沙箱和自动化的验收。

# 组件选型

| 能力 | 首版方案 | 适用边界 |
| --- | --- | --- |
| Agent、模型与会话 | 固定 Pi SDK `1.9.0` 作为验证基线，使用 `createAgentSession`、`ModelRuntime`、`SessionManager` 和自动压缩。 | Pi JSONL 保存完整会话和工具消息。工作台数据库保存归属、索引及运行信息。 [Pi SDK](https://docs.pi.dev/latest/sdk) · [压缩](https://docs.pi.dev/latest/compaction) |
| 标准 Skill | 用 `ResourceLoader` 读取工作台登记的标准技能目录。交互支持自动匹配和手动指定，自动化可固定所选技能的版本。 | `SKILL.md` 需要 `name`、`description`，可随包保留 `references/`、`scripts/`、`assets/`。脚本通过受控工具运行。 [Pi Skill](https://docs.pi.dev/latest/skills) · [Agent Skills 标准](https://agentskills.io/specification) |
| MCP | SDK 显式挂载 Pi 官方 `createMcpExtension()`，调用 `session.bindExtensions()`。先用固定的公开文档类服务验证，再支持管理员配置。 | 支持 stdio 和 Streamable HTTP。工作台按工作区分配服务、工具权限和凭据。stdio 服务器使用预登记命令和受限执行环境。 [Pi MCP](https://docs.pi.dev/latest/mcp) |
| 联网搜索与网页读取 | Pi Worker 显式加载 `pi-web-access@0.48.0`。`web_search` 调用 DeepSeek 官方 Search API，`fetch_content` 调用 DeepSeek 官方 Fetch API。 | 聊天和定时任务使用同一个 Worker 的扩展加载、配置和凭据。`DEEPSEEK_API_KEY` 由服务端注入。 [插件发布版文档](https://github.com/nicobailon/pi-web-access/blob/v0.48.0/README.md) · [DeepSeek Search & Fetch](https://api-docs.deepseek.com/guides/search/) |
| 跨会话长期记忆 | 用 PostgreSQL 存用户偏好和项目事实，支持查看、编辑、删除和按范围检索。记录来源、更新时间与可见范围。 | `pi-memory` `0.4.2` 加 qmd 可用于可信单用户的 Markdown 记忆试验。工作台的记忆采用请求级隔离，先用数据库范围过滤和关键词检索，验收中文偏好召回后再评估语义检索。 [pi-memory](https://github.com/jayzeng/pi-memory) · [qmd](https://github.com/tobi/qmd) |
| 自动化与持久队列 | 用同一个 PostgreSQL 和 `pg-boss` 支持一次性、Cron、立即执行、暂停、运行记录和受控重试。 | `agents-cron` `0.18.2` 适合个人实例，它以系统 Cron、文件登记和独立 headless 会话工作。工作台使用数据库管理任务及运行状态。 [pg-boss 调度](https://pgboss.io/api/scheduling) · [agents-cron](https://github.com/fookhsu/agents-cron) |
| 本地文件与脚本沙箱 | 脚本使用 Bubblewrap（`bwrap`）+ systemd/cgroup v2。Pi Worker 为每次执行启动独立的受限进程，并通过 systemd 单元限制 CPU、内存、进程数和运行时长。 | 沙箱仅挂载只读运行依赖、任务输入和可写输出，默认断网。模型调用和 DeepSeek 搜索由 Pi Worker 发起。本地文件工具继续限制在授权工作区。 [Bubblewrap](https://github.com/containers/bubblewrap) · [systemd 资源控制](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html) |
| 响应式 Web、登录和运行流 | Next.js、AI SDK UI、Better Auth，同源 API 和 SSE。电脑和手机共用界面，浏览器重连后可按运行 ID 恢复展示。 | Pi 官方仓库的 P2 明确是将被替换的原型。社区 PI WEB 可作交互参考。工作台保有自己的会话、审批和自动化接口。 [AI SDK 流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) · [Better Auth](https://www.better-auth.com/docs/integrations/next) · [P2](https://github.com/earendil-works/pi/blob/main/apps/p2/README.md) · [PI WEB](https://pi-web.dev/) |

# 运行与数据设计

所有需要二次开发的程序集中在当前 `local_ai_agent` 仓库。Next.js 提供产品页面和 API，Node.js Pi Worker 调用同一个 Pi SDK 来处理聊天和自动化，并通过同一套 Worker 配置加载搜索扩展。最终部署机地址由各环境的本地配置提供。Web、Pi Worker 和 PostgreSQL 等运行依赖统一由 Docker Compose 启动，数据库和工作区使用持久卷。Mac 和现有 Qwen 推理端点用于开发验证。部署机停机期间的漏跑策略由任务定义。

项目使用 GitHub 和 Gitflow。当前 `origin` 指向公开的 `jilinfeng/homebrew_agent_platform`。首次推送前确认仓库可见性，并根据可见性检查待推送分支及历史中的部署地址和环境配置。日常开发从 `develop` 拉出 `feature/*` 并通过 PR 合回，发布从 `develop` 拉出 `release/*`，验收后合入 `main` 并打版本标签，再同步回 `develop`。线上修复从 `main` 拉出 `hotfix/*`，修复后合回两个长期分支。GitHub Actions 验证 PR、构建镜像并从生产版本标签发布镜像。部署机由 Compose 按版本拉取和更新。 [Gitflow 与发布流程](../working/gitflow-and-deploy.md)

交互请求先创建运行 ID，再由 Worker 获取会话执行权。每个 Pi 会话同一时刻只有一个写入者。Worker 将文本增量、工具状态、审批和完成信号转换为应用事件，按序号存储或回放。Pi 的 `agent_settled` 表示自动处理已结束，再结合最终响应和错误状态确定成功、失败或取消。断开网页连接可以继续运行，重连时从最后的事件序号补齐。 [Pi 事件](https://docs.pi.dev/latest/extensions) · [AI SDK 流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)

数据最小集合包括租户成员、工作区、会话索引、记忆、自动化定义、运行、运行事件和审批记录。Pi JSONL 按工作区保存在服务端目录，通过会话 ID 间接定位。数据库同时保存 `tenant_id` 和 `workspace_id`，由登录身份和服务端成员关系确定实际范围。数据库和 JSONL 随同工作区一起备份，验收时做一次恢复演练。

自动化保存时间与时区、目标工作区、模型、提示词、可选的 Skill 版本、运行模式和漏跑策略。Agent 模式默认每次创建独立会话，可读取所属范围内的长期记忆。脚本模式通过 Bubblewrap 运行事先登记的入口。每次执行使用独立的 systemd 单元和 cgroup v2，超时终止整组进程，记录超时、退出码和产物。队列重投递沿用同一个运行 ID，重复请求复用相同的幂等键。自动重试限于可安全重放的任务。对于已执行写操作但状态不明的任务，保留日志并进入人工核对。首版漏跑默认跳过，用户可从记录立即运行。 Worker 根据任务策略限制运行时长、模型轮次和工具输出大小，并记录模型、耗时和用量。 [pg-boss 任务和重试](https://pgboss.io/api/jobs) · [漏跑策略](https://pgboss.io/api/scheduling)

文件工具只接收相对工作区路径或服务端登记的文件引用，校验实际路径和符号链接。上传和输出按工作区可见，覆盖、删除、外部写入及可执行扩展安装按工具策略授权。Skill 导入校验结构、包大小、来源和版本。模型与搜索密钥只在服务端解析，日志记录运行和工具元数据。浏览器远程访问启用 HTTPS 和登录，所有文件访问、运行和事件订阅都在服务端校验权限。 [Pi 项目信任与进程权限](https://docs.pi.dev/latest/security)

# 分期执行与验收

从 [分阶段执行清单](分阶段执行清单.md) 开始。当前处于 P0，最小 Worker 和本地冒烟已通过，两个云模型与部署机验收待完成。先用每日简报打通聊天和后台运行，再扩充能力和发布。

| 阶段 | 交付物 | 验收门槛 |
| --- | --- | --- |
| P0 验证 Worker 与部署条件 | 两个模型的冒烟入口、联网适配、x86 Compose 验证记录。 | 两个云模型的真实工具调用、压缩和恢复通过，Search 与 Fetch 独立通过。记录脚本沙箱可用性，该结果决定是否开放脚本模式。 |
| P1 聊天、会话与工作区 | 登录、中英文响应式聊天、模型切换、会话历史、事件回放、受控文件和联网工具。 | 电脑与手机可登录、聊天和重连，界面语言可切换并保留偏好，服务器重启后可打开原会话，工作区外的访问被拦截。 |
| P2 后台运行与每日简报 | PostgreSQL 持久队列、单次与周期调度、暂停与取消、运行历史和产物。 | 关闭浏览器后能够按上海时间调度，在手机查看带来源的简报，Worker 重启和重复投递时同一次运行只发布一份产物。 |
| P3 Skill、MCP、长期记忆与登记脚本 | Skill 管理、只读 MCP、跨会话记忆和通过沙箱验证的脚本模式。 | 可按工作区授权或撤出扩展和记忆。脚本模式开放前通过目录隔离、默认断网和超时清理验收，并记录启动耗时对比。 |
| P4 个人版发布 | 版本化 Compose、迁移、HTTPS、运维与回滚手册。 | 从部署机完成首次安装、升级与备份恢复演练，两个指定模型均可完成每日简报场景。 |
| P5 多租户开放 | 成员与角色、执行环境和凭据隔离、RLS、配额与审计。 | 两个测试租户的会话、事件、记忆、文件、任务、产物和密钥互不可读。 |

## P0 最小 Worker 验收

固定 Node.js `22.22.0`、`@earendil-works/pi-coding-agent@1.9.0` 和 `pi-web-access@0.48.0`。用同一个 Worker 测试入口分别运行 DeepSeek `deepseek-flash` 和智谱 `glm-5.3-flash`。智谱先核对凭据类型，Coding Plan 使用对应专用端点，普通 API Key 使用对应平台的普通 API 端点。保留 Pi 模型目录中的工具和思考兼容配置。

1. **模型与工具。** 通过工具白名单加载只读测试工具。工具每次返回一个随机标记，确认观察到流式工具调用、工具实际执行、模型在后续回复中使用该标记。DeepSeek 启用思考模式，检查后续带工具的请求确实回传 `reasoning_content`。验收日志记录字段存在性，请求成功与否及模型端点。
2. **压缩与恢复。** 使用测试专用的上下文窗口和阈值触发 Pi 自动压缩，确认 JSONL 已保存压缩条目。销毁会话并从同一 JSONL 重开，再完成一次工具调用。Mac 上可使用现有 Qwen 端点回归，两个云模型在部署机用实际服务账号复验。
3. **主机条件。** 用部署机上的 Worker 容器独立验证下节的 Search 和 Fetch。脚本执行组件也须由 Compose 部署，宿主机的 systemd、cgroup v2 和命名空间作为操作系统前提。用实际部署身份验证目录隔离、默认断网和超时清理。若 Compose 部署形态无法满足隔离要求，先交付 Agent 提示词自动化，脚本模式在执行环境通过验收后开放。Docker 启动耗时对比放到 P3。

## 部署机联网工具验收

验收在最终 x86 部署机上的 Pi Worker 执行。把 `DEEPSEEK_API_KEY` 注入 Worker 的服务环境，在该 Worker 的 `web-search.json` 中设置 `provider: "deepseek"`、`webSearch.allowedProviders: ["deepseek"]`、`fetchRouting.providers: ["deepseek"]` 和 `fetchRouting.allowRemoteHostedProviders: true`。P0 通过最小 Worker 执行第 1、2 项，P1 从工作台聊天复验，P2 验证第 3 项。 [插件配置](https://github.com/nicobailon/pi-web-access/blob/v0.48.0/README.md)

1. **搜索。** 提交“用 `web_search` 查找 DeepSeek Search & Fetch 官方文档，返回标题和来源链接”。检查 Worker 的工具记录显示 `deepseek` 供应商，本次调用成功，结果中有可打开的来源 URL。

2. **网页读取。** 在同一会话用 `fetch_content` 读取一条公开来源 URL。确认 Worker 发起了独立的 DeepSeek Fetch 请求，并返回非空 Markdown 正文。从正文核对一条搜索摘要里未出现的信息。

3. **定时复用。** 将同一测试提示词建为一次性定时任务，关闭浏览器等待触发。查看该次运行记录，确认后台调用同一套 Worker 搜索与读取工具，保存来源和正文摘录。验收记录保留运行 ID、工具名、供应商和结果，不记录 API Key。

## x86 部署机脚本沙箱验收

在最终 x86 部署机使用 Pi Worker 的实际服务账号执行。先确认主机为 x86_64 Linux、systemd 可为任务分配 cgroup v2，以及 Bubblewrap 能创建用户、挂载和网络命名空间。记录系统、内核和运行时版本。P0 验证第 2–4 项，P3 跑第 1 项并从自动化入口复验第 2–4 项。 [Bubblewrap](https://github.com/containers/bubblewrap) · [systemd-run](https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html)

1. **启动耗时。** 用相同的短脚本、依赖版本、输入和输出挂载、网络及资源限制，对 Bubblewrap 和 Docker 各跑 50 次。Docker 守护进程预先启动、镜像预先拉取，每次创建新容器。以执行器接到请求到脚本输出首个标记为启动耗时，另记到进程退出的总耗时。分别记录 P50、P95 和失败次数。

2. **目录隔离。** 脚本能读取授权输入并在本次输出目录写入文件。尝试覆写只读输入，以及读取和写入工作区外的无敏感测试文件，并确认操作被拒绝。用指向该测试文件的符号链接复测。

3. **默认断网。** 用宿主机确认测试内网和公网端点均可达。将相同探测交给默认配置的脚本沙箱，验证 DNS 查询和到测试端点 IP 的直连均被阻断。另从聊天调用 DeepSeek 搜索，确认 Pi Worker 自己的联网路径正常。

4. **超时清理。** 运行会派生后台子进程的测试脚本，使其超过任务时限。验证工作台将运行记录为超时，systemd 清理任务 cgroup 中的父进程和所有后代进程，临时执行目录按策略回收，运行记录与预期产物可查询。

# 首版端到端场景

创建 `daily-briefing/SKILL.md`，写明找可信来源、用中文整理带链接的简报并写入 `reports/`。先从聊天运行，再从自动化页面登记为每天上海时间 9 点运行。关掉网页后确认 Worker 产出文件并保存状态，随后在手机上打开运行历史，核对来源、文件、耗时和失败记录。用同一个场景切换两个指定模型复测。

已用 Pi SDK 1.9.0 和当前 Mac 的本地 Qwen OpenAI 兼容端点验证标准 Skill 发现、真实读取工具调用、工具结果回传，以及 Pi JSONL 重开。冒烟测试已分别在 Node.js 22.22.0 和 26.13.1 上通过，首版使用现有的 22.22.0。DeepSeek 与智谱的工具回传、压缩以及手机链路列入验收。 [DeepSeek 思考接口](https://api-docs.deepseek.com/guides/thinking_mode/) · [GLM-5.3-Flash](https://docs.z.ai/guides/vlm/glm-5.3-flash) · [Pi 模型配置](https://docs.pi.dev/latest/models-configuration)
