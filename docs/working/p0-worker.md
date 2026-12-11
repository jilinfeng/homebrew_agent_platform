# P0 Worker 冒烟验证

P0 固定 Node.js `22.22.0`、npm `10.9.4`、Pi SDK `1.9.0`、`pi-web-access` `0.48.0`、TypeBox `1.3.27` 和 PostgreSQL `17.12`。新增 npm 依赖默认保存为精确版本。CI 和镜像通过 `npm ci` 安装锁文件中的依赖。在仓库根目录安装依赖并运行本地测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run smoke:qwen
```

`npm test` 启动本地 OpenAI 兼容模拟服务，覆盖 DeepSeek 和 GLM 的流式工具调用、工具结果回传、自动压缩和 JSONL 重开。联网测试通过实际版本的搜索插件和 Worker 的 Fetch 实现，模拟官方两条 API 的响应，并核对请求端点和参数。Qwen 默认连接本机 `127.0.0.1:8000` 上的 oMLX，可通过 `QWEN_BASE_URL`、`QWEN_MODEL` 和 `QWEN_API_KEY` 指定另一个开发实例。

两个云模型用相同的 Worker 和验收流程。通过当前 shell 环境提供对应凭据，然后运行命令。

| 命令 | 凭据与端点 |
| --- | --- |
| `npm run smoke:deepseek` | `DEEPSEEK_API_KEY`，使用 Pi 内置 DeepSeek 官方端点 |
| `npm run smoke:glm` | `ZAI_CODING_CN_API_KEY`，默认使用国内 Coding Plan 端点 `https://open.bigmodel.cn/api/coding/paas/v4` |
| `ZAI_API_MODE=coding npm run smoke:glm` | `ZAI_API_KEY`，`coding` 为全球 Coding Plan，`standard` 为全球普通 API，`standard-cn` 为国内普通 API |

本地凭据文件目录 `keys/` 已从 Git 和 Docker 构建上下文排除。冒烟命令通过环境变量获取凭据。

每次执行先调用只读随机标记工具，随后用合成内容触发自动压缩。程序检查 JSONL 已保存压缩条目，重开同一个会话并再次调用该工具。DeepSeek 冒烟使用高思考等级和一题运算触发思考，检查首次调用和重开会话后带工具的请求都回传非空 `reasoning_content`。GLM 检查 `tool_stream`。输出记录模型、端点和结果。默认把测试会话写到 Git 忽略的 `.p0-runs/`。

## DeepSeek 联网冒烟

在当前 shell 提供 `DEEPSEEK_API_KEY` 后运行 `npm run smoke:web`。默认由 DeepSeek 模型发起工具调用。也可运行 `npm run smoke:web -- qwen`，由本地 Qwen 发起同样的调用，Search 和 Fetch 仍使用官方 DeepSeek API。

程序首先用插件的 `web_search` 获取来源 URL，再用 Worker 的 `fetch_content` 将公开 URL 提交给 DeepSeek 官方 Fetch API。输出记录来源标题、URL、正文字符数和会话文件位置。工具限于这两项，Fetch 在提交前拒绝本地和非公开地址。

## Docker Compose 本地验证

复制根目录的 `.env.example` 为 `.env` 并设置 PostgreSQL 密码。模型凭据可经 `.env` 传入 Compose。

```sh
docker compose up -d --wait postgres
docker compose --profile smoke build pi-worker
docker compose run --rm pi-worker qwen
```

云模型使用同一命令，将最后一个参数改成 `deepseek` 或 `glm`。联网冒烟使用 `docker compose run --rm pi-worker web`。Docker Desktop 下 Qwen 默认通过 `host.docker.internal` 访问宿主机。Linux 可通过 `QWEN_BASE_URL` 配置容器可访问的开发端点。

P0 的 `pi-worker` 每次执行一个冒烟任务后退出。PostgreSQL 已纳入 Compose，业务数据使用独立持久卷。后续将 Web、数据库迁移和常驻队列 Worker 接入同一 Compose 项目。目标机的模型、联网、数据库及沙箱实测已归档。 [P0 验收记录](../archive/p0-validation.md)
