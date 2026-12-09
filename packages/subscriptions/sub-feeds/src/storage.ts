import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Context } from '@kimino/core';
import {
  KIMINO_STORAGE_SERVICE_TOKEN,
  type FeedEntryRecord,
  type SqliteStorageLike,
} from './types.js';

export interface NewsletterMailRow {
  id: string;
  account_id: string;
  from_addr: string;
  subject: string;
  received_at: string;
  summary: string | null;
  sanitized_body: string;
  processed_flags: string;
}

function ensureFeedsCompatSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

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
  `);
}

export function computeFeedEntryId(prefix: 'rss' | 'mail', rawKey: string): string {
  const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 20);
  return `feed_${prefix}_${hash}`;
}

/**
 * Persists scored feed/newsletter items inside `storage_meta` (`feeds_entry:<id>`) and queries
 * `mail_messages` (`category = 'newsletter'`) on shared `kimino.storage` or standalone SQLite.
 */
export class FeedsRepository {
  private readonly ctx: Context;
  private readonly explicitStorage?: SqliteStorageLike;
  private readonly fallbackDbPath: string;
  private standaloneDb: Database.Database | null = null;
  private initializedDbs = new WeakSet<Database.Database>();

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
      this.ensureSchema(db);
      return db;
    }

    const mounted = (this.ctx as unknown as { get(token: string): unknown }).get(
      KIMINO_STORAGE_SERVICE_TOKEN,
    ) as SqliteStorageLike | undefined;

    if (mounted && typeof mounted === 'object' && 'db' in mounted && mounted.isOpen !== false) {
      const db = mounted.db;
      this.ensureSchema(db);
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
      this.ensureSchema(this.standaloneDb);
    }

    return this.standaloneDb;
  }

  private ensureSchema(db: Database.Database): void {
    if (this.initializedDbs.has(db)) {
      return;
    }
    ensureFeedsCompatSchema(db);
    this.initializedDbs.add(db);
  }

  hasEntry(id: string): boolean {
    const row = this.getDb()
      .prepare('SELECT 1 AS ok FROM storage_meta WHERE key = ?')
      .get(`feeds_entry:${id}`) as { ok: number } | undefined;
    return Boolean(row);
  }

  saveEntry(entry: FeedEntryRecord, nowIso: string): void {
    this.getDb()
      .prepare(
        `INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(`feeds_entry:${entry.id}`, JSON.stringify(entry), nowIso);
  }

  getEntry(id: string): FeedEntryRecord | null {
    const row = this.getDb()
      .prepare('SELECT value FROM storage_meta WHERE key = ?')
      .get(`feeds_entry:${id}`) as { value: string } | undefined;
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.value) as FeedEntryRecord;
    } catch {
      return null;
    }
  }

  listEntries(
    filter: { passedStage1Only?: boolean; undigestedOnly?: boolean } = {},
  ): FeedEntryRecord[] {
    const rows = this.getDb()
      .prepare("SELECT value FROM storage_meta WHERE key LIKE 'feeds_entry:%' ORDER BY updated_at DESC")
      .all() as Array<{ value: string }>;

    const parsed: FeedEntryRecord[] = [];
    for (const row of rows) {
      try {
        const rec = JSON.parse(row.value) as FeedEntryRecord;
        if (filter.passedStage1Only && !rec.passedStage1) {
          continue;
        }
        if (filter.undigestedOnly && rec.digestedAt) {
          continue;
        }
        parsed.push(rec);
      } catch {
        // Ignore malformed legacy rows
      }
    }

    parsed.sort((a, b) => {
      if (b.stage1Score !== a.stage1Score) {
        return b.stage1Score - a.stage1Score;
      }
      return b.publishedAt.localeCompare(a.publishedAt);
    });

    return parsed;
  }

  listNewsletterMailRows(limit = 50): NewsletterMailRow[] {
    return this.getDb()
      .prepare(
        `SELECT id, account_id, from_addr, subject, received_at, summary, sanitized_body, processed_flags
         FROM mail_messages
         WHERE category = 'newsletter'
         ORDER BY received_at DESC
         LIMIT ?`,
      )
      .all(limit) as NewsletterMailRow[];
  }

  markMailNewsletterProcessed(mailId: string, nowIso: string): void {
    const db = this.getDb();
    const row = db
      .prepare('SELECT processed_flags FROM mail_messages WHERE id = ?')
      .get(mailId) as { processed_flags: string } | undefined;
    if (!row) {
      return;
    }
    let flags: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.processed_flags) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        flags = parsed as Record<string, unknown>;
      }
    } catch {
      flags = {};
    }
    flags.feedsIngestedAt = nowIso;
    db.prepare('UPDATE mail_messages SET processed_flags = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(flags),
      nowIso,
      mailId,
    );
  }

  closeOwned(): void {
    if (this.standaloneDb && this.standaloneDb.open) {
      this.standaloneDb.close();
    }
    this.standaloneDb = null;
  }
}
