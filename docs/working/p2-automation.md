# P2 后台任务与每日简报

在 Agent工作台登录后，打开「定时任务」。内置每日简报技能由常驻 Pi Worker 执行，先搜索公开网页，再读取其中的可核查来源，最后生成中文 Markdown。模型选中的网页读取失败时，Worker 会尝试补读本次搜索的来源。也可以在聊天输入框写下主题、选择模型后点击「生成简报」，运行记录会关联当前会话。

## 使用方式

| 操作 | 行为 |
| --- | --- |
| 一次性 | 使用当前设备显示的时区输入执行时间。保存后，服务端按同一个绝对时间触发。 |
| 周期运行 | 使用五段 Cron 和 IANA 时区。每天上海时间 09:00 使用 `0 9 * * *` 和 `Asia/Shanghai`。 |
| 立即运行 | 在任务旁点击「立即运行」。手动任务可重复启动，暂停只停止自动触发。 |
| 暂停与恢复 | Cron 恢复后从下一个有效时间开始。已过期的一次性任务会记录为跳过。 |
| 取消运行 | 可取消排队中和生成中的任务。产物进入发布后继续完成落盘。 |
| 运行历史 | 可查看排队、运行、发布、完成、失败、取消和跳过状态。完成后可查看来源和下载 Markdown。 |

服务端默认跳过离线时错过的 Cron 周期。一次性任务在执行时点后有 90 秒的队列调度容差，超过后标为跳过。关闭网页后，任务由 Worker 继续执行。 [pg-boss 调度](https://pgboss.io/api/scheduling)

## Compose 启动

沿用 P1 的 PostgreSQL 密码、登录密钥和 Compose 持久卷。每日简报还需要为 Worker 配置 `DEEPSEEK_API_KEY`，选择 GLM 时另需对应 Coding Plan 凭据。首次升级由 `migrate` 初始化 P2 和 `pgboss` 数据库表，再启动 Worker。 [P1 启动手册](p1-workbench.md)

```sh
docker compose --profile web up --build -d
npm test
```

任务配置和运行历史在 PostgreSQL 中保存。简报正文在发布前保存为该运行的固定版本，每次重投递复用同一个运行 ID 和校验值。Markdown 位于对应工作区的 `reports/<运行 ID>.md`，通过运行历史下载。生产升级时保留 `postgres-data` 和 `workspace-data` 卷。
