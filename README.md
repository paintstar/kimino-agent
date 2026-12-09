# `kimino-agent` — Local-First Personal AI Butler & Coding Chief-of-Staff

**English** | [简体中文](./README.zh-CN.md)

Local-first, always-on personal AI butler and digital chief-of-staff powered by the **`Cordis`** microkernel and **`@mariozechner/pi-ai`**.

`kimino-agent` features a **Customizable Soul & Dual-Form Avatar Presence** engine (`templates/vault/soul/SOUL.md` — binding any local custom reaction sticker pack via `portraitDir` and pixel desktop-avatar state pack via `pixelAvatarDir`), managing your **persona & evolving memory, multi-channel IM presence (Feishu, Telegram, WeChat Official QR, QQ Official Bot), personal knowledge vault (`Markdown + SQLite FTS5 & sqlite-vec`), todos, IMAP email & CalDAV calendars, and ACG/recurring subscriptions**, while delegating heavy engineering tasks to **`agy` (Antigravity)**, **`codex`**, and **`cc` (Claude Code)** inside isolated `git worktree` sandboxes.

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

# 3. Configure API keys in ~/.kimino/.env and customize ~/.kimino/config.yaml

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
