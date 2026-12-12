# P3 工作区能力

Agent工作台在「能力中心」中提供技能、连接器和记忆三个入口。聊天可选择技能版本，定时任务可固定一个版本。用户仍使用现有账号访问自己的工作区。

## 使用方式

- **技能。** 导入带有 `name` 和 `description` 的 Agent Skills `SKILL.md`，填写版本标识和可选的自动匹配词。重名同版本的再次导入返回冲突，新版本使用独立标识。自动模式先查询已启用技能的最新版本元数据，按技能名或匹配词选中后才读取该版本的正文与附件目录。聊天默认自动匹配。在「＋ → 指定技能」可手选版本，移除输入框中的技能标签即可恢复自动匹配。简报任务也可手选旧版本。设置 `disable-model-invocation: true` 的技能仅参与手选。停用后，自动匹配跳过全部版本，已固定该技能的新运行会显示不可用。
- **附件。** 版本可附带 `references/`、`assets/` 和 `scripts/` 下的受限路径文件。每个版本最多 16 个附件，总计最多 256,000 字节，单文件最多 64,000 字节。页面以下载方式交付给所属工作区。Agent 通过 `read_skill_attachment` 读当前技能版本的 UTF-8 参考资料和资产，导入的脚本附件只供下载。Worker 将选中的技能交给 Pi `DefaultResourceLoader`，附件读取仍通过工作区授权。 [Agent Skills 规范](https://agentskills.io/specification) · [Pi Skill](https://docs.pi.dev/latest/skills)
- **连接器。** 管理员在管理端启用 Context7 并给工作区绑定 API Key。在「能力中心 → 连接器」打开详情可查看权限、技术信息及示例。启用后可手动测试连接，点击示例会将提问追加到对话草稿。已登录管理端的用户可跳转到当前工作区的连接器配置。启用后，聊天和简报可通过「查 Next.js 官方文档」或「用 Context7 查询」触发。工作台通过官方 Streamable HTTP 端点连接，仅将 `resolve-library-id` 和 `query-docs` 注册为 `deferred`，由 Agent 使用 `tool_search` 加载。凭据用 Web 和 Worker 共用的 `P3_CREDENTIAL_SECRET` 加密并绑定到工作区。每次调用前复核能力和当前凭据版本。 [配置步骤](gitflow-and-deploy.md#发布-a2-模型与能力配置) · [Context7 MCP](https://github.com/upstash/context7/blob/master/docs/resources/all-clients.mdx)
- **记忆。** 可按个人和项目管理 Markdown 记忆。在记忆页授权模型后，聊天与模型定时任务可按范围召回最多 6 条。临时会话不使用记忆，Agent 修改记忆须经人工审批。详见 [W6 使用和升级说明](w6-memory.md)。
- **脚本。** Linux 沙箱就绪后，定时任务可选择「文本统计脚本」和工作区文本文件。手动、一次性和 Cron 调度共用 P2 队列和运行历史。脚本出具行数、字符数和字节数的 Markdown 结果。运行历史展示退出码，并提供可预览、下载和复制链接的产物卡片。只登记了随项目构建的 `text-summary`。

## Compose 与脚本环境

下列配置用于已登记的脚本。启用 P5 聊天文件与命令工具时，按发布手册补充宿主暂存和工作卷配置。 [聊天沙箱宿主配置](gitflow-and-deploy.md#聊天沙箱宿主配置)

常规 Web、Worker 和 PostgreSQL 使用原有 Compose 配置，启动时执行 P3 迁移。脚本模式需要额外的 x86_64 Linux 主机环境，包含 UID 1000 的 Docker 操作账号、systemd 用户管理器、cgroup v2 和开机已加载的 `bwrap` AppArmor 配置。Bubblewrap 固定为 Debian `0.8.0-2+deb12u1`，脚本镜像使用 Node.js `22.22.0`。在该账号下从项目目录启动。

```bash
docker build -t agent-workbench-sandbox:p3 sandbox
python3 sandbox/supervisor.py --verify

export P3_SANDBOX_HOST_SPOOL="$HOME/.local/state/agent-workbench/sandbox"
install -d -m 700 "$P3_SANDBOX_HOST_SPOOL"
systemd-run --user --unit=agent-workbench-sandbox --collect \
  /usr/bin/python3 "$PWD/sandbox/supervisor.py" --serve "$P3_SANDBOX_HOST_SPOOL"

docker compose -f compose.yaml -f compose.sandbox.yaml --profile web up --build -d
```

宿主监督程序先固定已构建镜像的 ID，通过隔离和超时预检后才发布心跳。心跳有效期为 10 秒。Web 对运行目录使用只读挂载，队列 Worker 只读取所属工作区的文件并提交脱离工作区路径的文本副本。监督程序为每次执行创建独立 Compose 容器和 systemd 单元。容器以非 root 身份运行，通过 seccomp、AppArmor、只读根文件系统、断网和 cgroup 限制执行。Bubblewrap 只挂载本次输入和镜像内登记的脚本，登记脚本在每次运行的临时目录写结果，通过沙箱内的本地 stdio MCP 提交内容。监督程序通过 stdout 接收本次运行的产物，由 Worker 校验并发布。每次最长 12 秒，单元退出时由宿主清理容器。Web 和 Worker 只挂载运行目录，Docker 与 systemd 的操作权限在宿主监督程序中。

升级脚本产物协议时需重建沙箱镜像并重启宿主监督程序，再打开脚本入口。

## 验收记录

在当前 Mac 的临时 PostgreSQL 和 x86 主机上的隔离 Compose 项目完成验收。

- Qwen 实际运行验证了自动匹配、手选旧版本和读取授权参考文件。两个账号对技能附件、记忆、自动化任务和结果的越权操作均被拒绝。
- 官方 Context7 端点通过匿名握手，GLM 调用了文档工具并收到响应。带测试凭据的受控测试覆盖了数据库密文、请求头、响应脱敏、额外工具拒绝以及禁用后拦截后续调用。
- GLM 新对话和后台简报均读取了中文偏好。删除后，两种入口的新运行均停止召回。后台任务继续使用固定的旧版本，停用该技能后运行显示技能不可用。
- x86 隔离预检验证只读输入、工作目录外的文件及链接不可访问、容器断网、临时目录输出以及超时后清理父子进程和 cgroup。真实自动化入口验证了手动和一次性运行、退出码、Markdown 产物，以及关闭浏览器后任务仍完成。跨工作区取文件失败，停止监督程序后脚本入口关闭，API 拒绝创建脚本任务。
- 用两个独立账号验证技能、记忆和连接器配置只能在各自的工作区中读取。
- Chrome 完成了导入带附件的技能、保存记忆、中英文切换和测试连接。iPhone 13 配置的 WebKit 打开了 P3 导航并查看已保存记忆。

在同一 x86 主机，用相同镜像、systemd 单元和文本输入交替运行两个模式各 50 次。测量包含容器创建、脚本运行和容器清理。

| 模式 | P50 | P95 | 失败 |
| --- | ---: | ---: | ---: |
| Docker + Bubblewrap | 423 ms | 480 ms | 0 / 50 |
| Docker | 433 ms | 490 ms | 0 / 50 |

使用 `python3 sandbox/supervisor.py --benchmark 50` 可复跑。生产发布使用 [Gitflow 与 Compose 发布](gitflow-and-deploy.md)，进入 P4 后再按发布环境验收。
