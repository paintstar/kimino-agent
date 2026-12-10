import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type {
  AcgEventType,
  AcgGameId,
  ApprovalActionType,
  ApprovalPersistenceAdapter,
  ApprovalPromptOption,
  ApprovalTicketPersistenceRecord,
  ApprovalTicketStatus,
  BillingCycle,
  JsonObject,
  MailCategory,
  PriorityTier,
  TaskSourceType,
  TaskStatus,
  WorkerDriverId,
  WorkerSupervisionPolicy,
  WorkerTaskState,
} from '@kimino/core';

export const KIMINO_STORAGE_SERVICE = 'kimino.storage' as const;
export const SCHEMA_VERSION = '1' as const;
export const DEFAULT_EMBEDDING_DIMENSIONS = 1024;

export interface VaultDocumentRow {
  relative_path: string;
  file_hash: string;
  title: string;
  tags_json: string;
  source_url: string | null;
  summary: string | null;
  frontmatter_json: string;
  mtime_ms: number;
  indexed_at: string;
  embedded_dimensions: number | null;
}

export interface ChunkRow {
  rowid: number;
  chunk_id: string;
  relative_path: string;
  chunk_index: number;
  title: string;
  heading: string | null;
  content: string;
  content_hash: string;
  tags_json: string;
  source_url: string | null;
  start_line: number;
  end_line: number;
  has_vector: number;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  title: string;
  notes: string | null;
  status: TaskStatus;
  priority: PriorityTier;
  due_at: string | null;
  remind_at: string | null;
  snooze_until: string | null;
  recurrence_rule: string | null;
  source_type: TaskSourceType;
  source_ref: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface MailMessageRow {
  id: string;
  account_id: string;
  uid: number;
  message_id: string;
  folder: string;
  from_addr: string;
  to_addrs_json: string;
  cc_addrs_json: string;
  subject: string;
  received_at: string;
  category: MailCategory;
  summary: string | null;
  sanitized_body: string;
  processed_flags: string;
  created_at: string;
  updated_at: string;
}

export interface CalendarEventRow {
  id: string;
  provider_id: string;
  remote_uid: string | null;
  etag: string | null;
  title: string;
  start_at: string;
  end_at: string;
  location: string | null;
  description: string | null;
  source_tag: string | null;
  raw_ics: string | null;
  created_at: string;
  updated_at: string;
}

export interface AcgEventRow {
  id: string;
  game: AcgGameId;
  event_type: AcgEventType;
  title: string;
  codes_json: string;
  deadline_at: string | null;
  deeplink_url: string | null;
  notified_at: string | null;
  dedup_key: string;
  created_at: string;
  updated_at: string;
}

export interface BillingSubscriptionRow {
  id: string;
  service_name: string;
  amount: number;
  currency: string;
  cycle: BillingCycle;
  next_billing_at: string;
  alert_days_before: number;
  status: 'active' | 'paused' | 'cancelled';
  last_invoice_mail_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkerTaskRow {
  id: string;
  project_id: string | null;
  driver: WorkerDriverId;
  state: WorkerTaskState;
  policy: WorkerSupervisionPolicy;
  title: string;
  instruction: string;
  base_repo_path: string | null;
  worktree_path: string;
  branch_name: string | null;
  remote_session_id: string | null;
  plan_summary: string | null;
  diff_summary: string | null;
  pending_approval_token: string | null;
  pending_question: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalTicketRow {
  token: string;
  action_type: ApprovalActionType;
  summary: string;
  payload_json: string;
  options_json: string;
  status: ApprovalTicketStatus;
  bound_channel: string | null;
  bound_sender_id: string | null;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  resolved_by_channel: string | null;
  resolved_by_sender_id: string | null;
  selected_option_key: string | null;
  resolution_note: string | null;
  consumed_at: string | null;
}

export interface SqliteStoreOptions {
  /** Path to SQLite database file (or `':memory:'`). */
  dbPath: string;
  /** Initial vector dimension for `chunks_vec` (`config.embedding.dimensions`, default `1024`). */
  embeddingDimensions?: number;
  /**
   * When `true`, opens an existing SQLite database in strict read-only probe mode
   * (`{ readonly: true, fileMustExist: true }`), skipping write PRAGMAs, DDL migrations,
   * `storage_meta` writes, and `ensureVectorDimensions` (`chunks_vec` is never dropped).
   */
  readonly?: boolean;
}

/**
 * Converts a `Float32Array` view safely into a Node `Buffer` suitable for `sqlite-vec` parameters,
 * respecting non-zero `byteOffset` and `byteLength`.
 */
export function float32ToVecBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/**
 * Normalizes an integer `rowid` into a `BigInt` as strictly required by `sqlite-vec` `vec0`
 * under Node + `better-sqlite3`.
 */
export function toVecRowId(rowid: number | bigint): bigint {
  if (typeof rowid === 'bigint') {
    return rowid;
  }
  if (!Number.isInteger(rowid)) {
    throw new TypeError(`sqlite-vec rowid must be an integer, got ${rowid}`);
  }
  return BigInt(rowid);
}

/**
 * `SqliteStore` (`LocalDatabase`) — Typed `better-sqlite3` WAL + `FTS5` + `sqlite-vec`
 * engine managing schema migrations and transactional access for `@kimino/storage-local`
 * and downstream PIM / Subscription / Worker packages.
 */
export class SqliteStore {
  readonly dbPath: string;
  readonly isReadonly: boolean;
  private readonly rawDb: Database.Database;
  private currentDimensions: number;
  private closed = false;

  constructor(options: SqliteStoreOptions) {
    this.dbPath = options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath);
    this.isReadonly = options.readonly === true;
    const initialDimensions = options.embeddingDimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
    if (!Number.isInteger(initialDimensions) || initialDimensions <= 0) {
      throw new RangeError(`embeddingDimensions must be a positive integer, got ${initialDimensions}`);
    }
    this.currentDimensions = initialDimensions;

    if (!this.isReadonly && this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.rawDb = this.isReadonly
      ? new Database(this.dbPath, { readonly: true, fileMustExist: true })
      : new Database(this.dbPath);
    try {
      if (this.isReadonly) {
        sqliteVec.load(this.rawDb);
        this.detectExistingDimensionsReadonly();
      } else {
        this.configurePragmas();
        sqliteVec.load(this.rawDb);
        this.runMigrations(initialDimensions);
      }
    } catch (error) {
      this.rawDb.close();
      this.closed = true;
      throw error;
    }
  }

  /** Direct access to the underlying `better-sqlite3` database connection (throws if closed). */
  get db(): Database.Database {
    this.assertOpen();
    return this.rawDb;
  }

  get isOpen(): boolean {
    return !this.closed && this.rawDb.open;
  }

  get embeddingDimensions(): number {
    return this.currentDimensions;
  }

  get journalMode(): string {
    this.assertOpen();
    return String(this.rawDb.pragma('journal_mode', { simple: true })).toLowerCase();
  }

  get foreignKeysEnabled(): boolean {
    this.assertOpen();
    return Number(this.rawDb.pragma('foreign_keys', { simple: true })) === 1;
  }

  get sqliteVecVersion(): string {
    this.assertOpen();
    const row = this.rawDb.prepare('SELECT vec_version() AS version').get() as {
      version: string;
    };
    return row.version;
  }

  /** Runs `fn` atomically inside a SQLite immediate transaction. */
  transaction<T>(fn: () => T): T {
    this.assertOpen();
    const tx = this.rawDb.transaction(fn);
    return tx();
  }

  getMeta(key: string): string | undefined {
    this.assertOpen();
    const row = this.rawDb
      .prepare('SELECT value FROM storage_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.assertOpen();
    const now = new Date().toISOString();
    this.rawDb
      .prepare(
        `INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  /**
   * Lists all user tables and virtual tables currently present in SQLite.
   */
  listTables(): string[] {
    this.assertOpen();
    const rows = this.rawDb
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC`,
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /**
   * Ensures `chunks_vec` exists and matches `dimensions`.
   * If `chunks_vec` was previously created with a different dimension, automatically drops
   * and recreates `chunks_vec` at the new dimension and resets vector flags on `chunks`
   * and `vault_documents` so subsequent indexing repopulates embeddings cleanly.
   *
   * @returns `true` if `chunks_vec` was created or rebuilt due to a dimension change.
   */
  ensureVectorDimensions(dimensions: number): boolean {
    this.assertOpen();
    if (!Number.isInteger(dimensions) || dimensions <= 0) {
      throw new RangeError(`embeddingDimensions must be a positive integer, got ${dimensions}`);
    }
    if (this.isReadonly) {
      return false;
    }

    const masterRow = this.rawDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_vec'")
      .get() as { sql: string | null } | undefined;

    const existingSqlDim = masterRow?.sql
      ? Number(masterRow.sql.match(/float\[(\d+)\]/i)?.[1] ?? NaN)
      : null;
    const storedMetaDim = this.getMeta('embedding_dimensions');
    const parsedMetaDim = storedMetaDim ? Number(storedMetaDim) : null;

    const existingDim =
      existingSqlDim !== null && Number.isFinite(existingSqlDim)
        ? existingSqlDim
        : parsedMetaDim;

    if (masterRow && existingDim === dimensions) {
      this.currentDimensions = dimensions;
      if (storedMetaDim !== String(dimensions)) {
        this.setMeta('embedding_dimensions', String(dimensions));
      }
      return false;
    }

    this.transaction(() => {
      if (masterRow) {
        this.rawDb.exec('DROP TABLE IF EXISTS chunks_vec;');
        this.rawDb.exec('UPDATE chunks SET has_vector = 0;');
        this.rawDb.exec('UPDATE vault_documents SET embedded_dimensions = NULL;');
      }

      this.rawDb.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
          rowid INTEGER PRIMARY KEY,
          embedding float[${dimensions}]
        );`,
      );

      this.setMeta('embedding_dimensions', String(dimensions));
    });

    this.currentDimensions = dimensions;
    return true;
  }

  /**
   * Creates an `ApprovalPersistenceAdapter` backed by the SQLite `approval_tickets` table.
   */
  createApprovalPersistenceAdapter(): ApprovalPersistenceAdapter {
    return createSqliteApprovalPersistenceAdapter(this);
  }

  /**
   * Idempotently closes the underlying SQLite connection.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.rawDb.open) {
      this.rawDb.close();
    }
  }

  private assertOpen(): void {
    if (this.closed || !this.rawDb.open) {
      throw new Error(`SqliteStore connection is closed (${this.dbPath})`);
    }
  }

  private detectExistingDimensionsReadonly(): void {
    try {
      const masterRow = this.rawDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_vec'")
        .get() as { sql: string | null } | undefined;
      const sqlDim = masterRow?.sql
        ? Number(masterRow.sql.match(/float\[(\d+)\]/i)?.[1] ?? NaN)
        : NaN;
      if (Number.isInteger(sqlDim) && sqlDim > 0) {
        this.currentDimensions = sqlDim;
        return;
      }

      const metaTable = this.rawDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage_meta'")
        .get();
      if (metaTable) {
        const storedMetaDim = this.getMeta('embedding_dimensions');
        const parsedMetaDim = storedMetaDim ? Number(storedMetaDim) : NaN;
        if (Number.isInteger(parsedMetaDim) && parsedMetaDim > 0) {
          this.currentDimensions = parsedMetaDim;
        }
      }
    } catch {
      // Keep initialDimensions fallback when probing empty/uninitialized databases
    }
  }

  private configurePragmas(): void {
    this.rawDb.pragma('journal_mode = WAL');
    this.rawDb.pragma('foreign_keys = ON');
    this.rawDb.pragma('synchronous = NORMAL');
    this.rawDb.pragma('busy_timeout = 5000');
  }

  private runMigrations(dimensions: number): void {
    this.rawDb.exec(`
      CREATE TABLE IF NOT EXISTS storage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_documents (
        relative_path TEXT PRIMARY KEY,
        file_hash TEXT NOT NULL,
        title TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_url TEXT,
        summary TEXT,
        frontmatter_json TEXT NOT NULL DEFAULT '{}',
        mtime_ms INTEGER NOT NULL,
        indexed_at TEXT NOT NULL,
        embedded_dimensions INTEGER
      );

      CREATE TABLE IF NOT EXISTS chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_id TEXT NOT NULL UNIQUE,
        relative_path TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        heading TEXT,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_url TEXT,
        start_line INTEGER NOT NULL DEFAULT 1,
        end_line INTEGER NOT NULL DEFAULT 1,
        has_vector INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_relative_path ON chunks(relative_path);
      CREATE INDEX IF NOT EXISTS idx_chunks_content_hash ON chunks(content_hash);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        chunk_id UNINDEXED,
        relative_path UNINDEXED,
        title,
        heading,
        content,
        tags,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done', 'cancelled')),
        priority TEXT NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
        due_at TEXT,
        remind_at TEXT,
        snooze_until TEXT,
        recurrence_rule TEXT,
        source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('im', 'mail', 'acg', 'worker', 'manual')),
        source_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status_priority ON tasks(status, priority);
      CREATE INDEX IF NOT EXISTS idx_tasks_due_at ON tasks(due_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_remind_at ON tasks(remind_at);

      CREATE TABLE IF NOT EXISTS mail_messages (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT 'INBOX',
        from_addr TEXT NOT NULL,
        to_addrs_json TEXT NOT NULL DEFAULT '[]',
        cc_addrs_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        received_at TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'noise' CHECK (category IN ('urgent', 'action', 'invoice', 'newsletter', 'noise')),
        summary TEXT,
        sanitized_body TEXT NOT NULL DEFAULT '',
        processed_flags TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(account_id, folder, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_messages_account_received ON mail_messages(account_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_category ON mail_messages(category);

      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        remote_uid TEXT,
        etag TEXT,
        title TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        location TEXT,
        description TEXT,
        source_tag TEXT,
        raw_ics TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_events_time_range ON calendar_events(start_at, end_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_events_provider_uid ON calendar_events(provider_id, remote_uid);

      CREATE TABLE IF NOT EXISTS acg_events (
        id TEXT PRIMARY KEY,
        game TEXT NOT NULL CHECK (game IN ('wuthering_waves', 'genshin', 'zzz', 'hsr', 'other')),
        event_type TEXT NOT NULL CHECK (event_type IN ('livestream', 'redemption_code', 'concert_ticket', 'web_event', 'curated_lottery')),
        title TEXT NOT NULL,
        codes_json TEXT NOT NULL DEFAULT '[]',
        deadline_at TEXT,
        deeplink_url TEXT,
        notified_at TEXT,
        dedup_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_acg_events_game_type ON acg_events(game, event_type);

      CREATE TABLE IF NOT EXISTS billing_subscriptions (
        id TEXT PRIMARY KEY,
        service_name TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'CNY',
        cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'quarterly', 'yearly')),
        next_billing_at TEXT NOT NULL,
        alert_days_before INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
        last_invoice_mail_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_next_billing ON billing_subscriptions(status, next_billing_at);

      CREATE TABLE IF NOT EXISTS worker_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        driver TEXT NOT NULL CHECK (driver IN ('agy', 'codex', 'cc')),
        state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_plan_approval', 'running', 'awaiting_user_input', 'awaiting_merge', 'completed', 'failed', 'cancelled')),
        policy TEXT NOT NULL DEFAULT 'two_touch' CHECK (policy IN ('two_touch', 'strict_relay', 'direct_edit')),
        title TEXT NOT NULL DEFAULT '',
        instruction TEXT NOT NULL DEFAULT '',
        base_repo_path TEXT,
        worktree_path TEXT NOT NULL,
        branch_name TEXT,
        remote_session_id TEXT,
        plan_summary TEXT,
        diff_summary TEXT,
        pending_approval_token TEXT,
        pending_question TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_worker_tasks_state ON worker_tasks(state);
      CREATE INDEX IF NOT EXISTS idx_worker_tasks_project ON worker_tasks(project_id);

      CREATE TABLE IF NOT EXISTS approval_tickets (
        token TEXT PRIMARY KEY,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        options_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        bound_channel TEXT,
        bound_sender_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by_channel TEXT,
        resolved_by_sender_id TEXT,
        selected_option_key TEXT,
        resolution_note TEXT,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approval_tickets_status_expires ON approval_tickets(status, expires_at);
    `);

    this.setMeta('schema_version', SCHEMA_VERSION);
    this.ensureVectorDimensions(dimensions);
  }
}

export function createSqliteApprovalPersistenceAdapter(
  store: SqliteStore,
): ApprovalPersistenceAdapter {
  return {
    loadAll(): ApprovalTicketPersistenceRecord[] {
      if (!store.isOpen) {
        return [];
      }
      const rows = store.db
        .prepare('SELECT * FROM approval_tickets ORDER BY created_at ASC')
        .all() as ApprovalTicketRow[];

      return rows.map((row) => {
        let payload: JsonObject = {};
        try {
          const parsed = JSON.parse(row.payload_json) as unknown;
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            payload = parsed as JsonObject;
          }
        } catch {
          payload = {};
        }

        let options: ApprovalPromptOption[] = [];
        try {
          const parsed = JSON.parse(row.options_json) as unknown;
          if (Array.isArray(parsed)) {
            options = parsed as ApprovalPromptOption[];
          }
        } catch {
          options = [];
        }

        return {
          token: row.token,
          actionType: row.action_type,
          summary: row.summary,
          payload,
          options,
          status: row.status,
          ...(row.bound_channel !== null ? { boundChannel: row.bound_channel } : {}),
          ...(row.bound_sender_id !== null ? { boundSenderId: row.bound_sender_id } : {}),
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
          ...(row.resolved_by_channel !== null
            ? { resolvedByChannel: row.resolved_by_channel }
            : {}),
          ...(row.resolved_by_sender_id !== null
            ? { resolvedBySenderId: row.resolved_by_sender_id }
            : {}),
          ...(row.selected_option_key !== null
            ? { selectedOptionKey: row.selected_option_key }
            : {}),
          ...(row.resolution_note !== null ? { resolutionNote: row.resolution_note } : {}),
          ...(row.consumed_at !== null ? { consumedAt: row.consumed_at } : {}),
        };
      });
    },

    upsert(record: ApprovalTicketPersistenceRecord): void {
      if (!store.isOpen || store.isReadonly) {
        return;
      }
      store.db
        .prepare(
          `INSERT INTO approval_tickets (
             token,
             action_type,
             summary,
             payload_json,
             options_json,
             status,
             bound_channel,
             bound_sender_id,
             created_at,
             expires_at,
             resolved_at,
             resolved_by_channel,
             resolved_by_sender_id,
             selected_option_key,
             resolution_note,
             consumed_at
           ) VALUES (
             @token,
             @action_type,
             @summary,
             @payload_json,
             @options_json,
             @status,
             @bound_channel,
             @bound_sender_id,
             @created_at,
             @expires_at,
             @resolved_at,
             @resolved_by_channel,
             @resolved_by_sender_id,
             @selected_option_key,
             @resolution_note,
             @consumed_at
           )
           ON CONFLICT(token) DO UPDATE SET
             action_type = excluded.action_type,
             summary = excluded.summary,
             payload_json = excluded.payload_json,
             options_json = excluded.options_json,
             status = excluded.status,
             bound_channel = excluded.bound_channel,
             bound_sender_id = excluded.bound_sender_id,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at,
             resolved_at = excluded.resolved_at,
             resolved_by_channel = excluded.resolved_by_channel,
             resolved_by_sender_id = excluded.resolved_by_sender_id,
             selected_option_key = excluded.selected_option_key,
             resolution_note = excluded.resolution_note,
             consumed_at = excluded.consumed_at`,
        )
        .run({
          token: record.token,
          action_type: record.actionType,
          summary: record.summary,
          payload_json: JSON.stringify(record.payload ?? {}),
          options_json: JSON.stringify(record.options ?? []),
          status: record.status,
          bound_channel: record.boundChannel ?? null,
          bound_sender_id: record.boundSenderId ?? null,
          created_at: record.createdAt,
          expires_at: record.expiresAt,
          resolved_at: record.resolvedAt ?? null,
          resolved_by_channel: record.resolvedByChannel ?? null,
          resolved_by_sender_id: record.resolvedBySenderId ?? null,
          selected_option_key: record.selectedOptionKey ?? null,
          resolution_note: record.resolutionNote ?? null,
          consumed_at: record.consumedAt ?? null,
        });
    },

    deleteExpired(beforeIso: string): void {
      if (!store.isOpen || store.isReadonly) {
        return;
      }
      store.db
        .prepare(
          `DELETE FROM approval_tickets
           WHERE status IN ('expired', 'rejected', 'consumed')
             AND expires_at <= ?`,
        )
        .run(beforeIso);
    },
  };
}

export { SqliteStore as LocalDatabase };

declare module 'cordis' {
  interface Context {
    'kimino.storage': SqliteStore;
  }
}
