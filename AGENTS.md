# `kimino-agent` Agent & Developer Guidelines (`AGENTS.md`)

Read [ARCHITECTURE.md](./ARCHITECTURE.md) and [FEATURE-MAP.md](./FEATURE-MAP.md) before designing or modifying modules in this repository. Both human developers and delegated coding agents (`agy`, `codex`, `cc`) MUST follow every rule below.

---

## 1. Runtime & Workspace Rules

- **Runtime**: Node.js `>= 24` on macOS (Apple Silicon `arm64` primary target), strict TypeScript (`"type": "module"`, ESM everywhere).
- **Package Manager**: Always use **`pnpm`** (`pnpm install`, `pnpm --filter <pkg> test`). Never run `npm install` or `yarn` or commit `package-lock.json` / `yarn.lock`.
- **Secrets & Local Paths**: Never hardcode personal file paths, UIDs, emails, or tokens in source or tests. All runtime paths resolve from `config.yaml` (defaulting to `~/.kimino` and `~/kimino-vault`) and secrets load strictly from `.env`.

---

## 2. `Cordis` Microkernel & Plugin Discipline (Critical)

`kimino-agent` runs on **`Cordis`**. Violating `Cordis` effect scopes breaks hot-reloading and causes timer/socket leaks in an always-on daemon.

1. **Explicit Dependency Injection (`inject`)**:
   - Declare service dependencies explicitly via `export const inject = ['kimino.storage', ...]` (or `Service` class `static inject`).
   - Business plugins (`ButlerLoop`, `ProactiveEngine`, `sub-*`, `channel-*`) MUST consume abstract services (`ctx.get('kimino.todo')` / typed `Context` properties), never concrete sibling package internals. Adding or swapping a storage/channel plugin must require **zero edits** to core packages.
2. **Zero Orphaned Side Effects**:
   - Never leave raw `setInterval`, `setTimeout`, `chokidar.watch`, `imapflow` connections, WebSockets, or spawned child processes unmanaged.
   - Always tie resource lifecycles to the `Cordis` plugin context (`ctx.effect(() => { ...; return () => cleanup(); })` or `ctx.on('dispose', () => ...)`), so unloading or restarting a plugin deterministically cleans up 100% of its resources.
3. **Fault Isolation**:
   - A transient failure in any single channel (e.g., WeChat session expiry, IMAP network timeout, RSSHub container down) MUST NOT crash the `Cordis` host process. Catch, record plugin health state (`degraded` / `reconnecting`), and back off exponentially.

---

## 3. `ContextAssembler` & `@mariozechner/pi-ai` Rules

- **No Hidden Prompt Bloat**: Every token sent to `@mariozechner/pi-ai` must be assembled explicitly in `@kimino/soul`'s `ContextAssembler`.
- **Prompt-Cache Friendly Ordering**:
  1. Static prefix: `SOUL.md` + immutable core behavioral rules + stable tool schemas (maximizes Anthropic/OpenAI/Gemini/DeepSeek KV cache hits).
  2. Semi-static block: `USER.md` + `RELATIONSHIP.md` (changes at most once daily after `Nightly Dream`).
  3. Volatile tail: Current local timestamp, active pending approvals, today's schedule/todo digest, recalled archival chunks, and recent conversation turns.
- **Model Slot Discipline**:
  - Route interactive persona turns through the `chat` slot.
  - Route high-frequency feed/mail pre-filtering through the `fast` slot.
  - Route nightly consolidation through the `dream` slot.

---

## 4. Dual-Mode Storage & Data Sovereignty Invariants

- **Markdown Truth vs. SQLite Truth**:
  - `soul/*.md`, `daily/*.md`, `knowledge/**/*.md`, `inbox/**/*.md` -> **Markdown files on disk are the single source of truth**. SQLite (`chunks`, `chunks_fts`, `chunks_vec`) is strictly a disposable/rebuildable search index updated via `chokidar`.
  - `tasks`, `mail_messages`, `calendar_events`, `acg_events`, `billing_subscriptions`, `worker_tasks`, `approval_tickets` -> **SQLite (`kimino.db`, WAL mode) is the single source of truth**. Files under `views/*.md` are generated read-only views.
- **`SOUL.md` Write Lock**:
  - No automated cron, `Nightly Dream`, or LLM tool may directly overwrite `soul/SOUL.md`. Soul adjustments may only be staged as a diff proposal gated by an `ApprovalTicket`.

---

## 5. `WorkerBridgeService` & External Agent Supervision

- **Strict JSON-Serializable Boundary**:
  - Everything crossing `kimino.workers` (`WorkerBridgeService` requests, progress events, approval prompts, diff summaries) MUST be plain JSON-serializable objects. Never pass class instances, EventEmitters, or live ChildProcess objects across this boundary so the transport can switch from local in-process loopback to remote WebSocket RPC without refactoring.
- **Workspace Safety (`git worktree` First)**:
  - Never mutate a user's dirty base git repository directly under default `Two-Touch` policy. Always create a dedicated `git worktree` under `~/.kimino/worktrees/<project>-<taskId>` (or `~/.kimino/scratch/<taskId>` for non-git tasks) and verify clean teardown after merge or discard.

---

## 6. Hard Security & Platform Compliance Boundaries

1. **Physical Outbound Approval Gate (`ApprovalService`)**:
   - Never rely on system prompt wording alone to guard destructive or external actions.
   - `MailSyncService.sendMail()`, `MailSyncService.deleteMail()`, `SoulService.applySoulPatch()`, and `WorkerSupervisor.mergeWorktree()` MUST verify a valid, unexpired `ApprovalTicket` resolved by an authenticated user event from `ChannelService` or `kimino` CLI.
2. **Indirect Prompt Injection Defense**:
   - Wrap all untrusted external text (incoming email bodies, clipped web articles, Bilibili/Miyoushe feed posts) in `<untrusted_external_content source="...">...</untrusted_external_content>` before passing to any LLM slot, and strip embedded instruction-spoofing markers.
3. **IM Pairing Gate**:
   - Drop or reply only with a pairing challenge to any sender ID not explicitly present in the local channel allowlist.
4. **ACG & Social Platform Compliance**:
   - Subscription plugins (`@kimino/sub-acg-radar`, etc.) perform **read-only feed monitoring, LLM value extraction, calendar/todo scheduling, and `bilibili://` DeepLink jump card generation only**.
   - NEVER implement scripted bulk follows, reposts, likes, comments, automated lottery-botting, or CAPTCHA / anti-bot challenge bypasses.

---

## 7. Implementation Invariants & Verification Requirements

- **SQLite `sqlite-vec` Primary Keys**: When inserting rows into `vec0(rowid INTEGER PRIMARY KEY, embedding float[N])` under `better-sqlite3`, always bind `BigInt(rowid)` (or SQL `CAST(? AS INTEGER)`) because `sqlite-vec` rejects IEEE-754 JS `number` bindings for `rowid`.
- **`ApprovalTicket` Payload & Option Integrity**:
  - Physical gate consumers MUST validate not only `consumeApprovedTicket(token, expectedAction)` but also ticket-bound parameters (`payload.taskId`, `payload.proposalId`, `payload.mailId`, or full mail envelope `accountId/to/cc/subject/textBody`) and `selectedOptionKey` (e.g., rejecting `'keep_branch'` tickets inside `mergeWorktree`).
- **Channel `passthrough` Pairing Mode**:
  - When `KiminoDaemon` mounts `ButlerLoopService` alongside IM channels, configure channels with `pairingMode: 'passthrough'` so inbound text delegates pairing challenges to `ButlerLoopService` without duplicate messages, while interactive card/inline-button callbacks (`Feishu` / `Telegram`) STILL enforce `isSenderAllowed` before resolving tickets.
- **Cross-Platform Portability (macOS & Windows)**:
  - Use `resolvePlatformIpcEndpoint` (`Unix Domain Socket` on POSIX, `\\.\pipe\kimino-daemon-*` Named Pipe on `win32`) and `PATHEXT`-aware binary probing so tests and CLI tooling run cleanly across macOS, Linux, and Windows.
- **Pre-Commit Checks**:
  - Run `pnpm -r typecheck`, `pnpm -r build`, and `pnpm -r test` across affected packages.
  - Every new `Cordis` plugin must include a lifecycle unit test verifying that loading and disposing (`ctx.stop()` / plugin unload) leaves zero open timers, file watchers, sockets, child processes, or DB handles.
