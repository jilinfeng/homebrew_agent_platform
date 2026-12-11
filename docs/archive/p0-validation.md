# P0 验收记录

2026 年 12 月 10 日，通过 Tailscale 连接 x86 部署机。部署机直接拉取 `node:22.22.0-bookworm-slim` 和 `postgres:17.12-bookworm`，原生构建 Worker 和沙箱验收镜像。使用独立 Compose 项目运行测试，两个镜像保留在部署机。

| 环境 | 实测值 |
| --- | --- |
| 宿主机 | Linux x86_64，内核 `7.0.0-48-generic` |
| Compose / cgroup | `2.40.3`，cgroup v2，驱动 `systemd` |
| Worker | Node.js `22.22.0`，`agent-workbench:p0-x86-final`，`linux/amd64` |
| Worker 本地镜像 ID | `sha256:0ddc9c3111dabfd8a74d3d3de9255ce35007b68f94a3475d3b32b7d9ac7ed29e` |
| Bubblewrap | 宿主机 `0.11.1`，验收镜像 Debian 软件包 `0.8.0-2+deb12u1` |

## 模型、联网和数据库

| 验收项 | 实测结果 | 会话 ID |
| --- | --- | --- |
| DeepSeek `deepseek-flash` | 官方 API，流式工具实际执行 2 次，结果回传和 1 次自动压缩通过。JSONL 重开并再次调用工具，首次与重开后的请求均回传非空 `reasoning_content`。 | `01a25f1b-38b8-72e3-b309-9499c79887ec` |
| 智谱 `glm-5.3-flash` | 中国区 Coding Plan `https://open.bigmodel.cn/api/coding/paas/v4`，流式工具实际执行 2 次，`tool_stream`、结果回传、1 次自动压缩、JSONL 重开和工具续跑通过。 | `01a25f1b-371a-73bb-b335-f4f8bce243fb` |
| DeepSeek Search 和 Fetch | `POST /v1/tools/search` 与 `POST /v1/tools/fetch` 分别返回 HTTP 200。工具用同一来源 URL 返回 2,008 个 Markdown 字符。JSONL 记录中有 4 个正文标题及 10 行搜索结果中未出现的正文。 [实测来源](https://api-docs.deepseek.com/news/news261113/) | `01a25f1b-38aa-74db-b0e8-a3edb8fc1c92` |
| PostgreSQL | Compose 健康检查通过，`SELECT 1, version();` 返回 `1` 和 PostgreSQL `17.12`，架构为 `x86_64`。 | 无 |
| 本地回归 | `npm test` 4 项通过。真实 Qwen 冒烟确认 2 次工具调用、自动压缩和 JSONL 重开。 | `01a25f1d-30e3-72c1-9c32-af17f1b16a19` |

搜索使用固定版本插件。实测发现插件内置 Fetch 会先由 Worker 尝试访问来源站，可能跳过 DeepSeek Fetch。修正后由 Worker 将公开 URL 直接提交给官方 Fetch API，并核对两条 API 的独立响应。

云模型凭据仅注入单次验收进程。会话 ID 用于对应测试输出，验证结束后随临时 Compose 卷清理原始 JSONL。 [Worker 复测命令](../working/p0-worker.md)

## 沙箱

沙箱使用与 Worker 相同的 UID `1000`。Compose 容器使用只读根文件系统、`network_mode: none`、删除全部 capabilities，并设置 `no-new-privileges`、64 个进程及 256 MB 内存限制。Bubblewrap 创建用户、PID 和挂载命名空间，仅挂载只读运行依赖、输入及可写输出。

| 验收项 | 实测结果 |
| --- | --- |
| 目录隔离 | 能读授权输入并写入产物，覆写输入被拒绝。直接访问和经符号链接访问隔离区外的测试文件均被拒绝，原文件内容保持一致。 |
| 默认断网 | 宿主机可解析 DeepSeek 并连接测试内网 TCP 入口及 DeepSeek 公网 IP 的 443 端口。沙箱中 DNS、内网 TCP 连接和公网 IP 直连均失败。 |
| 超时清理 | 独立 systemd 用户单元以 `RuntimeMaxSec=12s` 转入 `timeout`。停止后删除验收容器，容器的 cgroup 已清空或移除，父进程、后台 shell 和 `sleep` 均退出。验收后回收临时目录，产物标记保留到清理前。 |

本次验收依赖宿主机现有的 `bwrap` AppArmor profile。Bubblewrap 直接作为容器入口，`seccomp=unconfined` 只用于这个临时测试容器。P3 将从工作台的实际脚本入口复验隔离，确定发布使用的 seccomp 配置，并完成启动耗时对比。

在目标 Linux 主机按相同条件构建验证镜像并复跑：

```sh
docker build -t agent-workbench:p0-sandbox-direct - <<'DOCKERFILE'
FROM node:22.22.0-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap=0.8.0-2+deb12u1 \
    && rm -rf /var/lib/apt/lists/*
DOCKERFILE

# INTERNAL_ADDRESS 和 INTERNAL_PORT 指定该主机可达的内网测试入口。
bash scripts/verify-p0-sandbox.sh agent-workbench:p0-sandbox-direct \
  "$INTERNAL_ADDRESS" "$INTERNAL_PORT"
```
