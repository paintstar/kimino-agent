# `kimino-agent` Feature Map & Evolution Roadmap (`FEATURE-MAP.md`)

This document tracks the full capability landscape of `kimino-agent`, separating **Phase 1 MVP commitments** from **pluggable `Cordis` extension modules** planned for subsequent phases.

Legend:
- 🟢 **MVP / Delivered** — Core baseline & delivered plug-in modules
- 🔵 **Phase 2 (Expansion)** — Near-term plug-in additions (Dual-Track Real-Account IMs, Native Calendar APIs)
- 🟣 **Phase 3 (Ecosystem & Multi-Node)** — Third-party productivity sync bridges, distributed worker nodes, advanced multimodal capabilities

---

## 1. Kernel, Runtime & Operations

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| `Cordis` microkernel host & hot-reloadable plugin lifecycle | 🟢 MVP | `@kimino/core` | Deterministic disposal of timers, watchers, and sockets |
| `kimino` CLI (`web --open`, `start`, `status`, `login`, `tasks`, `logs`, `doctor`) | 🟢 MVP | `@kimino/cli` | Zero-threshold Web Console launcher, terminal QR login, live worker stream inspection |
| macOS `launchd` background service & crash-recovery watchdog | 🟢 MVP | `@kimino/cli` | Always-on daemon hosting on M4 Mac mini |
| Signed `ApprovalService` (physical code-level gate for sensitive actions) | 🟢 MVP | `@kimino/core` | Adapts automatically to button cards (Feishu/TG/WebUI) vs numeric replies (WeChat/QQ) |
| Local Web Console (`plugin-webui`: zero-restart API key/config vault, 3-slot model tester, WebChat, browser SVG QR login, approval center, live worker & subscription dashboards) | 🟢 Delivered | `@kimino/plugin-webui` | 4-layer localhost security (`Host`/CSRF/`0600` `.env`/path guard) + SSE real-time stream (`kimino web --open`) |
| Distributed Multi-Node `WorkerBridge` (WebSocket / Tailscale transport) | 🟣 Phase 3 | `@kimino/worker-bridge-ws` | Coordinate M4 Mac mini + portable MacBook + optional Cloud VPS Gateway |

---

## 2. Omni-Channel IM Gateway (Official + Real-Account Dual-Track)

`kimino-agent` is architected to support **both official zero-ban bot channels and real user-account protocol channels** concurrently (e.g., official account for reliable 1-on-1 butler management, small real account for group chat perception and social companionship).

| Channel & Mode | Phase | Plugin / Package | Capabilities & Scope |
| :--- | :---: | :--- | :--- |
| **Feishu / Lark (Official Bot)** | 🟢 MVP | `@kimino/channel-feishu` | Official WebSocket long-connection (zero public IP needed), CardKit streaming updates, interactive approval buttons |
| **Telegram (Official Bot)** | 🟢 MVP | `@kimino/channel-telegram` | `grammY` long-polling, inline approval keyboards, voice/file/photo ingestion |
| **WeChat (Official QR Personal Assistant Channel)** | 🟢 MVP | `@kimino/channel-weixin-official` | Official QR-paired long-polling private chat (`openclaw-weixin` style), zero ban risk, link/voice/text ingestion, numeric approval replies |
| **QQ (Official Open Platform Sandbox Bot)** | 🟢 MVP | `@kimino/channel-qq-official` | Official WebSocket bot API for personal allowlisted DM & test group interaction, zero headless client overhead |
| **QQ Real-Account Track (`NapCatQQ` OneBot v11)** | 🔵 Phase 2 | `@kimino/channel-qq-onebot` | Docker headless NTQQ small account: full QQ group chat monitoring, merged chat history parsing, sticker reactions, lively persona group presence |
| **WeChat Real-Account Track (Protocol Small Account)** | 🔵 Phase 2 | `@kimino/channel-weixin-pad` | `WeChatPadPro` / iPad-protocol dedicated small account: WeChat group chat summaries, Official Account card parsing, group reminders |
| **Enterprise WeChat (WeCom App / WeChat Customer Service)** | 🔵 Phase 2 | `@kimino/channel-wecom` | Optional enterprise-compliant bridge to personal WeChat via Cloudflare Tunnel webhook |
| **Optional `Satori` Universal Adapter Bridge** | 🟣 Phase 3 | `@kimino/channel-satori-bridge` | Plug-and-play fallback for Discord, Slack, DingTalk, KOOK via `@satorijs` |

---

## 3. Customizable Soul & Dual-Form Avatar Presence, Memory & Proactive Interaction

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| Customizable write-locked **`SOUL.md`** seed & proposal-only mutation | 🟢 MVP | `@kimino/soul` | Neutral `Kimino` starter template ready for any custom persona, tone, and personal lore |
| **Customizable Dual-Form Avatar Presence (Reaction Stickers + Pixel Avatar State Machine)** | 🟢 MVP | `@kimino/soul` | Binds any local custom portrait sticker pack (`portraitDir`) for IM replies & maps 5 live pixel avatar states (`pixelAvatarDir`: `idle / ? / ♪墨镜哼歌 / 蹦跳 / ><`) |
| Evolving `USER.md`, `RELATIONSHIP.md` & runtime `state.json` | 🟢 MVP | `@kimino/soul` | Tracks user preferences, inside jokes, gaming plans, current work rhythm |
| `Nightly Dream` memory consolidation cron | 🟢 MVP | `@kimino/soul` | Nightly synthesis of daily cross-IM chats, completed todos, and mail highlights into long-term memory |
| `AttentionGateService` (Quiet Hours, Unanswered Backoff, Chattiness `0..3` dial, `DigestQueue`) | 🟢 MVP | `@kimino/soul` | Balances lively interest-sharing (e.g., Wuthering Waves / ZZZ / HSR PV commentary) with strict anti-spam etiquette |
| **Interactive Pixel Avatar Widget in Web UI** (`pet.json` + 16-dir `spritesheet.webp` from `pixelAvatarDir`) | 🟢 Delivered | `@kimino/plugin-webui` | Live animated pixel avatar & state badge reflecting real-time daemon & worker execution state |
| **Persona Daily Selfie & Illustration Generator Bridge** | 🔵 Phase 2 | `@kimino/plugin-avatar-selfie` | Dual-mode (`natural cel-shaded` & `light 2D anime`) on-demand persona-consistent selfie generation in IM |
| Temporal Knowledge Graph memory layer (Graphiti-style entity/relation timeline) | 🟣 Phase 3 | `@kimino/memory-graph` | Optional overlay on `MemoryService` for complex multi-year relationship & event reasoning |

---

## 4. Storage, Personal Knowledge Vault & Todo (Swappable Providers)

Because `KnowledgeService`, `TodoService`, and `MemoryService` are decoupled `Cordis` interfaces, MVP's local storage can later be swapped or mirrored to external cloud apps.

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| **Local Dual-Mode Vault (`Markdown + SQLite`)** | 🟢 MVP | `@kimino/storage-local` | Markdown files (`~/kimino-vault/`) as knowledge truth (Obsidian-compatible) + SQLite for transactional state |
| Incremental File Watcher (`chokidar`) + Hybrid Search (`FTS5` + `sqlite-vec` RRF) | 🟢 MVP | `@kimino/storage-local` | Manual edits in Obsidian/VS Code re-index automatically in milliseconds |
| Web URL / Article Clipper (`Readability` / clean Markdown extraction + auto-tagging) | 🟢 MVP | `@kimino/storage-local` | Drop any link in WeChat/Feishu/TG to archive & summarize |
| Structured `TodoService` (due alerts, snooze, recurring rules, `views/TODO.md` export) | 🟢 MVP | `@kimino/storage-local` | Conversational task capture & non-robotic overdue follow-ups |
| **Apple Reminders & Apple Notes Sync Bridge** (macOS native EventKit / JXA) | 🔵 Phase 2 | `@kimino/sync-apple-pim` | Mirror high-priority Todos directly to iPhone/Mac native Reminders widget |
| **Feishu Docs / Bitable / Feishu Tasks Provider** | 🔵 Phase 2 | `@kimino/storage-feishu` | Sync knowledge cards or todos with Feishu workspace |
| **TickTick (滴答清单) / Todoist Task Provider** | 🟣 Phase 3 | `@kimino/todo-ticktick` | Swappable or two-way synced `TodoService` implementation |
| **Notion Knowledge & Database Sync Plugin** | 🟣 Phase 3 | `@kimino/storage-notion` | Optional cloud mirror for select Vault folders |

---

## 5. Multi-Email & Multi-Calendar Sync

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| **Universal `IMAP IDLE` Email Sync + Triage** | 🟢 MVP | `@kimino/pim-mail-imap` | Real-time push via `imapflow`; covers iCloud, QQ, 163, Fastmail, enterprise IMAP, Gmail App Password |
| **Hard Outbound Mail Security Gate** (Read + Draft-Only by default; Send/Delete requires IM `ApprovalTicket`) | 🟢 MVP | `@kimino/pim-mail-imap` | Defeats indirect prompt-injection hidden inside incoming emails |
| **Universal `CalDAV` Bidirectional Calendar Sync** | 🟢 MVP | `@kimino/pim-cal-caldav` | Covers Apple iCloud Calendar, Fastmail, Nextcloud; includes cross-calendar conflict detection |
| **Feishu Native Calendar Plugin** | 🔵 Phase 2 | `@kimino/pim-cal-feishu` | Reuses Feishu Bot credentials for zero-config work/personal schedule sync |
| **Google Native OAuth2 Plugin** (Gmail labels/threads + Google Calendar RSVP/Meet) | 🔵 Phase 2 | `@kimino/pim-google-oauth` | Full OAuth2 lifecycle with local callback helper |
| **Microsoft Graph OAuth2 Plugin** (Outlook / Hotmail / M365 Mail & Calendar) | 🟣 Phase 3 | `@kimino/pim-ms-graph` | Required for modern Microsoft accounts without basic-auth IMAP |

---

## 6. Subscription Analysis & ACG Intelligence

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| **ACG Official Intelligence Radar (鸣潮 / 原神 / 绝区零 / 崩坏：星穹铁道 & extensible)** | 🟢 MVP | `@kimino/sub-acg-radar` | Monitors Bilibili official accounts, KuroBBS (库洛街区) & Miyoushe announcements (supports local Docker `RSSHub`) |
| ↳ *Special Program & Time-Limited Redemption Code Catcher* | 🟢 MVP | `@kimino/sub-acg-radar` | Instant `P0` push of 300-Astrite/Primogem/Jade/Polychrome codes + auto-created pre-expiration reminder Todo |
| ↳ *Concert / FES / Merch Ticket Drop Sentinel* | 🟢 MVP | `@kimino/sub-acg-radar` | Extracts reservation & ticket-sale times -> auto-writes to `CalDAV` calendar + T-15m alert |
| ↳ *Curated Official High-Value Lottery Filter + `bilibili://` 2-Second DeepLink* | 🟢 MVP | `@kimino/sub-acg-radar` | Filters out low-value noise; one-tap jump to Bilibili mobile app for genuine manual repost (strictly no auto-repost/follow bots) |
| **Generic RSS/Atom & Email Newsletter Digest Engine** | 🟢 MVP | `@kimino/sub-feeds` | 2-stage (`fast` filter -> `chat` synthesis) token-saving funnel for daily reading briefings |
| **Recurring Financial Subscription & Billing Tracker** | 🟢 MVP | `@kimino/sub-billing` | Extracts SaaS/membership invoices from IMAP stream + manual input, tracks monthly burn rate, alerts 3~5 days before renewal |
| Receipt / Screenshot Vision OCR Billing Ingestion | 🔵 Phase 2 | `@kimino/sub-billing` | Send WeChat/Alipay deduction screenshot in chat to auto-register recurring subscription |

---

## 7. Heavy Coding Agent Orchestration (`agy` / `codex` / `cc`)

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| Project Registry (`PROJECTS.yaml`) + Smart & Named Routing | 🟢 MVP | `@kimino/worker-supervisor` | Auto-selects or respects explicit directive ("让 agy / cc / codex 去改") |
| **Two-Touch Supervision + `git worktree` / `scratch` Sandbox Isolation** | 🟢 MVP | `@kimino/worker-supervisor` | Touch 1: Confirm concise read-only plan -> isolated `worktree` execution -> Touch 2: Inspect diff & merge/keep/revise |
| **Antigravity (`agy`) Driver** (`agy acp` / bidirectional `stream-json` + local `ConversationService`) | 🟢 MVP | `@kimino/worker-driver-agy` | Full multi-turn resume, question relay, and optional Desktop App session visibility |
| **OpenAI Codex (`codex`) Driver** (`codex app-server` JSON-RPC 2.0 + `codex exec --json`) | 🟢 MVP | `@kimino/worker-driver-codex` | Stateful thread management, live approval relay, diff inspection |
| **Claude Code (`cc`) Driver** (`@anthropic-ai/claude-agent-sdk` + `canUseTool` hook) | 🟢 MVP | `@kimino/worker-driver-cc` | Native TS SDK integration with interactive tool/question suspension |
| Pluggable Per-Project Supervision Policies (`Strict-Relay`, `Direct-Edit`, `Full-Autopilot`) | 🔵 Phase 2 | `@kimino/worker-supervisor` | Fine-grained trust profiles per repository |
| Multi-Model Cross-Review Pipeline (e.g., `cc` implements -> `codex review` audits before notifying user) | 🔵 Phase 2 | `@kimino/worker-supervisor` | Optional automated verification gate before Touch-2 user notification |

---

## 8. AI & Multimodal Engines (M4 Apple Silicon Optimized)

| Capability | Phase | Plugin / Package | Notes |
| :--- | :---: | :--- | :--- |
| 3-Slot Cloud LLM Router (`chat`, `fast`, `dream`) on `@mariozechner/pi-ai` | 🟢 MVP | `@kimino/ai` | Supports Anthropic, Google Gemini, OpenAI, DeepSeek, and OpenAI-compatible gateways |
| **Local M4 Offline Vector Embedding** + Cloud API Fallback | 🟢 MVP | `@kimino/ai` | Multilingual local ONNX/CoreML embedding (`bge-m3` / `multilingual-e5`) for zero-cost full-vault indexing |
| **Local M4 Offline Voice-to-Text (STT)** (`ffmpeg` + `whisper.cpp`) + Cloud API Fallback | 🟢 MVP | `@kimino/ai` | Fast local transcription of WeChat/Feishu/TG voice messages |
| Persona Voice Replies (TTS) for casual/companion IM voice notes | 🟣 Phase 3 | `@kimino/ai-tts` | Optional GPT-SoVITS / Fish Speech / Cloud TTS plugin |
| Local Offline Fallback LLM (`MLX` / `Ollama`) for internet-outage degraded mode | 🟣 Phase 3 | `@kimino/ai-local-llm` | Basic local Todo/Calendar querying even if home internet drops |
