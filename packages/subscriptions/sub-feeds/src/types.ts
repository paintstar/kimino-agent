import type Database from 'better-sqlite3';
import type {
  KiminoConfig,
  KnowledgeDocumentMeta,
  ProactiveNotificationCandidate,
} from '@kimino/core';

export const KIMINO_FEEDS_SERVICE = 'kimino.feeds' as const;
export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

export interface SqliteStorageLike {
  readonly db: Database.Database;
  readonly isOpen?: boolean;
  transaction?<T>(fn: () => T): T;
}

export type FeedEntryOrigin = 'rss' | 'newsletter';

export interface FeedEntryRecord {
  id: string;
  origin: FeedEntryOrigin;
  sourceId: string;
  sourceTitle: string;
  category: string;
  title: string;
  url?: string;
  content: string;
  rawHtml?: string;
  publishedAt: string;
  stage1Score: number;
  stage1Reason: string;
  tags: string[];
  passedStage1: boolean;
  digestedAt?: string;
  archivedPath?: string;
}

export type FeedSourceFetcher = (
  url: string,
  meta: { sourceId: string; title: string },
) => Promise<string>;

export interface FeedsPollResult {
  fetchedRssItems: number;
  fetchedNewsletterMails: number;
  duplicatesSkipped: number;
  scoredItems: FeedEntryRecord[];
  passedStage1: FeedEntryRecord[];
  filteredStage1: FeedEntryRecord[];
}

export interface FeedsDigestResult {
  selectedItems: FeedEntryRecord[];
  digestMarkdown: string | null;
  notification: ProactiveNotificationCandidate | null;
  usedChatSlot: boolean;
}

export interface ArchiveFeedItemInput {
  id?: string;
  title: string;
  url?: string;
  content?: string;
  html?: string;
  tags?: string[];
  summary?: string;
}

export interface ArchiveFeedItemOptions {
  folder?: 'knowledge' | 'inbox';
  tags?: string[];
  customTitle?: string;
  fetchFullWebpage?: boolean;
}

export interface FeedsPluginOptions {
  /** Optional explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Optional explicit SQLite store override (defaults to `ctx.get('kimino.storage')` or standalone SQLite fallback). */
  storage?: SqliteStorageLike;
  /** Optional SQLite path for standalone fallback when `kimino.storage` is not mounted. */
  dbPath?: string;
  /** Custom RSS/Atom XML fetcher override. */
  fetcher?: FeedSourceFetcher;
  /** Custom HTTP `fetch` function used for default RSS fetching and webpage full-text clipping. */
  fetchFn?: typeof globalThis.fetch;
  /** Optional explicit `USER.md` interest profile override. */
  userProfileMarkdown?: string;
  /** Minimum Stage-1 (`fast` slot) score (`0..10`) required to advance to Stage 2 (`chat` slot). Default: `6`. */
  minRelevanceScore?: number;
  /** Maximum number of top-ranked items synthesized in Stage 2 (`chat` slot). Default: `5`. */
  topN?: number;
  /** Start background `croner` polling and daily digest schedules (default: `true`). */
  enableSchedules?: boolean;
  /** Optional cron override for RSS/newsletter polling. */
  pollCron?: string;
  /** Optional cron override for daily digest synthesis. */
  digestCron?: string;
  /** Deterministic clock supplier for unit tests. */
  now?: () => Date;
}

export interface FeedsSubscriptionServiceContract {
  pollAndScoreSources(now?: Date): Promise<FeedsPollResult>;
  generateDailyDigest(now?: Date): Promise<FeedsDigestResult>;
  runDigestCycle(now?: Date): Promise<FeedsPollResult & FeedsDigestResult>;
  archiveItemToKnowledge(
    target: string | ArchiveFeedItemInput,
    options?: ArchiveFeedItemOptions,
  ): Promise<KnowledgeDocumentMeta>;
  getEntry(id: string): FeedEntryRecord | null;
  listEntries(filter?: { passedStage1Only?: boolean; undigestedOnly?: boolean }): FeedEntryRecord[];
  getActiveJobCount(): number;
  stop(): void;
}
