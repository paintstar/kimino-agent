# `kimino-agent` System Architecture (`ARCHITECTURE.md`)

> **Positioning**: A local-first, always-on personal AI butler and digital chief-of-staff running on Apple Silicon (`M4 Mac mini`). `kimino-agent` owns **persona (`Soul`), memory, multi-channel IM presence, personal information management (PIM: knowledge vault, todos, mail, calendar, ACG & recurring subscriptions), and proactive human interaction**, while delegating heavy engineering and deep multi-step problem-solving to specialized external coding agents (**`agy` / Antigravity**, **`codex`**, **`cc` / Claude Code**).

---

## 1. Architectural Principles

1. **Chief-of-Staff Fast/Slow Split**:
   - **Fast System (`kimino-agent` Core)**: Maintains a lean, deterministic context window (< 2,500 permanent baseline tokens), responds in seconds across IM channels, manages structured personal data, and enforces attention/safety boundaries.
   - **Slow System (External Heavy Workers)**: Codebase exploration, multi-file refactoring, complex script synthesis, and deep technical investigations are delegated out-of-process to `agy`, `codex`, or `cc` under stateful supervision.
2. **Everything is a `Cordis` Plugin**:
   - Built on the **`Cordis`** microkernel (spatiotemporal composability & deterministic effect disposal). Every IM channel, storage provider, mail/calendar syncer, subscription radar, model adapter, and external worker driver is an isolated plugin declaring explicit `inject` dependencies. Unloading or hot-reloading a plugin automatically disposes of its timers, file watchers, sockets, and DB listeners.
3. **Explicit Context Pipeline (Zero Hidden Magic)**:
   - Inspired by `pi-agent`, no framework middleware silently mutates prompts. Every LLM turn passes through an explicit `ContextAssembler` so `SOUL.md` persona stability and prompt-cache prefix hit rates remain high.
4. **Dual-Mode Local-First Data Ownership**:
   - **Human Knowledge & Soul -> Markdown as Source of Truth** (Obsidian-compatible Vault directory; SQLite acts solely as a reactive `FTS5 + sqlite-vec` shadow search index).
   - **High-Frequency Transactional State -> SQLite as Source of Truth** (`tasks`, `calendar_events`, `mail_metadata`, `acg_events`, `billing_subscriptions`, `worker_sessions`, `pending_approvals`), with automatic one-way rendering to Markdown summary views (`views/TODO.md`, `views/SUBSCRIPTIONS.md`).
5. **Network-Ready Worker Boundary (`WorkerBridgeService`)**:
   - Even though MVP runs All-in-One on the local Mac mini (`launchd`), communication between the Butler Core and external Worker execution (`agy`/`codex`/`cc` + `git worktree` operations) strictly crosses a **pure JSON-serializable RPC boundary**. This allows future seamless expansion to remote worker nodes (e.g., a portable MacBook over WebSocket/Tailscale) without rewriting business plugins.
6. **Code-Enforced Safety Gates (Never Prompt-Only Security)**:
   - Sensitive side effects (sending external emails, deleting remote data, mutating `SOUL.md`, running out-of-sandbox commands, or merging worker branches) are physically gated in TypeScript via signed `ApprovalTicket` tokens verified by `ApprovalService`.

---

## 2. System Topology

```mermaid
flowchart TD
    subgraph Channels["Omni-Channel & Console Plugins (Agent-Native ChannelService & WebUI)"]
        WEBUI["plugin-webui (Local HTTP/SSE Console + WebChat + SVG QR + Zero-Restart Secrets)"]
        FS["plugin-channel-feishu (Lark WS + Streaming/Approval Cards)"]
        TG["plugin-channel-telegram (grammY + Inline Keyboards)"]
        WX["plugin-channel-weixin-official (QR Pairing Long-Poll)"]
        QQ["plugin-channel-qq-official (Official QQ Bot WS)"]
        CLI_IN["packages/cli (kimino web / start / chat / doctor / tasks)"]
    end

    subgraph Kernel["Cordis Microkernel Host (Node 24 + pnpm)"]
        BUS["Inbound Router & Pairing Auth Gate"]
        ATTN["AttentionGateService (Quiet Hours / Backoff / Digest Queue)"]
        APPROVAL["ApprovalService (Signed Action Tickets & Card Callbacks)"]
        BUTLER["ButlerLoopService (Explicit ContextAssembler + Tool Loop)"]
        PULSE["ProactiveEngine (Croner + Event Triggers + Nightly Dream)"]
    end

    subgraph AI["AI & Multimodal Providers (@mariozechner/pi-ai + Local M4)"]
        LLM["LLMRouterService (Slots: chat / fast / dream)"]
        EMB["EmbeddingService (Local M4 ONNX/CoreML + Cloud Fallback)"]
        STT["SpeechService (ffmpeg + Local whisper.cpp + Cloud Fallback)"]
    end

    subgraph Storage["Pluggable Storage & PIM Services"]
        SOUL["SoulService (SOUL.md Lock + RELATIONSHIP.md + STATE.json)"]
        VAULT["Knowledge & MemoryService (Markdown Vault + SQLite FTS5 & sqlite-vec)"]
        TODO["TodoService (SQLite State Machine -> views/TODO.md)"]
        MAIL["MailSyncService (imapflow IDLE + Hard Outbound Approval Lock)"]
        CAL["CalendarSyncService (tsdav CalDAV + Conflict Detector)"]
    end

    subgraph Subs["Subscription Intelligence Plugins"]
        ACG["plugin-sub-acg-radar (Bilibili / Miyoushe / Docker RSSHub -> Codes, Concerts, Curated Draws)"]
        FEEDS["plugin-sub-feeds (2-Stage Funnel RSS & Newsletter Digest)"]
        BILL["plugin-sub-billing (Invoice Extractor & Pre-Renewal Alert)"]
    end

    subgraph WorkerPlane["WorkerBridgeService (JSON-Serializable Node Boundary)"]
        SUP["WorkerSupervisor (Project Registry + Two-Touch State Machine + git worktree)"]
        D_AGY["driver-agy (agy acp / stream-json / ConversationService)"]
        D_CDX["driver-codex (codex app-server JSON-RPC / codex exec)"]
        D_CC["driver-cc (@anthropic-ai/claude-agent-sdk / stream-json)"]
    end

    Channels <--> BUS
    BUS --> STT
    BUS --> APPROVAL
    BUS --> BUTLER
    PULSE --> BUTLER
    BUTLER --> ATTN
    ATTN --> Channels

    BUTLER <--> LLM
    VAULT <--> EMB

    BUTLER <--> SOUL
    BUTLER <--> VAULT
    BUTLER <--> TODO
    BUTLER <--> MAIL
    BUTLER <--> CAL

    MAIL --> BILL
    MAIL --> FEEDS
    ACG --> PULSE
    ACG --> CAL
    ACG --> TODO
    FEEDS --> PULSE
    BILL --> PULSE

    BUTLER <--> SUP
    SUP <--> APPROVAL
    SUP --> PULSE
    SUP <--> D_AGY
    SUP <--> D_CDX
    SUP <--> D_CC
```

---

## 3. Monorepo Structure (`pnpm` Workspace)

```text
kimino-agent/
├── ARCHITECTURE.md
├── FEATURE-MAP.md
├── AGENTS.md
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── config.example.yaml
├── templates/
│   └── vault/soul/                 # Default customizable SOUL.md, USER.md & RELATIONSHIP.md seed templates
├── docker/
│   └── rsshub/                     # Optional local Docker Compose for private RSSHub (Bilibili/KuroBBS/Miyoushe feeds)
└── packages/
    ├── core/                       # Cordis runtime host, typed Service declarations, config & schema validation,ApprovalService, AttentionGate
    ├── ai/                         # @mariozechner/pi-ai multi-slot router (chat/fast/dream), local M4 EmbeddingService & SpeechService
    ├── storage-local/              # Default KnowledgeService, MemoryService, TodoService (Markdown Vault + better-sqlite3 + FTS5 + sqlite-vec)
    ├── soul/                       # SoulService, ContextAssembler, ProactiveEngine, Nightly Dream consolidator
    ├── plugin-webui/               # Local HTTP + SSE Web Console (127.0.0.1:3210), 4-layer localhost security, zero-restart .env vault, SVG QR & WebChat
    ├── cli/                        # `kimino` CLI (`kimino web --open`, daemon start/stop, launchd installer, terminal QR login, status, logs, doctor, tasks)
    ├── channels/
    │   ├── channel-feishu/         # @larksuiteoapi/node-sdk WebSocket mode + interactive approval cards
    │   ├── channel-telegram/       # grammY + inline keyboard callbacks + streaming message edits
    │   ├── channel-weixin-official/# Official WeChat personal assistant QR long-poll channel + numeric reply approval mapper
    │   └── channel-qq-official/    # Official QQ Open Platform sandbox bot WebSocket adapter
    ├── pim/
    │   ├── pim-mail-imap/          # imapflow IDLE real-time listener, mailparser, draft writer, code-level outbound gate
    │   └── pim-cal-caldav/         # tsdav bidirectional sync, timezone normalization, schedule conflict detector
    ├── subscriptions/
    │   ├── sub-acg-radar/          # Genshin / ZZZ / HSR official feed monitor, redemption code catcher, ticket calendar sync, DeepLink lottery curator
    │   ├── sub-feeds/              # Generic RSS/Atom + email newsletter 2-stage funnel summarizer
    │   └── sub-billing/            # SaaS/membership recurring billing tracker & pre-renewal warning engine
    └── workers/
        ├── worker-supervisor/      # JSON-serializable WorkerBridgeService, PROJECTS.yaml registry, git worktree manager, Two-Touch state machine
        ├── worker-driver-agy/      # Antigravity driver (`agy acp` stdio / bidirectional `stream-json` / local Connect HTTP)
        ├── worker-driver-codex/    # OpenAI Codex driver (`codex app-server` JSON-RPC 2.0 + `codex exec --json`)
        └── worker-driver-cc/       # Claude Code driver (`@anthropic-ai/claude-agent-sdk` with `canUseTool` relay)
```

---

## 4. Core Subsystem Specifications

### 4.1 `Cordis` Service Contracts (Swappable Interfaces)

All business domains register standard `Cordis` services on `Context` so implementations can be hot-swapped or overlaid without touching `ButlerLoopService`:

| Service Token | Responsibility | MVP Default Provider |
| :--- | :--- | :--- |
| `kimino.llm` | 3-slot (`chat`, `fast`, `dream`) unified streaming & tool-calling inference via `@mariozechner/pi-ai` | `@kimino/ai` |
| `kimino.embedding` | Text -> Float32 vector generation (batch & single) | `@kimino/ai` (Local ONNX/CoreML -> Cloud API fallback) |
| `kimino.speech` | Audio transcoding (`ffmpeg`) + Speech-to-Text (`whisper.cpp` / Cloud STT) | `@kimino/ai` |
| `kimino.channels` | Unified multi-IM registry, channel health, outbound routing, streaming & approval card rendering | `@kimino/core` + `channel-*` plugins |
| `kimino.approval` | Cryptographically random one-time `ApprovalTicket` creation, expiration, IM callback resolution | `@kimino/core` |
| `kimino.attention` | Proactive disturbance scoring, quiet hours, unanswered backoff, `DigestQueue` batching | `@kimino/soul` |
| `kimino.soul` | Reads `SOUL.md` (customizable persona, write-locked), manages reaction sticker & pixel-avatar state metadata, updates `RELATIONSHIP.md` & `STATE.json`, schedules `Nightly Dream` | `@kimino/soul` |
| `kimino.knowledge` | URL/PDF/text clipping to Markdown Vault, `chokidar` incremental indexing, hybrid RRF search | `@kimino/storage-local` |
| `kimino.memory` | Tier-1 core context snapshot, Tier-2 daily episodic Markdown append, Tier-3 hybrid archival recall | `@kimino/storage-local` |
| `kimino.todo` | Task CRUD, due reminders, snooze, recurring rules, `views/TODO.md` exporter | `@kimino/storage-local` |
| `kimino.mail` | Multi-account inbox sync, action/invoice/newsletter classification, safe draft creation | `@kimino/pim-mail-imap` |
| `kimino.calendar` | Multi-calendar event sync, free/busy conflict check, event creation | `@kimino/pim-cal-caldav` |
| `kimino.workers` | Serializable `WorkerBridgeService`: project resolution, `git worktree` isolation, Two-Touch orchestration | `@kimino/worker-supervisor` |
| `kimino.webui` | Local-only HTTP + SSE console (`127.0.0.1:3210`), 4-layer localhost security gate, zero-restart `.env` & `config.yaml` hot-reload, WebChat & local SVG QR login | `@kimino/plugin-webui` |

---

### 4.2 Local File System & SQLite Data Layout

#### A. Human-Readable Vault (`~/kimino-vault/`, configurable & Obsidian-ready)
```text
~/kimino-vault/
├── soul/
│   ├── SOUL.md                 # Core identity, tone, speech habits, hard boundaries (Write-locked; proposal-only edits)
│   ├── USER.md                 # Curated user profile, preferences, gaming UIDs/interests, key contacts
│   └── RELATIONSHIP.md         # Evolving shared rapport, inside jokes, current life/work focus (Updated by Nightly Dream)
├── daily/
│   └── 2026-12-09.md           # Chronological cross-channel episodic log & daily dream reflection
├── inbox/                      # Quick unstructured drops from WeChat/Feishu/TG awaiting archival tagging
├── knowledge/                  # Clean Markdown notes & web clippings with YAML frontmatter (tags, source_url, summary)
└── views/                      # Auto-generated read-only Markdown dashboards rendered from SQLite
    ├── TODO.md
    ├── SUBSCRIPTIONS.md
    └── ACG-RADAR.md
```

#### B. Runtime State Directory (`~/.kimino/`)
```text
~/.kimino/
├── config.yaml                 # Non-secret plugin & slot configuration
├── .env                        # API keys, IMAP app passwords, bot tokens (chmod 600)
├── kimino.db                   # Single-file SQLite (WAL mode) with FTS5 + sqlite-vec extension
├── state.json                  # Fast runtime state (chattiness tier 0..3, last active channel, backoff counters)
├── sessions/                   # Channel pairing tokens & WeChat QR session credentials
├── models/                     # Local embedding & whisper.cpp weights
├── scratch/                    # Isolated execution folders for non-git ad-hoc worker tasks
└── worktrees/                  # Managed `git worktree` checkouts per delegated coding task (`<project>-<taskId>`)
```

#### C. Core SQLite Tables (`kimino.db`)
- `chunks` + `chunks_fts` (`FTS5`) + `chunks_vec` (`sqlite-vec`): Content-hash-deduplicated Markdown chunks indexed incrementally on file change; queried via **Reciprocal Rank Fusion (RRF)** combining BM25 keyword precision with semantic cosine similarity.
- `tasks`: `id`, `title`, `notes`, `status` (`todo|doing|done|cancelled`), `priority` (`P0..P3`), `due_at`, `remind_at`, `snooze_until`, `recurrence_rule`, `source_type` (`im|mail|acg|worker`), `source_ref`.
- `mail_messages`: `id`, `account_id`, `uid`, `message_id`, `from_addr`, `subject`, `received_at`, `category` (`urgent|action|invoice|newsletter|noise`), `summary`, `processed_flags`.
- `calendar_events`: `id`, `provider_id`, `remote_uid`, `etag`, `title`, `start_at`, `end_at`, `location`, `source_tag`, `raw_ics`.
- `acg_events`: `id`, `game` (`wuthering_waves|genshin|zzz|hsr|other`), `event_type` (`livestream|redemption_code|concert_ticket|web_event|curated_lottery`), `title`, `codes_json`, `deadline_at`, `deeplink_url`, `notified_at`, `dedup_key`.
- `billing_subscriptions`: `id`, `service_name`, `amount`, `currency`, `cycle` (`monthly|quarterly|yearly`), `next_billing_at`, `alert_days_before`, `status`, `last_invoice_mail_id`.
- `worker_tasks`: `id`, `project_id`, `driver` (`agy|codex|cc`), `state` (`planning|awaiting_plan_approval|running|awaiting_user_input|awaiting_merge|completed|failed|cancelled`), `base_repo_path`, `worktree_path`, `branch_name`, `remote_session_id`, `plan_summary`, `diff_summary`.
- `approval_tickets`: `token`, `action_type` (`mail_send|soul_edit|worker_plan|worker_high_risk|worker_merge`), `payload_json`, `status`, `expires_at`, `resolved_by_channel`.

---

### 4.3 Customizable Soul & Dual-Form Avatar Presence, Proactive Pulse & `AttentionGate`

`kimino-agent` provides a **Customizable Soul & Dual-Form Avatar Presence** engine (`templates/vault/soul/SOUL.md`, default codename `Kimino`), allowing users to craft any custom persona and bind dual visual manifestations via configurable local asset directories in `config.yaml` (`soul.assets.portraitDir` & `soul.assets.pixelAvatarDir`):
- **Portrait Sticker Form (IM Reaction & Selfie Presence)**: Maps emotion tags (`ack_peace`, `question_chin`, `protest_pout`, `happy_clap`, `gentle_goodnight`, `animated_cheer`) to user-configured local portrait/sticker assets (`portraitDir`) when replying on Feishu, Telegram, WeChat, or QQ.
- **Pixel Avatar Form (5-State Runtime Presence Machine)**: Exposes live runtime states (`idle_gaze`, `thinking_question`, `singing_sunglasses`, `jumping_celebrate`, `protest_alert`) driven by daemon activity—rendered as status badges in CLI/IM cards and driving the live `pet.json` + 16-direction `spritesheet.webp` widget (`pixelAvatarDir`) in the local Web Console (`@kimino/plugin-webui`).

To prevent proactive outreach from feeling robotic or intrusive, all non-reply messages must pass through **`AttentionGateService`**:

1. **Chattiness Dial (`0..3`, switchable anytime via chat)**:
   - `0 (DND)`: Absolute silence unless user initiates.
   - `1 (Strict Butler)`: Only `P0` hard deadlines (calendar start in 15m, concert ticket sale in 15m, expiring redemption codes, blocked `agy/codex/cc` task).
   - `2 (Balanced Partner - Default)`: `P0/P1` operational alerts + Morning/Evening briefings + curated high-signal interest shares (e.g., new ZZZ / HSR character drip marketing or PV commentary in persona voice).
   - `3 (Lively Companion)`: More frequent casual check-ins and commentary during active daytime windows.
2. **Anti-Annoyance Rules**:
   - **Quiet Hours** (e.g., `00:30 - 08:30` local time, dynamically adaptable to recent activity): Non-`P0` notifications enter `DigestQueue` for the morning briefing.
   - **Unanswered Exponential Backoff**: If `kimino-agent` sent 2 proactive casual/P2 messages with zero user reply across all IMs, casual outreach automatically pauses until the user speaks next.
   - **Active Channel Affinity**: Proactive messages route to whichever IM channel the user interacted with most recently (falling back to Feishu/WeChat by urgency tier).

---

### 4.4 ACG Official Intelligence Radar (`plugin-sub-acg-radar`)

Designed specifically for **Wuthering Waves (鸣潮)**, **Genshin Impact (原神)**, **Zenless Zone Zero (绝区零)**, **Honkai: Star Rail (崩坏：星穹铁道)**, and extensible game official accounts:

1. **Data Sources**:
   - Official Bilibili dynamic streams, KuroBBS (库洛街区), & Miyoushe (米游社) official announcement feeds (fetched cleanly via local Docker `RSSHub` or direct lightweight public read APIs with polite polling intervals).
2. **Two-Stage Cost-Controlled Funnel**:
   - **Stage 1 (Rule + `fast` LLM Slot)**: Filters out routine wallpapers/fan-art reposts using title + first 300 chars at negligible token cost.
   - **Stage 2 (`chat` LLM Structured Extraction)**: Parses high-value announcements into typed actions:
     - **Special Program & Redemption Codes (`livestream` / `redemption_code`)**: Immediately extracts the three 300-currency codes (Astrites 星声 / Primogems 原石 / Polychromes 菲林 / Stellar Jades 星琼), pushes a copy-friendly message in your configured Soul's voice to IM (`P0`), and creates an expiring `Todo` due 2 hours before expiration next day if unacknowledged.
     - **Concerts / FES / Limited Merch Sales (`concert_ticket`)**: Extracts exact reservation & ticket-drop timestamps, auto-inserts events into `CalendarSyncService` (`CalDAV`), and schedules T-15m high-priority alerts.
     - **High-Value Official Lottery Curation (`curated_lottery`)**: Filters out low-value filler giveaways, surfaces high-tier official draws (concert tickets, figures, monthly passes), and attaches a **`bilibili://opus/<id>` / `bilibili://space/<uid>` mobile DeepLink** so the user taps once to repost manually in 2 seconds—preserving 100% genuine account lottery weight.
   - **Compliance Boundary**: Strictly read-only monitoring and DeepLink assisted jumping. Automated bulk follow/repost/comment scripts or CAPTCHA bypasses are prohibited by design.

---

### 4.5 External Heavy Worker Orchestration (`agy` / `codex` / `cc`)

```mermaid
stateDiagram-v2
    [*] --> Planning: User delegates project task
    Planning --> AwaitingPlanApproval: Read-only scan produces concise plan
    Planning --> RunningInWorktree: Fast-track enabled for small/scratch task
    AwaitingPlanApproval --> RunningInWorktree: User approves ("开干" / Button [Approve])
    AwaitingPlanApproval --> Planning: User requests plan adjustment
    AwaitingPlanApproval --> Cancelled: User cancels

    RunningInWorktree --> AwaitingUserInput: Worker emits ask_question or out-of-sandbox high-risk op
    AwaitingUserInput --> RunningInWorktree: User replies via Feishu/TG button or WeChat/QQ number
    RunningInWorktree --> AwaitingMergeDecision: Execution completes + automated checks run
    RunningInWorktree --> Failed: Unrecoverable process/budget error

    AwaitingMergeDecision --> Completed: [Merge to base branch] or [Keep branch for IDE review]
    AwaitingMergeDecision --> RunningInWorktree: [Revise] with follow-up feedback
    AwaitingMergeDecision --> Cancelled: [Discard worktree]
```

#### Driver Protocol Mapping

| Target Agent | Primary Bidirectional Protocol | One-Shot / Secondary Protocol | Key Capabilities Used |
| :--- | :--- | :--- | :--- |
| **`agy` (Antigravity)** | `agy acp` (ACP JSON-RPC over `stdio`) or `agy -p --input-format stream-json --output-format stream-json --resume <id>` | Local `ConversationService` (`Connect HTTP+JSON`) when Desktop IDE visibility is desired | Multi-turn session resume, mode selection (`plan` -> `accept-edits`), thought/tool delta streaming |
| **`codex` (OpenAI Codex)** | `codex app-server` (Stateful JSON-RPC 2.0) | `codex exec --json` (JSONL stream for bounded tasks / `codex review`) | Persistent threads (`thread/resume`), structured command/diff deltas, bidirectional approval hooks |
| **`cc` (Claude Code)** | `@anthropic-ai/claude-agent-sdk` (Native TypeScript SDK) | `claude -p --input-format stream-json --output-format stream-json` | Native `canUseTool` permission gate callback, `cwd` worktree binding, streaming subagent events |

#### Cross-Channel Approval Adaptation
- **Rich Channels (Feishu / Telegram)**: `ApprovalService` dispatches native interactive cards with `[✅ 批准执行]`, `[✏️ 补充要求]`, `[❌ 取消]` buttons; clicking updates the card state in-place.
- **Plain-Text Official Channels (WeChat Official QR / QQ Sandbox)**: `ApprovalService` assigns short numeric codes (`回复 1 批准 / 2 保留分支自查 / 3 取消`) bound to the active pending ticket for frictionless 1-character phone replies.

---

## 5. Security & Reliability Architecture

1. **IM Channel Pairing & Allowlist**:
   - Every IM channel enforces explicit user ID allowlisting. Any unknown sender receives a one-time pairing code (`kimino approve <channel> <code>` via local CLI) and zero access to tools or memory.
2. **Email Prompt Injection Isolation**:
   - External email bodies and web clippings are wrapped inside untrusted XML delimiters (`<untrusted_external_content>...</untrusted_external_content>`).
   - Even if an injection tricks the LLM into calling outbound mail tools, `MailSyncService` only exposes `createDraft()` freely; `sendMail()` and `deleteMail()` require a valid `ApprovalTicket` resolved directly by an authenticated IM button/reply event—never producible by the LLM itself.
3. **Process Supervision & Crash Recovery**:
   - Managed on macOS via `launchd` (`KeepAlive: true`).
   - SQLite runs in `WAL` mode; active `worker_tasks` persist their `remote_session_id` and `worktree_path` in SQLite so a daemon restart cleanly reconnects or summarizes interrupted sessions without orphaning git worktrees.
