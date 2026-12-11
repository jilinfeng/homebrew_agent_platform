# Gitflow 与 Compose 发布

| 分支 | 起点 | 合入目标 |
| --- | --- | --- |
| `feature/<名称>` | `develop` | `develop` |
| `release/<版本>` | `develop` | `main` 和 `develop` |
| `hotfix/<版本>` | `main` | `main` 和 `develop` |

`main` 保存发布提交，`develop` 保存当前集成状态。功能和发布均经 PR 验证合并。首个人版为 `v0.1.0`，包括聊天与文件交付、定时简报、Skill、Context7、记忆和经过沙箱预检的登记脚本。账户由管理员创建。

## 发布镜像与部署

1. 从 `develop` 建发布分支，在 x86 目标机用隔离 Compose 项目验收。经 PR 合入 `main` 后，在实际合并提交打 `vX.Y.Z` 标签，再将发布变更同步到 `develop`。
2. GitHub Actions 验证标签沿 `main` 可达，执行自动测试，构建 Web、常驻 Worker、冒烟 Worker 和 Bubblewrap 沙箱的 Linux amd64 镜像，并推送 GHCR。工作流同时保存镜像包、镜像 ID 和代码提交。部署机优先按发布记录中的 GHCR 摘要拉取四个版本镜像，也可使用有权访问仓库的客户端执行 `gh run download <RUN_ID> -n workbench-amd64-vX.Y.Z`，再传送镜像包到部署机。
3. 使用镜像包时，在镜像包目录运行 `sha256sum -c SHA256SUMS` 和 `docker load -i workbench-amd64.tar.gz`。将标签的源码检出到独立版本目录，确认 `revision.txt` 与该标签的提交一致，加载后的镜像与 `images.txt` 一致。
4. 镜像发布工作流可针对已存在的标签手动补跑，重新生成时使用该标签对应的提交。部署机使用独立的 `production.env`，文件权限设为 `0600`。配置 PostgreSQL 密码、登录密钥、模型凭据、`WORKBENCH_RELEASE_IMAGE` 和 `WORKBENCH_RELEASE_TAG`。局域网服务把 `WORKBENCH_BIND_HOST` 设为主机 LAN IP，`BETTER_AUTH_URL` 设为客户端使用的完整 HTTP 地址和端口。Nginx 是唯一绑定该地址的服务。需要同时从另一条私有网络访问时，增加 `-f compose.additional-interface.yaml`，并为该地址分别配置 `WORKBENCH_ADDITIONAL_BIND_HOST` 和 `WORKBENCH_ADDITIONAL_ORIGIN`。设置 `WORKBENCH_MODEL_IDS` 控制工作台显示的模型，首项用于新对话。
5. 在验证过的 x86 主机上，使用随标签发布的 `-sandbox` 镜像和 `sandbox/supervisor.py` 运行预检，然后启动宿主监督程序。用 `--setenv=P3_RUNNER_IMAGE=…` 给 systemd 单元传入版本化镜像名。启用脚本时增加 `-f compose.sandbox.yaml` 并设置 `P3_SANDBOX_HOST_SPOOL`。 [脚本环境与预检](p3-capabilities.md)

从版本目录执行以下命令。用该环境固定的项目名和环境文件路径替换示例值，升级前先完成下一节备份。

```sh
workbench() {
  docker compose --env-file ../../production.env -p homebrew-agent-workshop \
    -f compose.yaml -f compose.artifacts.yaml -f compose.release.yaml \
    --profile web "$@"
}

workbench up -d --wait postgres
workbench run --rm --no-deps migrate migrate
workbench up -d --no-build
```

环境文件需要设置不同于 `POSTGRES_PASSWORD` 且彼此独立的 `WORKBENCH_WEB_DB_PASSWORD` 和 `WORKBENCH_WORKER_DB_PASSWORD`。迁移服务创建和更新这两个受限 PostgreSQL 登录角色。保留原 `BETTER_AUTH_SECRET`、`P3_CREDENTIAL_SECRET`、PostgreSQL 实例和数据卷来源，旧账号和文件沿用原归属。升级到 `v0.3.0` 时，把原模型凭据导入对应的已授权工作区。局域网入口继续使用原 HTTP 地址。 [模型凭据导入](p1-workbench.md#模型和文件)

升级时先停止 Web 和 Worker，再执行迁移。确认迁移退出码为 0 后启动服务，并检查登录、聊天和下载。反向代理容器在 Web 重建后重启，以重新解析 Web 服务地址。账号创建使用 `workbench run --rm --no-deps -T migrate create-account <邮箱>`，从标准输入传入密码。

### 聊天沙箱宿主配置

- Linux x86_64 宿主机继续使用 UID 1000 的 systemd 用户服务、cgroup v2 和 Bubblewrap AppArmor 规则。安装 `fuse2fs`，确认 `mke2fs`、`fusermount3` 和 `/dev/fuse` 可用，在 `/etc/fuse.conf` 启用 `user_allow_other`。每轮 `/output` 使用独立的 4 MiB、64 inode 文件系统。
- 给宿主监督程序设置 `P3_RUNNER_IMAGE` 为本次发布的沙箱镜像，`P5_WORKSPACE_HOST_ROOT` 为此次部署实际挂载的 `workspace-data` 卷在 Docker 主机上的路径，`P5_ARTIFACT_STAGING_DIR` 为与 `spool/` 同级、由监督账号持有的 `0700` 暂存目录。命名卷路径用 `docker volume inspect` 获取。
- 有多个 systemd drop-in 时，核对最终生效的镜像和卷路径。重载并启动用户服务后，确认 `spool/ready.json` 的心跳持续更新且包含本次发布对应的聊天协议版本（支持人工确认的版本为 `chatProtocol=2`）。开通原入口前，通过本机私有入口验证登录、真实模型聊天、产物下载和一次性登记脚本。 [P5 复验与生产记录](../archive/分阶段执行清单.md#v030-生产发布)

## 备份、恢复与回滚

升级前记录正在运行的镜像 ID 和发布标签。停止 Web 和 Worker，保持 PostgreSQL 运行，在同一个停写窗口备份数据库、工作区和产物。数据库用 `pg_dump -Fc`，工作区卷覆盖会话 JSONL、上传文件及旧报告文件，产物卷保存已发布的文件。备份保存在访问受限的独立目录，并生成 SHA-256 校验文件。

```sh
umask 077
mkdir -p "$backup"
workbench stop web worker
workbench exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' \
  > "$backup/postgres.dump"
project=homebrew-agent-workshop
for volume in workspace-data artifact-data; do
  docker run --rm --user 0:0 --entrypoint tar \
    -v "${project}_${volume}:/data:ro" node:22.22.0-bookworm-slim \
    -C /data -czf - . > "$backup/$volume.tar.gz"
done
(cd "$backup" && sha256sum postgres.dump workspace-data.tar.gz artifact-data.tar.gz > SHA256SUMS)
workbench start worker web
workbench restart nginx
```

恢复演练使用独立 Compose 项目、新数据库和新数据卷。恢复含 P5 的数据库备份时，在目标集群用对应版本运行 `workbench run --rm --no-deps migrate configure-roles`，为备份中的授权记录预建角色。保留 `pg_restore` 的权限恢复。核对备份校验值，通过 `pg_restore --exit-on-error --no-owner` 导入空数据库，再将两个压缩包分别解到对应空卷，保留其中原有的数字 UID 和 GID。启动指定版本，实际打开旧会话并下载工作区文件和产物，确认记录与文件配对。

应用回滚优先切回上一个兼容的数据版本和已记录的镜像。如果旧应用不能使用已迁移的数据库，在独立卷中恢复同一时间点的三个备份，复验后再切换入口。保留当前卷和切换前的安全快照，便于重新上线。首次发布没有历史标签时，可以停止新入口并保留卷，必要时再从验证过的备份重建。

## v0.1.0 发布验收

2026 年 12 月 10 日，按提交 385eee6 在 x86 Linux 主机部署 v0.1.0。GHCR 四个镜像的摘要与生产加载结果已核对。镜像摘要、镜像 ID 和提交记录见 [GitHub Release](https://github.com/jilinfeng/homebrew_agent_workshop/releases/tag/v0.1.0)。 [GitHub Actions 镜像构建](https://github.com/jilinfeng/homebrew_agent_workshop/actions/runs/48535647851)

- 升级演练从旧库迁移简报。将 PostgreSQL、工作区和产物卷的备份导入独立 Compose 项目，核对原下载地址、会话及 JSONL、工作区文件和产物校验值。
- 生产入口使用两个私网地址的 HTTP，均已验证登录。通过 iPhone WebKit 配置独立登录，打开 HTML 预览并验证下载内容。
- 实际 DeepSeek 和 GLM 对话分别完成 Search、Fetch 和 HTML 交付，工具日志记录了 7 和 4 次有正文的读取。两份简报均包含 XAU/USD、Au99.99 行情口径和来源地址。沙箱预检后，登记脚本从生产任务入口发布 Markdown，退出码为 0。
- 完成首份生产快照并校验 PostgreSQL、工作区及产物卷。服务重启后继续提供登录和下载。
