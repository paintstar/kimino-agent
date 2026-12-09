import type {
  BackoffOptions,
  ChannelId,
  KiminoConfig,
  MailCategory,
} from '@kimino/core';
import type Database from 'better-sqlite3';

export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

/**
 * Structural duck-typed interface matching `SqliteStore` (`kimino.storage`)
 * so `@kimino/pim-mail-imap` never imports concrete sibling `@kimino/storage-local` internals.
 */
export interface PimSqliteStorageLike {
  readonly db: Database.Database;
  transaction<T>(fn: () => T): T;
}

export interface ImapMailboxLock {
  release(): void;
}

export interface ImapFetchedRawMessage {
  uid: number;
  source?: Buffer | Uint8Array | string;
  flags?: Set<string> | string[];
  internalDate?: Date | string;
}

export interface ImapExistsEvent {
  path: string;
  count: number;
  prevCount: number;
}

/**
 * Minimal IMAP client abstraction satisfied natively by `ImapFlow` (`imapflow`)
 * and injectable in-memory test doubles.
 */
export interface ImapClientLike {
  usable?: boolean;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  getMailboxLock(folder: string): Promise<ImapMailboxLock>;
  fetch(
    range: string,
    query: Record<string, unknown>,
    options?: { uid?: boolean },
  ): AsyncIterable<ImapFetchedRawMessage>;
  idle?(options?: { maxIdleTime?: number }): Promise<boolean | undefined>;
  append?(
    folder: string,
    content: string | Buffer | Uint8Array,
    flags?: string[],
    internalDate?: Date,
  ): Promise<{ uid?: number } | false>;
  messageDelete?(range: string | number[], options?: { uid?: boolean }): Promise<boolean>;
  on(event: 'exists', listener: (data: ImapExistsEvent) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface ResolvedEndpointCredentials {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}

export interface ResolvedMailAccount {
  id: string;
  label: string;
  enabled: boolean;
  email: string;
  folders: string[];
  imap: ResolvedEndpointCredentials;
  smtp?: ResolvedEndpointCredentials;
}

export type ImapClientFactory = (
  account: ResolvedMailAccount,
) => ImapClientLike | Promise<ImapClientLike>;

export interface SmtpSendOptions {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
}

/**
 * Minimal SMTP transport abstraction satisfied natively by `nodemailer.Transporter`
 * and injectable offline test spies.
 */
export interface SmtpTransportLike {
  sendMail(options: SmtpSendOptions): Promise<{ messageId: string }>;
  close?(): void;
}

export type SmtpClientFactory = (
  account: ResolvedMailAccount,
) => SmtpTransportLike | Promise<SmtpTransportLike>;

export interface MailTriageResult {
  category: MailCategory;
  summary: string;
  actionTitle?: string;
  triagedBy: 'llm_fast' | 'heuristic';
}

export interface RequestMailApprovalOptions {
  boundChannel?: ChannelId;
  boundSenderId?: string;
  ttlSeconds?: number;
}

export interface ImapMailServiceOptions {
  /** Explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Environment dictionary for secret password resolution (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Standalone SQLite path fallback when `kimino.storage` is not mounted (defaults to `config.paths.dbPath` or `':memory:'`). */
  dbPath?: string;
  /** Custom IMAP client factory for deterministic offline testing. */
  imapClientFactory?: ImapClientFactory;
  /** Custom SMTP transport factory for deterministic offline testing. */
  smtpClientFactory?: SmtpClientFactory;
  /** Start persistent IMAP `IDLE` loops & fallback pollers automatically when `config.mail.enabled` is true (default: `true`). */
  autoStartIdle?: boolean;
  /** Append created drafts to remote IMAP `Drafts` folder when possible (default: `false`). */
  appendDraftsToImap?: boolean;
  /** Remote folder name used when `appendDraftsToImap` is enabled (default: `'Drafts'`). */
  draftsFolder?: string;
  /** Automatically create a `kimino.todo` task for `action` emails when `kimino.todo` is mounted (default: `true`). */
  autoCreateActionTodos?: boolean;
  /** Exponential backoff options for IMAP reconnects. */
  backoffOptions?: BackoffOptions;
  /** Max IDLE cycle duration in ms before refreshing IDLE (default: `25 * 60 * 1000`). */
  maxIdleTimeMs?: number;
  /** Custom clock supplier for deterministic tests. */
  now?: () => Date;
}

export type ImapMailPluginOptions = ImapMailServiceOptions;
