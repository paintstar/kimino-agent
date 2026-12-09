import type { BackoffOptions, KiminoConfig } from '@kimino/core';
import type Database from 'better-sqlite3';
import type { DAVCalendar, DAVCalendarObject } from 'tsdav';

export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

/**
 * Structural duck-typed interface matching `SqliteStore` (`kimino.storage`)
 * so `@kimino/pim-cal-caldav` never imports concrete sibling `@kimino/storage-local` internals.
 */
export interface PimSqliteStorageLike {
  readonly db: Database.Database;
  transaction<T>(fn: () => T): T;
}

export interface ResolvedCalendarProvider {
  id: string;
  label: string;
  enabled: boolean;
  serverUrl: string;
  username: string;
  password: string;
  defaultCalendarName: string;
}

export interface CaldavHttpResponseLike {
  ok?: boolean;
  status?: number;
  headers?: {
    get?(name: string): string | null;
  };
}

/**
 * Minimal CalDAV client abstraction natively satisfied by `DAVClient` (`tsdav`)
 * and deterministic offline test doubles.
 */
export interface CaldavClientLike {
  login(options?: { loadCollections?: boolean; loadObjects?: boolean }): Promise<void>;
  fetchCalendars(): Promise<DAVCalendar[]>;
  fetchCalendarObjects(params: {
    calendar: DAVCalendar;
    timeRange?: { start: string; end: string };
  }): Promise<DAVCalendarObject[]>;
  createCalendarObject(params: {
    calendar: DAVCalendar;
    filename: string;
    iCalString: string;
  }): Promise<CaldavHttpResponseLike>;
  updateCalendarObject(params: {
    calendarObject: DAVCalendarObject;
  }): Promise<CaldavHttpResponseLike>;
  deleteCalendarObject(params: {
    calendarObject: DAVCalendarObject;
  }): Promise<CaldavHttpResponseLike>;
}

export type CaldavClientFactory = (
  provider: ResolvedCalendarProvider,
) => CaldavClientLike | Promise<CaldavClientLike>;

export interface CaldavCalendarServiceOptions {
  /** Explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Environment dictionary for secret password resolution (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Standalone SQLite path fallback when `kimino.storage` is not mounted. */
  dbPath?: string;
  /** Custom CalDAV client factory for deterministic offline tests. */
  caldavClientFactory?: CaldavClientFactory;
  /** Start background `croner` reminder patrol & sync jobs on startup (default: `true`). */
  enableSchedules?: boolean;
  /** Run an initial `syncNow()` automatically on startup when `config.calendar.enabled` is true (default: `false`). */
  syncOnStart?: boolean;
  /** Cron expression for pre-meeting reminder patrol (default: `'* * * * *'`). */
  reminderCron?: string;
  /** Cron expression override for background CalDAV sync. */
  syncCron?: string;
  /** Override reminder lead window in minutes (defaults to `config.calendar.reminderLeadMinutes`, 15m). */
  reminderLeadMinutes?: number;
  /** Exponential backoff options reported to `kimino.health` on sync errors. */
  backoffOptions?: BackoffOptions;
  /** Custom clock supplier for deterministic tests. */
  now?: () => Date;
}

export type CaldavCalendarPluginOptions = CaldavCalendarServiceOptions;
