import { randomBytes } from 'node:crypto';
import { Context, Service } from 'cordis';
import type {
  ApprovalActionType,
  ApprovalDecision,
  ApprovalNumericCode,
  ApprovalPromptOption,
  ApprovalServiceContract,
  ApprovalTicket,
  CreateApprovalTicketInput,
  ResolveApprovalByCallbackInput,
  ResolveApprovalByNumericReplyInput,
} from '../contracts/approval.js';
import type { ChannelId, JsonObject } from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';

export type ApprovalErrorCode =
  | 'TICKET_NOT_FOUND'
  | 'TICKET_EXPIRED'
  | 'TICKET_NOT_APPROVED'
  | 'TICKET_ALREADY_CONSUMED'
  | 'TICKET_ALREADY_RESOLVED'
  | 'ACTION_MISMATCH'
  | 'UNAUTHORIZED_SENDER'
  | 'INVALID_OPTION';

export class ApprovalRequiredError extends Error {
  readonly code: ApprovalErrorCode;
  readonly expectedAction?: ApprovalActionType;
  readonly token?: string;

  constructor(
    code: ApprovalErrorCode,
    message: string,
    details?: { expectedAction?: ApprovalActionType; token?: string },
  ) {
    super(message);
    this.name = 'ApprovalRequiredError';
    this.code = code;
    this.expectedAction = details?.expectedAction;
    this.token = details?.token;
  }
}

export function getDefaultApprovalOptions(actionType: ApprovalActionType): ApprovalPromptOption[] {
  if (actionType === 'worker_merge') {
    return [
      { code: '1', key: 'merge', label: '批准合入主分支', decision: 'approve' },
      { code: '2', key: 'keep_branch', label: '保留分支自查', decision: 'approve' },
      { code: '3', key: 'cancel', label: '取消并丢弃', decision: 'reject' },
    ];
  }
  return [
    { code: '1', key: 'approve', label: '批准执行', decision: 'approve' },
    { code: '2', key: 'revise', label: '补充要求 / 暂缓', decision: 'reject' },
    { code: '3', key: 'cancel', label: '取消', decision: 'reject' },
  ];
}

function cloneTicket<TPayload extends JsonObject>(
  ticket: ApprovalTicket<TPayload>,
): ApprovalTicket<TPayload> {
  return structuredClone(ticket);
}

export interface ApprovalServiceOptions {
  defaultTtlSeconds?: number;
  cleanupIntervalMs?: number;
  now?: () => Date;
}

/**
 * Cordis `Service` implementing `kimino.approval` — physical code-level safety gate
 * for sensitive external or state-mutating operations.
 */
export class ApprovalService extends Service implements ApprovalServiceContract {
  static inject = [] as const;

  private readonly tickets = new Map<string, ApprovalTicket>();
  private readonly creationOrder: string[] = [];
  private readonly defaultTtlSeconds: number;
  private readonly cleanupIntervalMs: number;
  private readonly nowFn: () => Date;

  constructor(ctx: Context, options: ApprovalServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.APPROVAL);
    const cfg = ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    this.defaultTtlSeconds =
      options.defaultTtlSeconds ?? cfg?.approval.defaultTtlSeconds ?? 1800;
    this.cleanupIntervalMs =
      options.cleanupIntervalMs ?? (cfg?.approval.cleanupIntervalSeconds ?? 60) * 1000;
    this.nowFn = options.now ?? (() => new Date());

    ctx.effect(() => {
      const timer = setInterval(() => {
        this.expireStaleTickets();
      }, this.cleanupIntervalMs);

      return () => {
        clearInterval(timer);
        this.tickets.clear();
        this.creationOrder.length = 0;
      };
    }, 'kimino.approval:expiration-sweeper');
  }

  createTicket<TPayload extends JsonObject = JsonObject>(
    input: CreateApprovalTicketInput<TPayload>,
  ): ApprovalTicket<TPayload> {
    const now = this.nowFn();
    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new RangeError(`ApprovalTicket ttlSeconds must be positive, got ${ttlSeconds}`);
    }

    const token = `apr_${randomBytes(24).toString('base64url')}`;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    const options =
      input.options && input.options.length > 0
        ? structuredClone(input.options)
        : getDefaultApprovalOptions(input.actionType);

    const ticket: ApprovalTicket<TPayload> = {
      token,
      actionType: input.actionType,
      summary: input.summary,
      payload: structuredClone(input.payload),
      options,
      status: 'pending',
      boundChannel: input.boundChannel,
      boundSenderId: input.boundSenderId,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    this.tickets.set(token, ticket as ApprovalTicket);
    this.creationOrder.push(token);

    const snapshot = cloneTicket(ticket);
    this.ctx.emit('kimino/approval-created', snapshot as ApprovalTicket);
    return snapshot;
  }

  getTicket(token: string): ApprovalTicket | undefined {
    this.checkSingleTicketExpiration(token);
    const ticket = this.tickets.get(token);
    return ticket ? cloneTicket(ticket) : undefined;
  }

  listPendingTickets(filter?: {
    channel?: ChannelId;
    senderId?: string;
    actionType?: ApprovalActionType;
  }): ApprovalTicket[] {
    this.expireStaleTickets();
    const results: ApprovalTicket[] = [];
    for (const token of this.creationOrder) {
      const ticket = this.tickets.get(token);
      if (!ticket || ticket.status !== 'pending') {
        continue;
      }
      if (filter?.actionType && ticket.actionType !== filter.actionType) {
        continue;
      }
      if (filter?.channel && ticket.boundChannel && ticket.boundChannel !== filter.channel) {
        continue;
      }
      if (
        filter?.senderId &&
        ticket.boundSenderId &&
        ticket.boundSenderId !== filter.senderId
      ) {
        continue;
      }
      results.push(cloneTicket(ticket));
    }
    return results;
  }

  resolveByCallback(input: ResolveApprovalByCallbackInput): ApprovalTicket {
    const ticket = this.tickets.get(input.token);
    if (!ticket) {
      throw new ApprovalRequiredError(
        'TICKET_NOT_FOUND',
        `Approval ticket not found: ${input.token}`,
        { token: input.token },
      );
    }

    this.checkSingleTicketExpiration(input.token);

    if (ticket.status === 'expired') {
      throw new ApprovalRequiredError(
        'TICKET_EXPIRED',
        `Approval ticket has expired: ${input.token}`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    if (ticket.status === 'consumed') {
      throw new ApprovalRequiredError(
        'TICKET_ALREADY_CONSUMED',
        `Approval ticket has already been consumed: ${input.token}`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    if (ticket.status !== 'pending') {
      throw new ApprovalRequiredError(
        'TICKET_ALREADY_RESOLVED',
        `Approval ticket is already resolved with status "${ticket.status}": ${input.token}`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    if (ticket.boundSenderId && ticket.boundSenderId !== input.senderId) {
      throw new ApprovalRequiredError(
        'UNAUTHORIZED_SENDER',
        `Sender "${input.senderId}" is not authorized to resolve ticket bound to "${ticket.boundSenderId}"`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    let decision: ApprovalDecision | undefined = input.decision;
    let selectedOptionKey: string | undefined = input.selectedOptionKey;

    if (selectedOptionKey) {
      const matched = ticket.options.find((opt) => opt.key === selectedOptionKey);
      if (!matched && !decision) {
        throw new ApprovalRequiredError(
          'INVALID_OPTION',
          `Unknown approval option key "${selectedOptionKey}" for ticket ${input.token}`,
          { expectedAction: ticket.actionType, token: input.token },
        );
      }
      if (matched) {
        decision = decision ?? matched.decision;
      }
    } else if (decision) {
      const matched = ticket.options.find((opt) => opt.decision === decision);
      selectedOptionKey = matched?.key ?? (decision === 'approve' ? 'approve' : 'cancel');
    } else {
      throw new ApprovalRequiredError(
        'INVALID_OPTION',
        `Either decision or selectedOptionKey must be provided when resolving ticket ${input.token}`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    if (!decision) {
      throw new ApprovalRequiredError(
        'INVALID_OPTION',
        `Could not determine approval decision for ticket ${input.token}`,
        { expectedAction: ticket.actionType, token: input.token },
      );
    }

    return this.applyResolution(ticket, {
      decision,
      selectedOptionKey: selectedOptionKey ?? (decision === 'approve' ? 'approve' : 'cancel'),
      channel: input.channel,
      senderId: input.senderId,
      note: input.note,
    });
  }

  resolveByNumericReply(
    input: ResolveApprovalByNumericReplyInput,
  ): ApprovalTicket | undefined {
    this.expireStaleTickets();

    const targetTicket = this.findLatestPendingTicketForNumericReply(
      input.channel,
      input.senderId,
    );
    if (!targetTicket) {
      return undefined;
    }

    const option = targetTicket.options.find(
      (opt): opt is ApprovalPromptOption & { code: ApprovalNumericCode } =>
        opt.code === input.code,
    );
    if (!option) {
      return undefined;
    }

    return this.applyResolution(targetTicket, {
      decision: option.decision,
      selectedOptionKey: option.key,
      channel: input.channel,
      senderId: input.senderId,
      note: input.note,
    });
  }

  consumeApprovedTicket<TPayload extends JsonObject = JsonObject>(
    token: string,
    expectedAction: ApprovalActionType,
  ): ApprovalTicket<TPayload> {
    if (!token || typeof token !== 'string') {
      throw new ApprovalRequiredError(
        'TICKET_NOT_FOUND',
        `Missing approval ticket token for action "${expectedAction}"`,
        { expectedAction },
      );
    }

    const ticket = this.tickets.get(token);
    if (!ticket) {
      throw new ApprovalRequiredError(
        'TICKET_NOT_FOUND',
        `Invalid or forged approval ticket token for action "${expectedAction}"`,
        { expectedAction, token },
      );
    }

    this.checkSingleTicketExpiration(token);

    if (ticket.actionType !== expectedAction) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket action mismatch: expected "${expectedAction}", got "${ticket.actionType}"`,
        { expectedAction, token },
      );
    }

    if (ticket.status === 'expired') {
      throw new ApprovalRequiredError(
        'TICKET_EXPIRED',
        `Approval ticket has expired for action "${expectedAction}"`,
        { expectedAction, token },
      );
    }

    if (ticket.status === 'consumed') {
      throw new ApprovalRequiredError(
        'TICKET_ALREADY_CONSUMED',
        `Approval ticket has already been consumed and cannot be replayed`,
        { expectedAction, token },
      );
    }

    if (ticket.status !== 'approved') {
      throw new ApprovalRequiredError(
        'TICKET_NOT_APPROVED',
        `Approval ticket status is "${ticket.status}" (must be "approved") for action "${expectedAction}"`,
        { expectedAction, token },
      );
    }

    ticket.status = 'consumed';
    ticket.consumedAt = this.nowFn().toISOString();

    const snapshot = cloneTicket(ticket as ApprovalTicket<TPayload>);
    this.ctx.emit('kimino/approval-consumed', snapshot as ApprovalTicket);
    return snapshot;
  }

  expireStaleTickets(now: Date = this.nowFn()): number {
    const nowMs = now.getTime();
    let expiredCount = 0;

    for (const ticket of this.tickets.values()) {
      if (
        (ticket.status === 'pending' || ticket.status === 'approved') &&
        Date.parse(ticket.expiresAt) <= nowMs
      ) {
        ticket.status = 'expired';
        expiredCount += 1;
      }
    }

    return expiredCount;
  }

  formatPlainTextPrompt(ticket: ApprovalTicket): string {
    const optionSummary = ticket.options
      .map((opt) => `回复 ${opt.code} ${opt.label}`)
      .join(' / ');
    return `【需确认：${ticket.actionType}】${ticket.summary}\n${optionSummary}`;
  }

  private checkSingleTicketExpiration(token: string): void {
    const ticket = this.tickets.get(token);
    if (!ticket) {
      return;
    }
    if (
      (ticket.status === 'pending' || ticket.status === 'approved') &&
      Date.parse(ticket.expiresAt) <= this.nowFn().getTime()
    ) {
      ticket.status = 'expired';
    }
  }

  private findLatestPendingTicketForNumericReply(
    channel: ChannelId,
    senderId: string,
  ): ApprovalTicket | undefined {
    let channelOnlyFallback: ApprovalTicket | undefined;
    let globalFallback: ApprovalTicket | undefined;

    for (let i = this.creationOrder.length - 1; i >= 0; i -= 1) {
      const token = this.creationOrder[i];
      if (!token) continue;
      const ticket = this.tickets.get(token);
      if (!ticket || ticket.status !== 'pending') {
        continue;
      }

      // Never allow another sender to hijack a sender-bound ticket
      if (ticket.boundSenderId && ticket.boundSenderId !== senderId) {
        continue;
      }

      if (ticket.boundChannel === channel && ticket.boundSenderId === senderId) {
        return ticket;
      }

      if (!channelOnlyFallback && ticket.boundChannel === channel && !ticket.boundSenderId) {
        channelOnlyFallback = ticket;
      }

      if (!globalFallback && !ticket.boundChannel) {
        globalFallback = ticket;
      }
    }

    return channelOnlyFallback ?? globalFallback;
  }

  private applyResolution(
    ticket: ApprovalTicket,
    resolution: {
      decision: ApprovalDecision;
      selectedOptionKey: string;
      channel: ChannelId;
      senderId: string;
      note?: string;
    },
  ): ApprovalTicket {
    ticket.status = resolution.decision === 'approve' ? 'approved' : 'rejected';
    ticket.resolvedAt = this.nowFn().toISOString();
    ticket.resolvedByChannel = resolution.channel;
    ticket.resolvedBySenderId = resolution.senderId;
    ticket.selectedOptionKey = resolution.selectedOptionKey;
    if (resolution.note !== undefined) {
      ticket.resolutionNote = resolution.note;
    }

    const snapshot = cloneTicket(ticket);
    this.ctx.emit('kimino/approval-resolved', snapshot);
    return snapshot;
  }
}
