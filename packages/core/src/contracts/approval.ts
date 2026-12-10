import type { ChannelId, JsonObject } from './common.js';

/**
 * Sensitive side-effect actions physically gated by `ApprovalService`.
 */
export const APPROVAL_ACTION_TYPES = [
  'mail_send',
  'mail_delete',
  'soul_edit',
  'worker_plan',
  'worker_high_risk',
  'worker_merge',
] as const;

export type ApprovalActionType = (typeof APPROVAL_ACTION_TYPES)[number];

export const APPROVAL_TICKET_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'consumed',
  'expired',
] as const;

export type ApprovalTicketStatus = (typeof APPROVAL_TICKET_STATUSES)[number];

export type ApprovalNumericCode = '1' | '2' | '3';

export type ApprovalDecision = 'approve' | 'reject';

export interface ApprovalPromptOption {
  /** Short numeric reply code (`'1' | '2' | '3'`) for plain-text channels (WeChat / QQ). */
  code: ApprovalNumericCode;
  /** Semantic option key (e.g., `'approve' | 'keep_branch' | 'revise' | 'cancel'`). */
  key: string;
  /** Human-readable button / prompt label. */
  label: string;
  /** Whether selecting this option marks the ticket `'approved'` or `'rejected'`. */
  decision: ApprovalDecision;
}

export interface ApprovalTicket<TPayload extends JsonObject = JsonObject> {
  token: string;
  actionType: ApprovalActionType;
  summary: string;
  payload: TPayload;
  options: ApprovalPromptOption[];
  status: ApprovalTicketStatus;
  boundChannel?: ChannelId;
  boundSenderId?: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedByChannel?: ChannelId;
  resolvedBySenderId?: string;
  selectedOptionKey?: string;
  resolutionNote?: string;
  consumedAt?: string;
}

export interface CreateApprovalTicketInput<TPayload extends JsonObject = JsonObject> {
  actionType: ApprovalActionType;
  summary: string;
  payload: TPayload;
  ttlSeconds?: number;
  boundChannel?: ChannelId;
  boundSenderId?: string;
  options?: ApprovalPromptOption[];
}

export interface ResolveApprovalByCallbackInput {
  token: string;
  decision?: ApprovalDecision;
  selectedOptionKey?: string;
  channel: ChannelId;
  senderId: string;
  note?: string;
}

export interface ResolveApprovalByNumericReplyInput {
  channel: ChannelId;
  senderId: string;
  code: ApprovalNumericCode;
  note?: string;
}

export interface ApprovalTicketPersistenceRecord {
  token: string;
  actionType: ApprovalActionType;
  summary: string;
  payload: JsonObject;
  options: ApprovalPromptOption[];
  status: ApprovalTicketStatus;
  boundChannel?: ChannelId;
  boundSenderId?: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedByChannel?: ChannelId;
  resolvedBySenderId?: string;
  selectedOptionKey?: string;
  resolutionNote?: string;
  consumedAt?: string;
}

export interface ApprovalPersistenceAdapter {
  loadAll(): ApprovalTicketPersistenceRecord[];
  upsert(record: ApprovalTicketPersistenceRecord): void;
  deleteExpired?(beforeIso: string): void;
}

/**
 * `kimino.approval` — Cryptographically random one-time `ApprovalTicket` creation,
 * button callback & numeric reply (`1 / 2 / 3`) resolution, and physical consumption check.
 */
export interface ApprovalServiceContract {
  createTicket<TPayload extends JsonObject = JsonObject>(
    input: CreateApprovalTicketInput<TPayload>,
  ): ApprovalTicket<TPayload>;
  getTicket(token: string): ApprovalTicket | undefined;
  listPendingTickets(filter?: {
    channel?: ChannelId;
    senderId?: string;
    actionType?: ApprovalActionType;
  }): ApprovalTicket[];
  resolveByCallback(input: ResolveApprovalByCallbackInput): ApprovalTicket;
  resolveByNumericReply(input: ResolveApprovalByNumericReplyInput): ApprovalTicket | undefined;
  /**
   * Verifies that `token` exists, matches `expectedAction`, has not expired,
   * has been explicitly `'approved'`, and has never been consumed before.
   * Atomically marks the ticket `'consumed'` or throws `ApprovalRequiredError`.
   */
  consumeApprovedTicket<TPayload extends JsonObject = JsonObject>(
    token: string,
    expectedAction: ApprovalActionType,
  ): ApprovalTicket<TPayload>;
  expireStaleTickets(now?: Date): number;
  formatPlainTextPrompt(ticket: ApprovalTicket): string;
  attachPersistence(adapter: ApprovalPersistenceAdapter): () => void;
}
