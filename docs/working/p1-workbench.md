# P1 Agent工作台预览

Agent工作台采用暖白和浅绿的家用界面。桌面端使用侧栏，窄屏使用抽屉。右上角可切换简体中文和英文。界面语言保存在当前浏览器，后续回复默认使用所选语言，已有消息保留原文。新建任务从空对话开始。快捷任务会填写草稿，可调整后再发送。最近会话按时间排序，可搜索标题或消息内容，并在同一个浏览器里刷新恢复。

定时任务、专家与技能、资料库显示「待上线」。这些入口对应后续阶段。

## 本机启动

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run dev:web
```

默认访问 `http://127.0.0.1:3000`。对话由 Pi SDK 调用本地 Qwen，默认使用 `http://127.0.0.1:8000/v1`。运行时可用 `QWEN_BASE_URL`、`QWEN_MODEL` 和 `QWEN_API_KEY` 替换本地端点及模型配置。

## Compose 启动

按项目已有的 `.env.example` 配置 Compose 后运行 `docker compose --profile web up --build web`。端口默认绑定到宿主机回环地址，可通过 `WEB_PORT` 修改。Docker Desktop 默认使用 `host.docker.internal` 访问本地 Qwen。

浏览器保存用于显示和搜索的消息，服务端把 Pi 的会话写入 `.p1-data/`，Compose 对应 `web-sessions` 卷。预览面向本机单用户，手机布局可在浏览器中预览。登录、跨设备历史、生产 Worker、模型切换和工作区文件授权继续按 P1 清单开发。
