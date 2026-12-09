# `kimino-agent` — Local-First Personal AI Butler & Coding Chief-of-Staff

[简体中文](./README.md) | **English**

Local-first, always-on personal AI butler and digital chief-of-staff powered by the **`Cordis`** microkernel and **`@mariozechner/pi-ai`**.

`kimino-agent` manages your **customizable persona (`Soul`) & evolving memory, multi-channel IM presence (Feishu, Telegram, WeChat Official QR, QQ Official Bot), personal knowledge vault (`Markdown + SQLite FTS5 & sqlite-vec`), todos, IMAP email & CalDAV calendars, and ACG/content/billing subscriptions**, while delegating heavy engineering tasks to **`agy` (Antigravity)**, **`codex`**, and **`cc` (Claude Code)** inside isolated `git worktree` sandboxes.

---

## Key Highlights

- **Customizable Dual-Form Soul Engine**:
  - Write-locked `SOUL.md` (mutations require one-time signed `ApprovalTicket` verification to prevent persona drift), paired with nightly `Nightly Dream` consolidation updating `RELATIONSHIP.md`.
  - Mount any custom local reaction sticker pack (`portraitDir`) and 5-state pixel avatar pack (`pixelAvatarDir`), governed by `AttentionGate` quiet hours, unanswered backoff, and `DigestQueue` briefing batching.
- **Composable `Cordis` Microkernel**:
  - All 16 core modules (AI router, dual-mode storage, Soul engine, 4 IM channels, mail/calendar syncers, 3 subscription analyzers, and external Worker supervisor + 3 drivers) use explicit DI and deterministically dispose timers, watchers, sockets, and DB handles on unload.
- **Dual-Mode Local-First Data Sovereignty (`Markdown + SQLite`)**:
  - Markdown files on disk are the single source of truth for notes, profile, and daily journals (Obsidian-compatible, reactively indexed via `chokidar` into `FTS5` + `sqlite-vec` RRF hybrid search);
  - SQLite (`WAL` mode) is the single source of truth for tasks, calendar events, mail metadata, subscriptions, and worker sessions, automatically rendering read-only `views/*.md` dashboards.
- **Two-Touch Heavy Coding Agent Supervision**:
  - Native structured drivers for `agy` (`agy acp` / `stream-json` / `ConversationService`), `codex` (`codex app-server` JSON-RPC / `codex exec`), and `cc` (`@anthropic-ai/claude-agent-sdk` / `stream-json`).
  - Read-only plan confirmation -> isolated `git worktree` execution -> diff review & one-tap merge without polluting dirty local branches.
- **Physical Code-Level Security Gates**:
  - Wraps untrusted external content in `<untrusted_external_content>` with tag-escape sanitization;
  - Outbound email sending/deletion, `SOUL.md` patching, and worktree merging enforce verified user `ApprovalTicket` tokens in TypeScript code.

---

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Six-layer `Cordis` microkernel blueprint, service contracts, dual-mode storage schema, and state machines
- [FEATURE-MAP.md](./FEATURE-MAP.md) — Phase 1 MVP deliverables vs. Phase 2/3 pluggable extensions (dual-track real-account IMs, Web UI, third-party sync bridges)
- [AGENTS.md](./AGENTS.md) — Engineering conventions, `Cordis` lifecycle discipline, and physical security invariants

---

## Quick Start (macOS & Windows)

> **Prerequisites**: Node.js `>= 24`, `pnpm`, `git` (optional: `ffmpeg` for voice message transcription; `agy` / `codex` / `claude` CLIs for external coding task delegation; Docker for local private `RSSHub`).

```bash
# 1. Install dependencies & build all 18 workspace packages
pnpm install
pnpm build

# 2. Initialize ~/.kimino (config.yaml + .env) and ~/kimino-vault (customizable SOUL.md seeds)
pnpm kimino init

# 3. Configure API keys in ~/.kimino/.env and customize ~/.kimino/config.yaml & ~/kimino-vault/soul/SOUL.md

# 4. Run environment, SQLite (WAL + FTS5 + sqlite-vec), and Soul write-lock diagnostics
pnpm kimino doctor

# 5. Chat directly with your Soul in terminal REPL
pnpm kimino chat

# 6. Pair official WeChat personal assistant via terminal QR code or start the daemon
pnpm kimino login weixin
pnpm kimino start
```

### Platform Notes
- **macOS**: Supports one-command background daemon registration via `pnpm kimino service install` (`launchd`), and local Unix Domain Socket control (`~/.kimino/daemon.sock`).
- **Windows**: Automatically adapts local daemon IPC to Windows Named Pipes (`\\.\pipe\kimino-daemon-*`), resolves `PATHEXT` (`.exe`/`.cmd`) for external CLIs (`agy`, `codex`, `claude`, `git`, `ffmpeg`), and builds `better-sqlite3` + `sqlite-vec` natively on x64/arm64 Windows (`pnpm kimino start --foreground` / PM2 / Task Scheduler).

---

## Development & Verification

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm clean
```
