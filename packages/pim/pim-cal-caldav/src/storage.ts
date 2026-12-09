import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CalendarEventRecord,
  Context,
  KiminoConfig,
} from '@kimino/core';
import Database from 'better-sqlite3';
import { KIMINO_STORAGE_SERVICE_TOKEN, type PimSqliteStorageLike } from './types.js';

export interface StoredCalendarEventWithMeta {
  record: CalendarEventRecord;
  rawIcs: string | null;
  calendarUrl: string | null;
  objectUrl: string | null;
  syncedOnRemote: boolean;
}

interface CalendarJoinedRow {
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
  calendar_url: string | null;
  object_url: string | null;
  synced_on_remote: number | null;
}

export interface UpsertCalendarEventRowInput {
  id: string;
  providerId: string;
  remoteUid?: string | null;
  etag?: string | null;
  title: string;
  startAt: string;
  endAt: string;
  location?: string | null;
  description?: string | null;
  sourceTag?: string | null;
  rawIcs?: string | null;
  calendarUrl?: string | null;
  objectUrl?: string | null;
  syncedOnRemote?: boolean;
  nowIso: string;
}

function rowToRecord(row: {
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
}): CalendarEventRecord {
  return {
    id: row.id,
    providerId: row.provider_id,
    ...(row.remote_uid !== null ? { remoteUid: row.remote_uid } : {}),
    ...(row.etag !== null ? { etag: row.etag } : {}),
    title: row.title,
    startAt: row.start_at,
    endAt: row.end_at,
    ...(row.location !== null ? { location: row.location } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.source_tag !== null ? { sourceTag: row.source_tag } : {}),
  };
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
 * SQLite persistence adapter for `@kimino/pim-cal-caldav`.
 * Reuses `kimino.storage` (`SqliteStore`) when mounted on `Context`, or creates
 * an isolated standalone SQLite / `:memory:` connection for package-level unit tests.
 */
export class CalendarSqliteRepository {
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

  transaction<T>(fn: () => T): T {
    return this.txRunner(fn);
  }

  private ensureSchema(): void {
    this.rawDb.exec(`
      CREATE TABLE IF NOT EXISTS storage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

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

      CREATE TABLE IF NOT EXISTS calendar_sync_meta (
        event_id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        calendar_url TEXT,
        object_url TEXT,
        synced_on_remote INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_sync_meta_provider_url ON calendar_sync_meta(provider_id, object_url);
    `);
  }

  upsertEvent(input: UpsertCalendarEventRowInput): CalendarEventRecord {
    return this.txRunner(() => {
      const existing = this.rawDb
        .prepare('SELECT id FROM calendar_events WHERE id = ?')
        .get(input.id) as { id: string } | undefined;

      if (existing) {
        this.rawDb
          .prepare(
            `UPDATE calendar_events
             SET provider_id = ?,
                 remote_uid = ?,
                 etag = ?,
                 title = ?,
                 start_at = ?,
                 end_at = ?,
                 location = ?,
                 description = ?,
                 source_tag = ?,
                 raw_ics = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.providerId,
            input.remoteUid ?? null,
            input.etag ?? null,
            input.title,
            input.startAt,
            input.endAt,
            input.location ?? null,
            input.description ?? null,
            input.sourceTag ?? null,
            input.rawIcs ?? null,
            input.nowIso,
            input.id,
          );
      } else {
        this.rawDb
          .prepare(
            `INSERT INTO calendar_events (
              id, provider_id, remote_uid, etag, title,
              start_at, end_at, location, description, source_tag, raw_ics,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.id,
            input.providerId,
            input.remoteUid ?? null,
            input.etag ?? null,
            input.title,
            input.startAt,
            input.endAt,
            input.location ?? null,
            input.description ?? null,
            input.sourceTag ?? null,
            input.rawIcs ?? null,
            input.nowIso,
            input.nowIso,
          );
      }

      if (
        input.calendarUrl !== undefined ||
        input.objectUrl !== undefined ||
        input.syncedOnRemote !== undefined
      ) {
        this.rawDb
          .prepare(
            `INSERT INTO calendar_sync_meta (
              event_id, provider_id, calendar_url, object_url, synced_on_remote, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(event_id) DO UPDATE SET
              provider_id = excluded.provider_id,
              calendar_url = COALESCE(excluded.calendar_url, calendar_sync_meta.calendar_url),
              object_url = COALESCE(excluded.object_url, calendar_sync_meta.object_url),
              synced_on_remote = excluded.synced_on_remote,
              updated_at = excluded.updated_at`,
          )
          .run(
            input.id,
            input.providerId,
            input.calendarUrl ?? null,
            input.objectUrl ?? null,
            input.syncedOnRemote ? 1 : 0,
            input.nowIso,
          );
      }

      return {
        id: input.id,
        providerId: input.providerId,
        ...(input.remoteUid ? { remoteUid: input.remoteUid } : {}),
        ...(input.etag ? { etag: input.etag } : {}),
        title: input.title,
        startAt: input.startAt,
        endAt: input.endAt,
        ...(input.location ? { location: input.location } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.sourceTag ? { sourceTag: input.sourceTag } : {}),
      };
    });
  }

  getEventWithMetaById(id: string): StoredCalendarEventWithMeta | null {
    const row = this.rawDb
      .prepare(
        `SELECT e.*, m.calendar_url, m.object_url, m.synced_on_remote
         FROM calendar_events e
         LEFT JOIN calendar_sync_meta m ON m.event_id = e.id
         WHERE e.id = ?`,
      )
      .get(id) as CalendarJoinedRow | undefined;

    if (!row) {
      return null;
    }

    return {
      record: rowToRecord(row),
      rawIcs: row.raw_ics,
      calendarUrl: row.calendar_url,
      objectUrl: row.object_url,
      syncedOnRemote: row.synced_on_remote === 1,
    };
  }

  listProviderEventsWithMeta(providerId: string): StoredCalendarEventWithMeta[] {
    const rows = this.rawDb
      .prepare(
        `SELECT e.*, m.calendar_url, m.object_url, m.synced_on_remote
         FROM calendar_events e
         LEFT JOIN calendar_sync_meta m ON m.event_id = e.id
         WHERE e.provider_id = ?
         ORDER BY e.start_at ASC, e.id ASC`,
      )
      .all(providerId) as CalendarJoinedRow[];

    return rows.map((row) => ({
      record: rowToRecord(row),
      rawIcs: row.raw_ics,
      calendarUrl: row.calendar_url,
      objectUrl: row.object_url,
      syncedOnRemote: row.synced_on_remote === 1,
    }));
  }

  listEventsInRange(
    rangeStartIso: string,
    rangeEndIso: string,
    providerId?: string,
  ): CalendarEventRecord[] {
    const rows = (
      providerId
        ? this.rawDb
            .prepare(
              `SELECT id, provider_id, remote_uid, etag, title, start_at, end_at, location, description, source_tag
               FROM calendar_events
               WHERE provider_id = ? AND start_at < ? AND end_at > ?
               ORDER BY start_at ASC, end_at ASC, id ASC`,
            )
            .all(providerId, rangeEndIso, rangeStartIso)
        : this.rawDb
            .prepare(
              `SELECT id, provider_id, remote_uid, etag, title, start_at, end_at, location, description, source_tag
               FROM calendar_events
               WHERE start_at < ? AND end_at > ?
               ORDER BY start_at ASC, end_at ASC, id ASC`,
            )
            .all(rangeEndIso, rangeStartIso)
    ) as Array<{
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
    }>;

    return rows.map(rowToRecord);
  }

  /**
   * Lists events whose `start_at` falls inside `[windowStartIso, windowEndIso]`
   * (used by the T-15m pre-meeting reminder patrol).
   */
  listEventsStartingBetween(
    windowStartIso: string,
    windowEndIso: string,
  ): CalendarEventRecord[] {
    const rows = this.rawDb
      .prepare(
        `SELECT id, provider_id, remote_uid, etag, title, start_at, end_at, location, description, source_tag
         FROM calendar_events
         WHERE start_at >= ? AND start_at <= ?
         ORDER BY start_at ASC, id ASC`,
      )
      .all(windowStartIso, windowEndIso) as Array<{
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
    }>;

    return rows.map(rowToRecord);
  }

  /**
   * Cross-calendar interval overlap query: `[event.startAt < endIso && event.endAt > startIso]`.
   * Adjacent intervals (`event.endAt === startIso` or `event.startAt === endIso`) do NOT match.
   */
  findOverlappingEvents(
    startIso: string,
    endIso: string,
    excludeEventId?: string,
  ): CalendarEventRecord[] {
    const rows = (
      excludeEventId
        ? this.rawDb
            .prepare(
              `SELECT id, provider_id, remote_uid, etag, title, start_at, end_at, location, description, source_tag
               FROM calendar_events
               WHERE start_at < ? AND end_at > ? AND id != ?
               ORDER BY start_at ASC, end_at ASC, id ASC`,
            )
            .all(endIso, startIso, excludeEventId)
        : this.rawDb
            .prepare(
              `SELECT id, provider_id, remote_uid, etag, title, start_at, end_at, location, description, source_tag
               FROM calendar_events
               WHERE start_at < ? AND end_at > ?
               ORDER BY start_at ASC, end_at ASC, id ASC`,
            )
            .all(endIso, startIso)
    ) as Array<{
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
    }>;

    return rows.map(rowToRecord);
  }

  deleteEventById(id: string): boolean {
    return this.txRunner(() => {
      this.rawDb.prepare('DELETE FROM calendar_sync_meta WHERE event_id = ?').run(id);
      const res = this.rawDb.prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
      return res.changes > 0;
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
