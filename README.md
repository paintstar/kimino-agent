# `kimino-agent` — 本地优先的个人 AI 管家与工程总管

**简体中文** | [English](./README.en.md)

基于 **`Cordis`** 微内核与 **`@mariozechner/pi-ai`** 构建的本地优先、常驻型个人 AI 管家与数字幕僚长（Chief-of-Staff）。

`kimino-agent` 专注于管理你的**专属人格（`Soul`）与自生长记忆、多端 IM 触达（飞书、Telegram、微信官方扫码私聊、QQ 官方机器人）、个人资料库（`Markdown Vault + SQLite FTS5 & sqlite-vec` 混合检索）、待办事务、通用 `IMAP` 邮箱与 `CalDAV` 日历双向同步、以及 ACG/内容/账单周期订阅分析**；在面对具体代码工程与复杂多步推理任务时，自动作为监工调度本机的 **`agy`（Antigravity）**、**`codex`** 与 **`cc`（Claude Code）** 在隔离的 `git worktree` 沙箱中完成并向你汇报审批。

---

## 核心特性

- **零门槛本地可视化 Web 控制台（`@kimino/plugin-webui`）**：
  - 一行 `pnpm kimino web --open` 自动初始化本地环境并在浏览器打开 `http://127.0.0.1:3210`；
  - 支持网页可视化填写模型与通道密钥（原子写入 `0600` `.env` 且绝不回显明文，**保存后无需重启守护进程 100% 立即热生效**）、`chat / fast / dream` 三槽位一键连通性测试、网页原生 SVG 二维码扫微信登录、在线 WebChat 对话、安全审批中心与外部任务监控，并内置四层本地安全防护（DNS Rebinding `Host` 校验、CSRF + `Origin` 校验、脱敏密钥库、静态资源目录穿越拦截）。
- **可定制双形态灵魂引擎（Customizable Soul & Dual-Form Avatar）**：
  - `SOUL.md` 物理只读写锁（修改必须经过一次性签名审批票据核销，杜绝长期对话人设漂移），配合凌晨 `Nightly Dream` 自动演化 `RELATIONSHIP.md` 默契记忆。
  - 支持挂载任意自定义本地表情贴纸包（`portraitDir`）与五态像素化身状态机（`pixelAvatarDir`），并内置 `AttentionGate` 免打扰时段、未回退避与 `DigestQueue` 简报合并机制。
- **全插件化 `Cordis` 微内核架构**：
  - 全部 17 个核心运行时插件（AI 路由、本地双模存储、Soul 引擎、本地 Web 控制台、四大 IM 通道、邮箱/日历同步、三大订阅插件、外部 Worker 监管与三大驱动，共 19 个工作区子包）均基于显式依赖注入解耦，插件热重载与卸载 100% 确定性释放定时器、文件监听、长连接与数据库句柄。
- **双模本地优先数据主权（Markdown + SQLite）**：
  - 个人知识库、档案与日记以纯文本 Markdown 为唯一事实源（天然兼容 Obsidian，`chokidar` 秒级增量同步至 `FTS5` + `sqlite-vec` RRF 混合索引）；
  - 待办状态机、日程、邮件元数据、订阅账单与外部任务状态以 SQLite（WAL 模式）为唯一事实源，并自动渲染 `views/*.md` 只读看板。
- **重型 Coding Agent 两步拍板协同（Two-Touch Supervision）**：
  - 原生对接 `agy`（`agy acp` / `stream-json` / `ConversationService`）、`codex`（`codex app-server` JSON-RPC / `codex exec`）与 `cc`（`@anthropic-ai/claude-agent-sdk` / `stream-json`）。
  - 默认采用「只读扫描确认简短方案 -> 独立 `git worktree` 隔离自动执行 -> 完工审阅 Diff 一键合入」工作流，绝不污染主仓库未提交脏代码。
- **代码级物理安全防线**：
  - 所有外部不可信内容（邮件正文、网页剪藏、RSS/动态流）强制包裹 `<untrusted_external_content>` 并清洗伪造标签；
  - 对外发信、删信、修改 `SOUL.md` 与合入代码分支均在 TypeScript 代码层强制校验用户亲自通过 IM 按钮或数字回复核销的 `ApprovalTicket`。

---

## 架构与路线文档

- [ARCHITECTURE.md](./ARCHITECTURE.md) — 六层 `Cordis` 微内核架构蓝图、服务接口契约、双模存储表结构与核心状态机
- [FEATURE-MAP.md](./FEATURE-MAP.md) — 已交付核心能力矩阵（含本地 Web 控制台 `@kimino/plugin-webui`）与 Phase 2/3 可插拔扩展路线（双轨真人小号通道、第三方云笔记/清单同步桥等）
- [AGENTS.md](./AGENTS.md) — 工程与插件生命周期规范、模型槽位纪律及物理安全不变量

---

## 快速开始（macOS & Windows）

> **环境要求**：Node.js `>= 24`、`pnpm`、`git`（可选：`ffmpeg` 用于语音消息转写；`agy` / `codex` / `claude` CLI 用于外部工程任务委托；Docker 用于本地私有 `RSSHub` 实例）。

```bash
# 1. 安装依赖并编译全部 19 个工作区子包
pnpm install
pnpm build

# 2. 【推荐首选】一键自动初始化环境并在浏览器打开本地可视化 Web 控制台 (http://127.0.0.1:3210)
#    无需手改配置文件：直接在网页填写 API Key（零重启立即生效）、点击「⚡ 测试连接」、网页扫微信二维码并在线对话！
pnpm kimino web --open
```

#### 终端 CLI 与后台常驻命令（可选进阶路径）

```bash
# 手动初始化 ~/.kimino（config.yaml + 0600 .env）与 ~/kimino-vault（可定制 SOUL.md 种子目录）
pnpm kimino init

# 运行本机运行环境、SQLite (WAL + FTS5 + sqlite-vec) 与灵魂写锁自检
pnpm kimino doctor

# 在终端 REPL 中直接与管家对话体验（支持 /status /todos /tasks /dream 等指令）
pnpm kimino chat

# 终端渲染二维码扫码绑定微信官方个人助理通道，或启动后台常驻守护进程并查看状态
pnpm kimino login weixin
pnpm kimino start
pnpm kimino status
```

### 跨平台说明
- **macOS**：支持 `pnpm kimino service install` 一键注册 `launchd` 开机后台常驻服务，通过 Unix Domain Socket（`~/.kimino/daemon.sock`）进行本地实时控制。
- **Windows**：自动将本地守护进程 IPC 切换为 Windows Named Pipe（`\\.\pipe\kimino-daemon-*`），自动兼容 `PATHEXT`（`.exe` / `.cmd`）探测外部 CLI（`agy`、`codex`、`claude`、`git`、`ffmpeg`），并原生支持 `better-sqlite3` + `sqlite-vec` 编译运行。

---

## 开发与自测命令

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm clean
```
