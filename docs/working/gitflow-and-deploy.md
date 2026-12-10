# Gitflow 与 Compose 发布

| 分支 | 起点 | 合入目标 |
| --- | --- | --- |
| `feature/<名称>` | `develop` | `develop` |
| `release/<版本>` | `develop` | `main` 和 `develop` |
| `hotfix/<版本>` | `main` | `main` 和 `develop` |

`main` 保存生产发布提交，`develop` 保存当前集成状态。日常变更和上线分支都走 PR。使用支持分支保护的 GitHub 套餐时，为两个长期分支启用 PR 和 `CI / verify` 门槛。单人仓库审核 PR 差异后合并。

## 发布与回滚

1. 从 `develop` 创建 `release/<版本>`，准备版本号和发布记录。在目标环境完成 P0 及当前版本要求的验收。
2. 通过 PR 把发布分支合入 `main`。在实际发布提交打 `vX.Y.Z` 标签，再将发布分支同步回 `develop`。热修复用相同的版本标签流程。
3. GitHub Actions 校验标签可追溯到 `main`，执行测试，然后推送版本化的 Linux amd64 Worker 镜像到 GHCR。部署机使用仓库私有访问凭据拉取对应镜像。现阶段镜像提供 P0 一次性冒烟任务。
4. 部署前保存当前镜像标签和数据库备份。部署机检出本次发布标签并设置 `PI_WORKER_IMAGE=ghcr.io/<owner>/<repo>-worker:vX.Y.Z`，执行 `docker compose --profile smoke pull pi-worker` 和 `docker compose up -d --wait postgres`，再用 `docker compose run --rm --pull never pi-worker deepseek` 等命令复验。
5. 镜像故障时切回上一个可用标签。接入数据库迁移后，在发布前验证向后兼容和恢复路径，再将 Web、常驻 Worker 和迁移步骤加入发布操作。

生产数据库卷与应用版本独立管理。Compose 跨版本升级前保留业务数据，执行发布和回滚时使用同一个 Compose 项目名。
