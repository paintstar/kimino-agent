import type { PriorityTier } from './common.js';

/**
 * Knowledge Vault document metadata & hybrid RRF search contracts (`kimino.knowledge`).
 */
export interface KnowledgeDocumentMeta {
  relativePath: string;
  title: string;
  tags: string[];
  sourceUrl?: string;
  summary?: string;
  updatedAt: string;
}

export interface ClipUrlOptions {
  tags?: string[];
  folder?: 'knowledge' | 'inbox';
  customTitle?: string;
}

export interface SaveNoteInput {
  relativePath: string;
  title: string;
  markdownBody: string;
  tags?: string[];
  sourceUrl?: string;
  summary?: string;
}

export interface HybridSearchOptions {
  limit?: number;
  tags?: string[];
  pathPrefix?: string;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  relativePath: string;
  title: string;
  heading?: string;
  snippet: string;
  rrfScore: number;
  bm25Rank?: number;
  vectorRank?: number;
}

export interface KnowledgeService {
  clipUrl(url: string, options?: ClipUrlOptions): Promise<KnowledgeDocumentMeta>;
  saveNote(input: SaveNoteInput): Promise<KnowledgeDocumentMeta>;
  readNote(relativePath: string): Promise<{ meta: KnowledgeDocumentMeta; content: string } | null>;
  search(query: string, options?: HybridSearchOptions): Promise<KnowledgeSearchHit[]>;
  reindexAll(): Promise<{ indexedFiles: number; indexedChunks: number }>;
}

/**
 * 3-Tier Memory Service contracts (`kimino.memory`).
 */
export interface CoreContextSnapshot {
  todayDate: string;
  recentDailySummary?: string;
  activeFocusItems: string[];
}

export interface EpisodicLogEntry {
  timestamp: string;
  channel?: string;
  category: 'chat' | 'todo' | 'mail' | 'acg' | 'worker' | 'dream';
  summary: string;
}

export interface MemoryService {
  getCoreSnapshot(): Promise<CoreContextSnapshot>;
  appendDailyEpisode(entry: EpisodicLogEntry, date?: string): Promise<void>;
  readDailyLog(date: string): Promise<string | null>;
  recallArchival(query: string, limit?: number): Promise<KnowledgeSearchHit[]>;
}

/**
 * Todo Service contracts (`kimino.todo`).
 */
export type TaskStatus = 'todo' | 'doing' | 'done' | 'cancelled';
export type TaskSourceType = 'im' | 'mail' | 'acg' | 'worker' | 'manual';

export interface TodoTask {
  id: string;
  title: string;
  notes?: string;
  status: TaskStatus;
  priority: PriorityTier;
  dueAt?: string;
  remindAt?: string;
  snoozeUntil?: string;
  recurrenceRule?: string;
  sourceType: TaskSourceType;
  sourceRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTodoInput {
  title: string;
  notes?: string;
  priority?: PriorityTier;
  dueAt?: string;
  remindAt?: string;
  recurrenceRule?: string;
  sourceType?: TaskSourceType;
  sourceRef?: string;
}

export interface UpdateTodoInput {
  title?: string;
  notes?: string;
  status?: TaskStatus;
  priority?: PriorityTier;
  dueAt?: string | null;
  remindAt?: string | null;
  snoozeUntil?: string | null;
  recurrenceRule?: string | null;
}

export interface ListTodosFilter {
  statuses?: TaskStatus[];
  priorities?: PriorityTier[];
  dueBefore?: string;
  limit?: number;
}

export interface TodoService {
  create(input: CreateTodoInput): Promise<TodoTask>;
  getById(id: string): Promise<TodoTask | null>;
  list(filter?: ListTodosFilter): Promise<TodoTask[]>;
  update(id: string, patch: UpdateTodoInput): Promise<TodoTask>;
  complete(id: string): Promise<TodoTask>;
  snooze(id: string, snoozeUntilIso: string): Promise<TodoTask>;
  cancel(id: string): Promise<TodoTask>;
  listDueReminders(nowIso?: string): Promise<TodoTask[]>;
  exportMarkdownView(): Promise<string>;
}

/**
 * Mail Sync Service contracts (`kimino.mail`).
 */
export type MailCategory = 'urgent' | 'action' | 'invoice' | 'newsletter' | 'noise';

export interface MailMessageSummary {
  id: string;
  accountId: string;
  uid: number;
  messageId: string;
  fromAddr: string;
  subject: string;
  receivedAt: string;
  category: MailCategory;
  summary?: string;
}

export interface MailMessageDetail extends MailMessageSummary {
  toAddrs: string[];
  ccAddrs: string[];
  sanitizedBody: string;
}

export interface MailDraftInput {
  accountId: string;
  to: string[];
  cc?: string[];
  subject: string;
  textBody: string;
  inReplyToMessageId?: string;
}

export interface MailDraftRecord extends MailDraftInput {
  draftId: string;
  createdAt: string;
}

export interface SendMailRequest {
  accountId: string;
  draftId?: string;
  to: string[];
  cc?: string[];
  subject: string;
  textBody: string;
}

export interface MailSyncService {
  syncNow(accountId?: string): Promise<{ fetched: number }>;
  listMessages(filter?: {
    accountId?: string;
    categories?: MailCategory[];
    limit?: number;
  }): Promise<MailMessageSummary[]>;
  getMessage(id: string): Promise<MailMessageDetail | null>;
  /** Safe operation: creates a draft without sending externally. */
  createDraft(input: MailDraftInput): Promise<MailDraftRecord>;
  /** Hard safety boundary: MUST consume an approved `'mail_send'` `ApprovalTicket`. */
  sendMail(request: SendMailRequest, approvalToken: string): Promise<{ messageId: string }>;
  /** Hard safety boundary: MUST consume an approved `'mail_delete'` `ApprovalTicket`. */
  deleteMail(id: string, approvalToken: string): Promise<void>;
}

/**
 * Calendar Sync Service contracts (`kimino.calendar`).
 */
export interface CalendarEventRecord {
  id: string;
  providerId: string;
  remoteUid?: string;
  etag?: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  description?: string;
  sourceTag?: string;
}

export interface CreateCalendarEventInput {
  providerId?: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  description?: string;
  sourceTag?: string;
}

export interface CalendarConflictReport {
  hasConflict: boolean;
  overlappingEvents: CalendarEventRecord[];
}

export interface CalendarSyncService {
  syncNow(providerId?: string): Promise<{ synced: number }>;
  listEvents(rangeStartIso: string, rangeEndIso: string, providerId?: string): Promise<CalendarEventRecord[]>;
  checkConflicts(
    startIso: string,
    endIso: string,
    excludeEventId?: string,
  ): Promise<CalendarConflictReport>;
  createEvent(input: CreateCalendarEventInput): Promise<CalendarEventRecord>;
  updateEvent(
    id: string,
    patch: Partial<CreateCalendarEventInput>,
  ): Promise<CalendarEventRecord>;
  deleteEvent(id: string): Promise<void>;
}

/**
 * Shared subscription intelligence records (`acg_events` & `billing_subscriptions`).
 */
export const ACG_GAME_IDS = ['wuthering_waves', 'genshin', 'zzz', 'hsr', 'other'] as const;
export type AcgGameId = (typeof ACG_GAME_IDS)[number];

export type AcgEventType =
  | 'livestream'
  | 'redemption_code'
  | 'concert_ticket'
  | 'web_event'
  | 'curated_lottery';

export interface AcgEventRecord {
  id: string;
  game: AcgGameId;
  eventType: AcgEventType;
  title: string;
  codes: string[];
  deadlineAt?: string;
  deeplinkUrl?: string;
  notifiedAt?: string;
  dedupKey: string;
}

export type BillingCycle = 'monthly' | 'quarterly' | 'yearly';

export interface BillingSubscriptionRecord {
  id: string;
  serviceName: string;
  amount: number;
  currency: string;
  cycle: BillingCycle;
  nextBillingAt: string;
  alertDaysBefore: number;
  status: 'active' | 'paused' | 'cancelled';
  lastInvoiceMailId?: string;
}
