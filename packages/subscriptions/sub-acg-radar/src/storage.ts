import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AcgEventRecord,
  AcgEventType,
  AcgGameId,
  Context,
} from '@kimino/core';
import {
  KIMINO_STORAGE_SERVICE_TOKEN,
  type ListAcgEventsFilter,
  type SqliteStorageLike,
} from './types.js';

interface AcgEventRow {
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

function ensureAcgSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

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
  `);
}

function rowToRecord(row: AcgEventRow): AcgEventRecord {
  let codes: string[] = [];
  try {
    const parsed = JSON.parse(row.codes_json) as unknown;
    if (Array.isArray(parsed)) {
      codes = parsed.filter((c): c is string => typeof c === 'string');
    }
  } catch {
    codes = [];
  }

  return {
    id: row.id,
    game: row.game,
    eventType: row.event_type,
    title: row.title,
    codes,
    ...(row.deadline_at ? { deadlineAt: row.deadline_at } : {}),
    ...(row.deeplink_url ? { deeplinkUrl: row.deeplink_url } : {}),
    ...(row.notified_at ? { notifiedAt: row.notified_at } : {}),
    dedupKey: row.dedup_key,
  };
}

export function computeDedupHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 24);
}

/**
 * Resolves `kimino.storage` (`SqliteStore`) from `Context` when mounted, or transparently
 * manages a lightweight standalone SQLite / `:memory:` connection for isolated usage & tests.
 */
export class AcgRadarRepository {
  private readonly ctx: Context;
  private readonly explicitStorage?: SqliteStorageLike;
  private readonly fallbackDbPath: string;
  private standaloneDb: Database.Database | null = null;
  private schemaVerifiedOn = new WeakSet<Database.Database>();

  constructor(options: {
    ctx: Context;
    storage?: SqliteStorageLike;
    fallbackDbPath?: string;
  }) {
    this.ctx = options.ctx;
    this.explicitStorage = options.storage;
    this.fallbackDbPath = options.fallbackDbPath ?? ':memory:';
  }

  private getDb(): Database.Database {
    if (this.explicitStorage) {
      const db = this.explicitStorage.db;
      this.ensureInitialized(db);
      return db;
    }

    const mounted = (this.ctx as unknown as { get(token: string): unknown }).get(
      KIMINO_STORAGE_SERVICE_TOKEN,
    ) as SqliteStorageLike | undefined;

    if (mounted && typeof mounted === 'object' && 'db' in mounted && mounted.isOpen !== false) {
      const db = mounted.db;
      this.ensureInitialized(db);
      return db;
    }

    if (!this.standaloneDb || !this.standaloneDb.open) {
      let targetPath = this.fallbackDbPath;
      if (targetPath !== ':memory:') {
        try {
          targetPath = path.resolve(targetPath);
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        } catch {
          targetPath = ':memory:';
        }
      }
      this.standaloneDb = new Database(targetPath);
      if (targetPath !== ':memory:') {
        this.standaloneDb.pragma('journal_mode = WAL');
      }
      this.standaloneDb.pragma('busy_timeout = 5000');
      this.ensureInitialized(this.standaloneDb);
    }

    return this.standaloneDb;
  }

  private ensureInitialized(db: Database.Database): void {
    if (this.schemaVerifiedOn.has(db)) {
      return;
    }
    ensureAcgSchema(db);
    this.schemaVerifiedOn.add(db);
  }

  hasDedupKey(dedupKey: string): boolean {
    const row = this.getDb()
      .prepare('SELECT 1 AS ok FROM acg_events WHERE dedup_key = ?')
      .get(dedupKey) as { ok: number } | undefined;
    return Boolean(row);
  }

  isItemSeen(itemFingerprint: string): boolean {
    const key = `acg_seen:${computeDedupHash(itemFingerprint)}`;
    const row = this.getDb()
      .prepare('SELECT 1 AS ok FROM storage_meta WHERE key = ?')
      .get(key) as { ok: number } | undefined;
    return Boolean(row);
  }

  markItemSeen(itemFingerprint: string, nowIso: string): void {
    const key = `acg_seen:${computeDedupHash(itemFingerprint)}`;
    this.getDb()
      .prepare(
        `INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(key, nowIso);
  }

  insertIfAbsent(record: AcgEventRecord, nowIso: string): { inserted: boolean; record: AcgEventRecord } {
    const db = this.getDb();
    const existing = db
      .prepare('SELECT * FROM acg_events WHERE dedup_key = ?')
      .get(record.dedupKey) as AcgEventRow | undefined;

    if (existing) {
      return { inserted: false, record: rowToRecord(existing) };
    }

    db.prepare(
      `INSERT INTO acg_events (
         id, game, event_type, title, codes_json, deadline_at,
         deeplink_url, notified_at, dedup_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.game,
      record.eventType,
      record.title,
      JSON.stringify(record.codes),
      record.deadlineAt ?? null,
      record.deeplinkUrl ?? null,
      record.notifiedAt ?? null,
      record.dedupKey,
      nowIso,
      nowIso,
    );

    return { inserted: true, record };
  }

  getById(id: string): AcgEventRecord | null {
    const row = this.getDb()
      .prepare('SELECT * FROM acg_events WHERE id = ?')
      .get(id) as AcgEventRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  list(filter: ListAcgEventsFilter = {}): AcgEventRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.game) {
      clauses.push('game = ?');
      params.push(filter.game);
    }

    if (filter.eventTypes && filter.eventTypes.length > 0) {
      const placeholders = filter.eventTypes.map(() => '?').join(', ');
      clauses.push(`event_type IN (${placeholders})`);
      params.push(...filter.eventTypes);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql =
      filter.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';

    const rows = this.getDb()
      .prepare(
        `SELECT * FROM acg_events
         ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         ${limitSql}`,
      )
      .all(...params) as AcgEventRow[];

    return rows.map(rowToRecord);
  }

  /** Closes only the standalone fallback SQLite connection owned by this repository. */
  closeOwned(): void {
    if (this.standaloneDb && this.standaloneDb.open) {
      this.standaloneDb.close();
    }
    this.standaloneDb = null;
  }
}
