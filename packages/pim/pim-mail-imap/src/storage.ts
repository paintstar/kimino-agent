import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  Context,
  KiminoConfig,
  MailCategory,
  MailDraftRecord,
  MailMessageDetail,
  MailMessageSummary,
} from '@kimino/core';
import Database from 'better-sqlite3';
import { KIMINO_STORAGE_SERVICE_TOKEN, type PimSqliteStorageLike } from './types.js';

export interface MailMessageStoredRow {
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

interface MailDraftRow {
  draft_id: string;
  account_id: string;
  to_addrs_json: string;
  cc_addrs_json: string;
  subject: string;
  text_body: string;
  in_reply_to_message_id: string | null;
  remote_folder: string | null;
  remote_uid: number | null;
  created_at: string;
}

export interface UpsertMailMessageInput {
  id: string;
  accountId: string;
  uid: number;
  messageId: string;
  folder: string;
  fromAddr: string;
  toAddrs: string[];
  ccAddrs: string[];
  subject: string;
  receivedAt: string;
  category: MailCategory;
  summary?: string;
  sanitizedBody: string;
  processedFlags?: Record<string, unknown>;
  nowIso: string;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Fallback to empty array on malformed legacy JSON
  }
  return [];
}

function resolveStandaloneDbPath(explicitDbPath?: string, config?: KiminoConfig): string {
  if (explicitDbPath && explicitDbPath.trim().length > 0) {
    return explicitDbPath === ':memory:' ? ':memory:' : path.resolve(explicitDbPath);
  }
  const configuredPath = config?.paths.dbPath;
  if (configuredPath) {
    if (configuredPath === ':memory:') {
      return ':memory:';
    }
    const defaultHomeRuntimePrefix = path.join(os.homedir(), '.kimino');
    const resolved = path.resolve(configuredPath);
    if (!resolved.startsWith(defaultHomeRuntimePrefix)) {
      return resolved;
    }
  }
  return ':memory:';
}

/**
 * SQLite persistence adapter for `@kimino/pim-mail-imap`.
 * Reuses `kimino.storage` (`SqliteStore`) when mounted on `Context`, or seamlessly
 * degrades to an owned standalone SQLite / `:memory:` connection for isolated package tests.
 */
export class MailSqliteRepository {
  readonly ownsConnection: boolean;
  readonly dbPath: string;
  private readonly rawDb: Database.Database;
  private readonly txRunner: <T>(fn: () => T) => T;
  private closed = false;

  constructor(options: { ctx: Context; dbPath?: string; config?: KiminoConfig }) {
    const mountedStorage = (
      options.ctx as unknown as { get(name: string): PimSqliteStorageLike | undefined }
    ).get(KIMINO_STORAGE_SERVICE_TOKEN);

    if (mountedStorage && mountedStorage.db) {
      this.ownsConnection = false;
      this.rawDb = mountedStorage.db;
      this.dbPath =
        (mountedStorage as { dbPath?: string }).dbPath ??
        options.config?.paths.dbPath ??
        'kimino.storage';
      this.txRunner = <T>(fn: () => T): T => mountedStorage.transaction(fn);
    } else {
      this.ownsConnection = true;
      this.dbPath = resolveStandaloneDbPath(options.dbPath, options.config);
      if (this.dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }
      this.rawDb = new Database(this.dbPath);
      this.rawDb.pragma('journal_mode = WAL');
      this.rawDb.pragma('foreign_keys = ON');
      this.rawDb.pragma('synchronous = NORMAL');
      this.rawDb.pragma('busy_timeout = 5000');
      this.txRunner = <T>(fn: () => T): T => {
        const tx = this.rawDb.transaction(fn);
        return tx();
      };
    }

    this.ensureSchema();
  }

  get isOpen(): boolean {
    return !this.closed && this.rawDb.open;
  }

  private ensureSchema(): void {
    this.rawDb.exec(`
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
      CREATE INDEX IF NOT EXISTS idx_mail_messages_account_received ON mail_messages(account_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_category ON mail_messages(category);

      CREATE TABLE IF NOT EXISTS mail_drafts (
        draft_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        to_addrs_json TEXT NOT NULL DEFAULT '[]',
        cc_addrs_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL,
        text_body TEXT NOT NULL,
        in_reply_to_message_id TEXT,
        remote_folder TEXT,
        remote_uid INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mail_drafts_account_created ON mail_drafts(account_id, created_at DESC);
    `);
  }

  private watermarkMetaKey(accountId: string, folder: string): string {
    return `mail:uid_watermark:${accountId}:${folder}`;
  }

  getUidWatermark(accountId: string, folder: string): number {
    const key = this.watermarkMetaKey(accountId, folder);
    const metaRow = this.rawDb
      .prepare('SELECT value FROM storage_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    const metaUid = metaRow ? Number.parseInt(metaRow.value, 10) : 0;

    const maxRow = this.rawDb
      .prepare(
        'SELECT COALESCE(MAX(uid), 0) AS max_uid FROM mail_messages WHERE account_id = ? AND folder = ?',
      )
      .get(accountId, folder) as { max_uid: number };

    return Math.max(Number.isFinite(metaUid) ? metaUid : 0, maxRow.max_uid ?? 0);
  }

  setUidWatermark(accountId: string, folder: string, uid: number, nowIso: string): void {
    const current = this.getUidWatermark(accountId, folder);
    const next = Math.max(current, uid);
    const key = this.watermarkMetaKey(accountId, folder);
    this.rawDb
      .prepare(
        `INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(next), nowIso);
  }

  upsertMessage(input: UpsertMailMessageInput): {
    record: MailMessageDetail;
    inserted: boolean;
  } {
    return this.txRunner(() => {
      const existing = this.rawDb
        .prepare(
          'SELECT id FROM mail_messages WHERE account_id = ? AND folder = ? AND uid = ?',
        )
        .get(input.accountId, input.folder, input.uid) as { id: string } | undefined;

      const resolvedId = existing?.id ?? input.id;
      const toJson = JSON.stringify(input.toAddrs);
      const ccJson = JSON.stringify(input.ccAddrs);
      const flagsJson = JSON.stringify(input.processedFlags ?? {});

      if (existing) {
        this.rawDb
          .prepare(
            `UPDATE mail_messages
             SET message_id = ?,
                 from_addr = ?,
                 to_addrs_json = ?,
                 cc_addrs_json = ?,
                 subject = ?,
                 received_at = ?,
                 category = ?,
                 summary = ?,
                 sanitized_body = ?,
                 processed_flags = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.messageId,
            input.fromAddr,
            toJson,
            ccJson,
            input.subject,
            input.receivedAt,
            input.category,
            input.summary ?? null,
            input.sanitizedBody,
            flagsJson,
            input.nowIso,
            resolvedId,
          );
      } else {
        this.rawDb
          .prepare(
            `INSERT INTO mail_messages (
              id, account_id, uid, message_id, folder, from_addr,
              to_addrs_json, cc_addrs_json, subject, received_at,
              category, summary, sanitized_body, processed_flags,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            resolvedId,
            input.accountId,
            input.uid,
            input.messageId,
            input.folder,
            input.fromAddr,
            toJson,
            ccJson,
            input.subject,
            input.receivedAt,
            input.category,
            input.summary ?? null,
            input.sanitizedBody,
            flagsJson,
            input.nowIso,
            input.nowIso,
          );
      }

      this.setUidWatermark(input.accountId, input.folder, input.uid, input.nowIso);

      const detail: MailMessageDetail = {
        id: resolvedId,
        accountId: input.accountId,
        uid: input.uid,
        messageId: input.messageId,
        fromAddr: input.fromAddr,
        toAddrs: [...input.toAddrs],
        ccAddrs: [...input.ccAddrs],
        subject: input.subject,
        receivedAt: input.receivedAt,
        category: input.category,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        sanitizedBody: input.sanitizedBody,
      };

      return {
        record: detail,
        inserted: !existing,
      };
    });
  }

  updateProcessedFlags(id: string, flagsPatch: Record<string, unknown>, nowIso: string): void {
    const row = this.rawDb
      .prepare('SELECT processed_flags FROM mail_messages WHERE id = ?')
      .get(id) as { processed_flags: string } | undefined;
    if (!row) {
      return;
    }
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.processed_flags);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>;
      }
    } catch {
      current = {};
    }
    const merged = { ...current, ...flagsPatch };
    this.rawDb
      .prepare('UPDATE mail_messages SET processed_flags = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(merged), nowIso, id);
  }

  listMessages(filter?: {
    accountId?: string;
    categories?: MailCategory[];
    limit?: number;
  }): MailMessageSummary[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.accountId) {
      clauses.push('account_id = ?');
      params.push(filter.accountId);
    }

    if (filter?.categories && filter.categories.length > 0) {
      const placeholders = filter.categories.map(() => '?').join(', ');
      clauses.push(`category IN (${placeholders})`);
      params.push(...filter.categories);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(filter?.limit ?? 50, 500));
    params.push(limit);

    const rows = this.rawDb
      .prepare(
        `SELECT id, account_id, uid, message_id, from_addr, subject, received_at, category, summary
         FROM mail_messages
         ${whereSql}
         ORDER BY received_at DESC, uid DESC
         LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      account_id: string;
      uid: number;
      message_id: string;
      from_addr: string;
      subject: string;
      received_at: string;
      category: MailCategory;
      summary: string | null;
    }>;

    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      uid: row.uid,
      messageId: row.message_id,
      fromAddr: row.from_addr,
      subject: row.subject,
      receivedAt: row.received_at,
      category: row.category,
      ...(row.summary !== null ? { summary: row.summary } : {}),
    }));
  }

  getMessageRow(id: string): MailMessageStoredRow | null {
    const row = this.rawDb
      .prepare('SELECT * FROM mail_messages WHERE id = ?')
      .get(id) as MailMessageStoredRow | undefined;
    return row ?? null;
  }

  getMessage(id: string): MailMessageDetail | null {
    const row = this.getMessageRow(id);
    if (!row) {
      return null;
    }

    return {
      id: row.id,
      accountId: row.account_id,
      uid: row.uid,
      messageId: row.message_id,
      fromAddr: row.from_addr,
      toAddrs: parseJsonStringArray(row.to_addrs_json),
      ccAddrs: parseJsonStringArray(row.cc_addrs_json),
      subject: row.subject,
      receivedAt: row.received_at,
      category: row.category,
      ...(row.summary !== null ? { summary: row.summary } : {}),
      sanitizedBody: row.sanitized_body,
    };
  }

  deleteMessage(id: string): boolean {
    const res = this.rawDb.prepare('DELETE FROM mail_messages WHERE id = ?').run(id);
    return res.changes > 0;
  }

  saveDraft(
    record: MailDraftRecord,
    remoteMeta?: { folder?: string; uid?: number },
  ): MailDraftRecord {
    this.rawDb
      .prepare(
        `INSERT INTO mail_drafts (
          draft_id, account_id, to_addrs_json, cc_addrs_json,
          subject, text_body, in_reply_to_message_id,
          remote_folder, remote_uid, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.draftId,
        record.accountId,
        JSON.stringify(record.to),
        JSON.stringify(record.cc ?? []),
        record.subject,
        record.textBody,
        record.inReplyToMessageId ?? null,
        remoteMeta?.folder ?? null,
        remoteMeta?.uid ?? null,
        record.createdAt,
      );
    return structuredClone(record);
  }

  getDraft(draftId: string): MailDraftRecord | null {
    const row = this.rawDb
      .prepare('SELECT * FROM mail_drafts WHERE draft_id = ?')
      .get(draftId) as MailDraftRow | undefined;
    if (!row) {
      return null;
    }
    const cc = parseJsonStringArray(row.cc_addrs_json);
    return {
      draftId: row.draft_id,
      accountId: row.account_id,
      to: parseJsonStringArray(row.to_addrs_json),
      ...(cc.length > 0 ? { cc } : {}),
      subject: row.subject,
      textBody: row.text_body,
      ...(row.in_reply_to_message_id
        ? { inReplyToMessageId: row.in_reply_to_message_id }
        : {}),
      createdAt: row.created_at,
    };
  }

  listDrafts(accountId?: string): MailDraftRecord[] {
    const rows = (
      accountId
        ? this.rawDb
            .prepare(
              'SELECT * FROM mail_drafts WHERE account_id = ? ORDER BY created_at DESC',
            )
            .all(accountId)
        : this.rawDb
            .prepare('SELECT * FROM mail_drafts ORDER BY created_at DESC')
            .all()
    ) as MailDraftRow[];

    return rows.map((row) => {
      const cc = parseJsonStringArray(row.cc_addrs_json);
      return {
        draftId: row.draft_id,
        accountId: row.account_id,
        to: parseJsonStringArray(row.to_addrs_json),
        ...(cc.length > 0 ? { cc } : {}),
        subject: row.subject,
        textBody: row.text_body,
        ...(row.in_reply_to_message_id
          ? { inReplyToMessageId: row.in_reply_to_message_id }
          : {}),
        createdAt: row.created_at,
      };
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ownsConnection && this.rawDb.open) {
      this.rawDb.close();
    }
  }
}
