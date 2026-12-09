# 本地私有 RSSHub 容器编排 (`docker/rsshub`)

本目录为 `kimino-agent`（特别是 `@kimino/sub-acg-radar` 与 `@kimino/sub-feeds`）提供轻量、零外网暴露的本地私有 `diygod/rsshub` 容器编排，支持 Apple Silicon (`arm64`) 原生运行。

## 1. 快速启动

```bash
cd docker/rsshub
docker compose up -d
curl -fsS http://127.0.0.1:1200/healthz
```

停止或查看日志：

```bash
docker compose logs -f rsshub
docker compose down
```

> 若部分动态网页路由需要无头浏览器渲染，可在 `docker-compose.yml` 中将镜像切换为 `diygod/rsshub:chromium-bundled`。

## 2. 凭据与安全边界（零硬编码）

- 服务默认仅绑定回环地址 `127.0.0.1:1200`，不会暴露至局域网或公网。
- **切勿在仓库文件中硬编码任何个人 Cookie 或 Token**。如需为高风控路由补充只读 Cookie，请在本地创建**不入库**的 `.env`（或通过宿主环境变量注入）：
  - `RSSHUB_PORT`：本地监听端口（默认 `1200`）
  - `BILIBILI_COOKIE`：可选，用于降低 B 站动态流风控概率的只读访客/小号 Cookie
  - `MIYOUSHE_COOKIE`：可选，米游社公告只读 Cookie
  - `RSSHUB_ACCESS_KEY`：可选，RSSHub 访问密钥

## 3. `@kimino/sub-acg-radar` 默认对接路由

对应 `~/.kimino/config.yaml` 中的 `acgRadar.rsshubBaseUrl: "http://127.0.0.1:1200"`：

| 作品 | 游戏标识 (`game`) | 奖励货币 | 默认订阅路由 |
| :--- | :--- | :--- | :--- |
| **《鸣潮》** | `wuthering_waves` | 星声 | `/bilibili/user/dynamic/1955897084`、`/kurobbs/ww/news` |
| **《原神》** | `genshin` | 原石 | `/bilibili/user/dynamic/401742377`、`/mihoyo/bbs/official/2` |
| **《绝区零》** | `zzz` | 菲林 | `/bilibili/user/dynamic/1636034895`、`/mihoyo/bbs/official/8` |
| **《崩坏：星穹铁道》** | `hsr` | 星琼 | `/bilibili/user/dynamic/1340190821`、`/mihoyo/bbs/official/6` |

## 4. 平台合规红线

- `kimino-agent` 仅以温和间隔（默认 `15` 分钟 + Redis 缓存）进行**纯只读情报监控**、兑换码/抢票日程结构化提取，以及生成 `bilibili://opus/<id>` / `bilibili://space/<uid>` 手机端一键唤起 DeepLink 卡片供用户手动跳转。
- 严禁配置高频抓取、自动关注/转发/评论/点赞抽奖脚本或任何绕过平台验证码逻辑。
