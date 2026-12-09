import type Database from 'better-sqlite3';
import type {
  AcgEventRecord,
  AcgEventType,
  AcgGameId,
  CalendarEventRecord,
  KiminoConfig,
  ProactiveNotificationCandidate,
  TodoTask,
} from '@kimino/core';

export const KIMINO_ACG_RADAR_SERVICE = 'kimino.acgRadar' as const;
export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

/**
 * Structural subset of `@kimino/storage-local`'s `SqliteStore` so `@kimino/sub-acg-radar`
 * reuses `kimino.storage` seamlessly without coupling to concrete sibling package internals.
 */
export interface SqliteStorageLike {
  readonly db: Database.Database;
  readonly isOpen?: boolean;
  transaction?<T>(fn: () => T): T;
}

export interface AcgGamePreset {
  game: AcgGameId;
  displayName: string;
  currencyName: string;
  bilibiliUid: string;
  communitySource: 'kurobbs' | 'miyoushe' | 'bilibili' | 'custom';
  officialSourcesLabel: string;
  rssRoutes: string[];
  aliases: string[];
}

export interface AcgRawFeedItemInput {
  guid?: string;
  id?: string;
  title?: string;
  content?: string;
  summary?: string;
  link?: string;
  url?: string;
  publishedAt?: string;
  authorUid?: string;
  dynamicId?: string;
}

export interface AcgRawFeedPayload {
  title?: string;
  items?: AcgRawFeedItemInput[];
  data?: unknown;
}

export interface NormalizedAcgFeedItem {
  guid: string;
  game: AcgGameId;
  title: string;
  content: string;
  sourceUrl?: string;
  authorUid?: string;
  dynamicId?: string;
  publishedAt?: string;
  rawSource: string;
}

export type FeedFetcher = (
  url: string,
  meta: { game: AcgGameId; route: string },
) => Promise<string | AcgRawFeedPayload>;

export interface Stage1FilterResult {
  relevant: boolean;
  fastTracked: boolean;
  usedFastSlot: boolean;
  candidateType: AcgEventType | 'noise';
  reason: string;
}

export interface ExtractedAcgIntelligence {
  eventType: AcgEventType;
  title: string;
  codes: string[];
  deadlineAt?: string;
  ticketSaleAt?: string;
  reservationAt?: string;
  concertEndAt?: string;
  location?: string;
  deeplinkUrl?: string;
  prizes: string[];
  isHighValueLottery: boolean;
  summary?: string;
}

export interface AcgIngestResult {
  processedItems: number;
  stage1Passed: number;
  stage1Filtered: number;
  recordedEvents: AcgEventRecord[];
  duplicatesSkipped: number;
  notificationsEmitted: ProactiveNotificationCandidate[];
  todosCreated: TodoTask[];
  calendarEventsCreated: CalendarEventRecord[];
}

export interface ListAcgEventsFilter {
  game?: AcgGameId;
  eventTypes?: AcgEventType[];
  limit?: number;
}

export interface AcgRadarPluginOptions {
  /** Optional explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Optional explicit SQLite store override (defaults to `ctx.get('kimino.storage')` or standalone SQLite fallback). */
  storage?: SqliteStorageLike;
  /** Optional SQLite path for standalone fallback when `kimino.storage` is not mounted (default: `':memory:'` or `config.paths.dbPath`). */
  dbPath?: string;
  /** Custom feed fetcher (supports returning XML string or JSON feed object). */
  fetcher?: FeedFetcher;
  /** Custom HTTP `fetch` function used by the default `FeedFetcher`. */
  fetchFn?: typeof globalThis.fetch;
  /** Start background `croner` polling & T-15m alert timers automatically (default: `true`). */
  enableSchedules?: boolean;
  /** Optional cron expression override for periodic radar polling. */
  pollCron?: string;
  /** Render `views/ACG-RADAR.md` immediately on plugin startup (default: `true`). */
  renderViewOnStart?: boolean;
  /** Allow deterministic high-SNR keywords to fast-track Stage 1 without burning `fast` LLM tokens (default: `true`). */
  fastTrackHighSignal?: boolean;
  /** Deterministic clock supplier for unit tests. */
  now?: () => Date;
}

export interface AcgRadarServiceContract {
  pollAll(now?: Date): Promise<AcgIngestResult>;
  pollGame(game: AcgGameId, now?: Date): Promise<AcgIngestResult>;
  ingestItems(items: NormalizedAcgFeedItem[], now?: Date): Promise<AcgIngestResult>;
  listEvents(filter?: ListAcgEventsFilter): AcgEventRecord[];
  getEventById(id: string): AcgEventRecord | null;
  exportMarkdownView(): Promise<string>;
  getActiveJobCount(): number;
  stop(): void;
}
