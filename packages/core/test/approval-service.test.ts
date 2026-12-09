import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequiredError,
  KiminoHost,
  type ApprovalTicket,
} from '../src/index.js';

describe('ApprovalService Physical Security Gate', () => {
  let currentTimeMs = Date.parse('2026-12-09T10:00:00.000Z');
  let host: KiminoHost;

  beforeEach(async () => {
    currentTimeMs = Date.parse('2026-12-09T10:00:00.000Z');
    host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
      approvalOptions: {
        defaultTtlSeconds: 300,
        cleanupIntervalMs: 30_000,
        now: () => new Date(currentTimeMs),
      },
    });
    await host.start();
  });

  afterEach(async () => {
    await host.stop();
  });

  it('creates cryptographically random tickets, resolves rich callbacks, and enforces one-time consumption', () => {
    const createdEvents: ApprovalTicket[] = [];
    const resolvedEvents: ApprovalTicket[] = [];
    const consumedEvents: ApprovalTicket[] = [];

    host.ctx.on('kimino/approval-created', (t) => createdEvents.push(t));
    host.ctx.on('kimino/approval-resolved', (t) => resolvedEvents.push(t));
    host.ctx.on('kimino/approval-consumed', (t) => consumedEvents.push(t));

    const ticket = host.approval.createTicket({
      actionType: 'mail_send',
      summary: 'Send reply email to team@example.com',
      payload: { draftId: 'draft_42', to: ['team@example.com'] },
      boundChannel: 'feishu',
      boundSenderId: 'ou_user_1',
    });

    expect(ticket.token).toMatch(/^apr_[A-Za-z0-9_-]{32}$/);
    expect(ticket.status).toBe('pending');
    expect(createdEvents).toHaveLength(1);

    // Attempting to consume before approval MUST throw TICKET_NOT_APPROVED
    expect(() =>
      host.approval.consumeApprovedTicket(ticket.token, 'mail_send'),
    ).toThrowError(ApprovalRequiredError);

    try {
      host.approval.consumeApprovedTicket(ticket.token, 'mail_send');
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect((err as ApprovalRequiredError).code).toBe('TICKET_NOT_APPROVED');
    }

    // Unauthorized sender cannot resolve bound ticket
    expect(() =>
      host.approval.resolveByCallback({
        token: ticket.token,
        decision: 'approve',
        channel: 'feishu',
        senderId: 'ou_attacker',
      }),
    ).toThrowError(ApprovalRequiredError);

    // Authorized callback resolution succeeds
    const approved = host.approval.resolveByCallback({
      token: ticket.token,
      decision: 'approve',
      channel: 'feishu',
      senderId: 'ou_user_1',
    });
    expect(approved.status).toBe('approved');
    expect(approved.selectedOptionKey).toBe('approve');
    expect(resolvedEvents).toHaveLength(1);

    // Action mismatch (replaying mail_send ticket for soul_edit) MUST throw ACTION_MISMATCH
    try {
      host.approval.consumeApprovedTicket(ticket.token, 'soul_edit');
      expect.unreachable('Should have rejected mismatched action');
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect((err as ApprovalRequiredError).code).toBe('ACTION_MISMATCH');
    }

    // First valid consumption succeeds and returns payload
    const consumed = host.approval.consumeApprovedTicket<{ draftId: string }>(
      ticket.token,
      'mail_send',
    );
    expect(consumed.status).toBe('consumed');
    expect(consumed.payload.draftId).toBe('draft_42');
    expect(consumedEvents).toHaveLength(1);

    // Second replay MUST throw TICKET_ALREADY_CONSUMED
    try {
      host.approval.consumeApprovedTicket(ticket.token, 'mail_send');
      expect.unreachable('Should have rejected replay consumption');
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect((err as ApprovalRequiredError).code).toBe('TICKET_ALREADY_CONSUMED');
    }
  });

  it('maps plain-text short numeric replies (1 / 2 / 3) for WeChat & QQ channels accurately', () => {
    const mergeTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: 'Merge agy branch feat/acg-radar (+180 -12, all tests green)',
      payload: { taskId: 'task_99', branch: 'feat/acg-radar' },
      boundChannel: 'weixin-official',
      boundSenderId: 'wx_family_01',
    });

    const promptText = host.approval.formatPlainTextPrompt(mergeTicket);
    expect(promptText).toContain('回复 1 批准合入主分支');
    expect(promptText).toContain('回复 2 保留分支自查');
    expect(promptText).toContain('回复 3 取消并丢弃');

    // Stranger reply on WeChat does not match sender-bound ticket
    const hijackAttempt = host.approval.resolveByNumericReply({
      channel: 'weixin-official',
      senderId: 'wx_stranger',
      code: '1',
    });
    expect(hijackAttempt).toBeUndefined();

    // Reply "2" on worker_merge approves with selectedOptionKey === 'keep_branch'
    const resolvedMerge = host.approval.resolveByNumericReply({
      channel: 'weixin-official',
      senderId: 'wx_family_01',
      code: '2',
    });
    expect(resolvedMerge?.status).toBe('approved');
    expect(resolvedMerge?.selectedOptionKey).toBe('keep_branch');

    const consumedMerge = host.approval.consumeApprovedTicket(
      mergeTicket.token,
      'worker_merge',
    );
    expect(consumedMerge.selectedOptionKey).toBe('keep_branch');

    // Reply "3" on QQ cancels / rejects a soul_edit ticket
    const soulTicket = host.approval.createTicket({
      actionType: 'soul_edit',
      summary: 'Propose minor SOUL.md wording update',
      payload: { proposalId: 'prop_1' },
      boundChannel: 'qq-official',
      boundSenderId: 'qq_owner_1',
    });

    const rejectedSoul = host.approval.resolveByNumericReply({
      channel: 'qq-official',
      senderId: 'qq_owner_1',
      code: '3',
    });
    expect(rejectedSoul?.status).toBe('rejected');
    expect(rejectedSoul?.selectedOptionKey).toBe('cancel');

    expect(() =>
      host.approval.consumeApprovedTicket(soulTicket.token, 'soul_edit'),
    ).toThrowError(ApprovalRequiredError);
  });

  it('rejects forged tokens and expires stale pending or unconsumed approved tickets', () => {
    // Forged token check
    try {
      host.approval.consumeApprovedTicket('apr_forged_token_by_prompt_injection', 'mail_delete');
      expect.unreachable('Should reject forged token');
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect((err as ApprovalRequiredError).code).toBe('TICKET_NOT_FOUND');
    }

    const ticket = host.approval.createTicket({
      actionType: 'worker_high_risk',
      summary: 'Run database migration script',
      payload: { command: 'pnpm migrate' },
      ttlSeconds: 60,
    });

    host.approval.resolveByCallback({
      token: ticket.token,
      decision: 'approve',
      channel: 'telegram',
      senderId: 'tg_1',
    });

    // Advance simulated clock past 60s TTL
    currentTimeMs += 61_000;

    try {
      host.approval.consumeApprovedTicket(ticket.token, 'worker_high_risk');
      expect.unreachable('Should reject expired ticket');
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect((err as ApprovalRequiredError).code).toBe('TICKET_EXPIRED');
    }

    expect(host.approval.getTicket(ticket.token)?.status).toBe('expired');
  });
});
