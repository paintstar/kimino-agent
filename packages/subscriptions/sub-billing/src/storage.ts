import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  BillingCycle,
  BillingSubscriptionRecord,
  Context,
} from '@kimino/core';
import {
  KIMINO_STORAGE_SERVICE_TOKEN,
  type BillingSubscriptionStatus,
  type CreateBillingSubscriptionInput,
  type SqliteStorageLike,
  type UpdateBillingSubscriptionInput,
} from './types.js';

interface BillingSubscriptionRow {
  id: string;
  service_name: string;
  amount: number;
  currency: string;
  cycle: BillingCycle;
  next_billing_at: string;
  alert_days_before: number;
  status: BillingSubscriptionStatus;
  last_invoice_mail_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceMailRow {
  id: string;
  account_id: string;
  from_addr: string;
  subject: string;
  received_at: string;
  summary: string | null;
  sanitized_body: string;
  processed_flags: string;
}

function ensureBillingSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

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

function rowToRecord(row: BillingSubscriptionRow): BillingSubscriptionRecord {
  return {
    id: row.id,
    serviceName: row.service_name,
    amount: row.amount,
    currency: row.currency,
    cycle: row.cycle,
    nextBillingAt: row.next_billing_at,
    alertDaysBefore: row.alert_days_before,
    status: row.status,
    ...(row.last_invoice_mail_id ? { lastInvoiceMailId: row.last_invoice_mail_id } : {}),
  };
}

export class BillingRepository {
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
    ensureBillingSchema(db);
    this.initializedDbs.add(db);
  }

  findByServiceName(serviceName: string): BillingSubscriptionRecord | null {
    const row = this.getDb()
      .prepare('SELECT * FROM billing_subscriptions WHERE lower(service_name) = lower(?) LIMIT 1')
      .get(serviceName.trim()) as BillingSubscriptionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  findByInvoiceMailId(mailId: string): BillingSubscriptionRecord | null {
    const row = this.getDb()
      .prepare('SELECT * FROM billing_subscriptions WHERE last_invoice_mail_id = ? LIMIT 1')
      .get(mailId) as BillingSubscriptionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getById(id: string): BillingSubscriptionRecord | null {
    const row = this.getDb()
      .prepare('SELECT * FROM billing_subscriptions WHERE id = ?')
      .get(id) as BillingSubscriptionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  list(filter: { statuses?: BillingSubscriptionStatus[] } = {}): BillingSubscriptionRecord[] {
    const db = this.getDb();
    if (filter.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT * FROM billing_subscriptions
           WHERE status IN (${placeholders})
           ORDER BY next_billing_at ASC, service_name ASC`,
        )
        .all(...filter.statuses) as BillingSubscriptionRow[];
      return rows.map(rowToRecord);
    }

    const rows = db
      .prepare(
        `SELECT * FROM billing_subscriptions
         ORDER BY
           CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END ASC,
           next_billing_at ASC,
           service_name ASC`,
      )
      .all() as BillingSubscriptionRow[];
    return rows.map(rowToRecord);
  }

  insert(
    input: Required<
      Pick<
        CreateBillingSubscriptionInput,
        'serviceName' | 'amount' | 'currency' | 'cycle' | 'nextBillingAt' | 'alertDaysBefore' | 'status'
      >
    > & { lastInvoiceMailId?: string },
    nowIso: string,
  ): BillingSubscriptionRecord {
    const id = `sub_${randomUUID()}`;
    this.getDb()
      .prepare(
        `INSERT INTO billing_subscriptions (
           id, service_name, amount, currency, cycle, next_billing_at,
           alert_days_before, status, last_invoice_mail_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.serviceName.trim(),
        input.amount,
        input.currency.trim().toUpperCase(),
        input.cycle,
        input.nextBillingAt.trim(),
        input.alertDaysBefore,
        input.status,
        input.lastInvoiceMailId ?? null,
        nowIso,
        nowIso,
      );

    const created = this.getById(id);
    if (!created) {
      throw new Error(`Failed to read newly inserted subscription ${id}`);
    }
    return created;
  }

  update(
    id: string,
    patch: UpdateBillingSubscriptionInput,
    nowIso: string,
  ): BillingSubscriptionRecord {
    const existing = this.getDb()
      .prepare('SELECT * FROM billing_subscriptions WHERE id = ?')
      .get(id) as BillingSubscriptionRow | undefined;

    if (!existing) {
      throw new Error(`Billing subscription not found: "${id}"`);
    }

    const nextServiceName =
      patch.serviceName !== undefined ? patch.serviceName.trim() : existing.service_name;
    const nextAmount = patch.amount !== undefined ? patch.amount : existing.amount;
    const nextCurrency =
      patch.currency !== undefined ? patch.currency.trim().toUpperCase() : existing.currency;
    const nextCycle = patch.cycle ?? existing.cycle;
    const nextBillingAt =
      patch.nextBillingAt !== undefined ? patch.nextBillingAt.trim() : existing.next_billing_at;
    const nextAlertDays =
      patch.alertDaysBefore !== undefined ? patch.alertDaysBefore : existing.alert_days_before;
    const nextStatus = patch.status ?? existing.status;
    const nextInvoiceMailId =
      patch.lastInvoiceMailId === undefined
        ? existing.last_invoice_mail_id
        : patch.lastInvoiceMailId;

    this.getDb()
      .prepare(
        `UPDATE billing_subscriptions
         SET service_name = ?,
             amount = ?,
             currency = ?,
             cycle = ?,
             next_billing_at = ?,
             alert_days_before = ?,
             status = ?,
             last_invoice_mail_id = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextServiceName,
        nextAmount,
        nextCurrency,
        nextCycle,
        nextBillingAt,
        nextAlertDays,
        nextStatus,
        nextInvoiceMailId,
        nowIso,
        id,
      );

    const updated = this.getById(id);
    if (!updated) {
      throw new Error(`Failed to read updated subscription ${id}`);
    }
    return updated;
  }

  hasCycleAlertBeenSent(subscriptionId: string, cycleAnchorYmd: string): boolean {
    const key = `billing_alert:${subscriptionId}:${cycleAnchorYmd}`;
    const row = this.getDb()
      .prepare('SELECT 1 AS ok FROM storage_meta WHERE key = ?')
      .get(key) as { ok: number } | undefined;
    return Boolean(row);
  }

  markCycleAlertSent(subscriptionId: string, cycleAnchorYmd: string, nowIso: string): void {
    const key = `billing_alert:${subscriptionId}:${cycleAnchorYmd}`;
    this.getDb()
      .prepare(
        `INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(key, nowIso);
  }

  listInvoiceMailRows(limit = 50): InvoiceMailRow[] {
    return this.getDb()
      .prepare(
        `SELECT id, account_id, from_addr, subject, received_at, summary, sanitized_body, processed_flags
         FROM mail_messages
         WHERE category = 'invoice'
         ORDER BY received_at ASC
         LIMIT ?`,
      )
      .all(limit) as InvoiceMailRow[];
  }

  isInvoiceMailProcessed(row: InvoiceMailRow): boolean {
    if (this.findByInvoiceMailId(row.id)) {
      return true;
    }
    try {
      const flags = JSON.parse(row.processed_flags) as Record<string, unknown>;
      return Boolean(flags.billingIngestedAt);
    } catch {
      return false;
    }
  }

  markInvoiceMailProcessed(mailId: string, nowIso: string): void {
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
    flags.billingIngestedAt = nowIso;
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
