import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequiredError,
  KiminoHost,
  TRUSTED_LOCAL_APPROVAL_PRINCIPALS,
  type ApprovalPersistenceAdapter,
  type ApprovalTicket,
  type ApprovalTicketPersistenceRecord,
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

  it('allows trusted local control-plane principals (webui-local / cli-local) to resolve IM-bound tickets while blocking external IM sender hijacking', () => {
    expect(TRUSTED_LOCAL_APPROVAL_PRINCIPALS.has('cli-local')).toBe(true);
    expect(TRUSTED_LOCAL_APPROVAL_PRINCIPALS.has('webui-local')).toBe(true);

    const feishuTicket = host.approval.createTicket({
      actionType: 'soul_edit',
      summary: 'Apply SOUL.md persona refinement proposal',
      payload: { proposalId: 'prop_webui_1' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_owner',
    });

    // External IM attacker with a different senderId MUST still be blocked
    expect(() =>
      host.approval.resolveByCallback({
        token: feishuTicket.token,
        decision: 'approve',
        channel: 'feishu',
        senderId: 'ou_group_bystander',
      }),
    ).toThrowError(ApprovalRequiredError);

    // External IM attacker spoofing senderId === 'webui-local' on an external IM channel MUST be blocked
    expect(() =>
      host.approval.resolveByCallback({
        token: feishuTicket.token,
        decision: 'approve',
        channel: 'telegram',
        senderId: 'webui-local',
      }),
    ).toThrowError(ApprovalRequiredError);

    // Unrecognized principal on webui channel MUST also be blocked
    expect(() =>
      host.approval.resolveByCallback({
        token: feishuTicket.token,
        decision: 'approve',
        channel: 'webui',
        senderId: 'webui-anonymous',
      }),
    ).toThrowError(ApprovalRequiredError);

    // Trusted local WebUI principal ('webui', 'webui-local') resolves Feishu-bound ticket cleanly
    const resolvedByWebui = host.approval.resolveByCallback({
      token: feishuTicket.token,
      decision: 'approve',
      channel: 'webui',
      senderId: 'webui-local',
    });
    expect(resolvedByWebui.status).toBe('approved');
    expect(resolvedByWebui.resolvedByChannel).toBe('webui');
    expect(resolvedByWebui.resolvedBySenderId).toBe('webui-local');

    const consumed = host.approval.consumeApprovedTicket(feishuTicket.token, 'soul_edit');
    expect(consumed.status).toBe('consumed');

    // Numeric reply cross-channel resolution: external IM stranger blocked, cli-local allowed
    const wxBoundTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: 'Merge branch feat/core-hardening',
      payload: { taskId: 'wrk_77' },
      boundChannel: 'weixin-official',
      boundSenderId: 'wxid_owner_1',
    });

    expect(
      host.approval.resolveByNumericReply({
        channel: 'qq-official',
        senderId: 'cli-local',
        code: '1',
      }),
    ).toBeUndefined();

    const resolvedByCliNumeric = host.approval.resolveByNumericReply({
      channel: 'cli',
      senderId: 'cli-local',
      code: '1',
    });
    expect(resolvedByCliNumeric?.status).toBe('approved');
    expect(resolvedByCliNumeric?.selectedOptionKey).toBe('merge');
    expect(resolvedByCliNumeric?.resolvedByChannel).toBe('cli');
    expect(resolvedByCliNumeric?.resolvedBySenderId).toBe('cli-local');
  });

  it('hydrates unexpired tickets across restart via ApprovalPersistenceAdapter, marks stale ones expired, and detaches cleanly', async () => {
    const backingStore = new Map<string, ApprovalTicketPersistenceRecord>();
    let upsertCallsAfterDetach = 0;
    let detached = false;

    const adapter: ApprovalPersistenceAdapter = {
      loadAll() {
        return Array.from(backingStore.values(), (rec) => structuredClone(rec));
      },
      upsert(record) {
        if (detached) {
          upsertCallsAfterDetach += 1;
        }
        backingStore.set(record.token, structuredClone(record));
      },
    };

    const detach1 = host.approval.attachPersistence(adapter);

    const survivingPending = host.approval.createTicket({
      actionType: 'mail_send',
      summary: 'Send quarterly report draft',
      payload: { draftId: 'd_survive' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner_1',
      ttlSeconds: 600,
    });

    const survivingApproved = host.approval.createTicket({
      actionType: 'worker_plan',
      summary: 'Execute approved plan in worktree',
      payload: { taskId: 't_approved' },
      ttlSeconds: 600,
    });
    host.approval.resolveByCallback({
      token: survivingApproved.token,
      decision: 'approve',
      channel: 'cli',
      senderId: 'cli-local',
    });

    const expiringOffline = host.approval.createTicket({
      actionType: 'mail_delete',
      summary: 'Delete spam message',
      payload: { mailId: 'm_short' },
      ttlSeconds: 30,
    });

    expect(backingStore.get(survivingPending.token)?.status).toBe('pending');
    expect(backingStore.get(survivingApproved.token)?.status).toBe('approved');
    expect(backingStore.get(expiringOffline.token)?.status).toBe('pending');

    detach1();
    await host.stop();

    // Advance clock by 45s while daemon is offline so `expiringOffline` expires
    currentTimeMs += 45_000;

    host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
      approvalOptions: {
        defaultTtlSeconds: 300,
        cleanupIntervalMs: 30_000,
        now: () => new Date(currentTimeMs),
      },
    });
    await host.start();

    const detach2 = host.approval.attachPersistence(adapter);

    // Offline-expired ticket was marked `expired` in storage and NOT hydrated as active
    expect(backingStore.get(expiringOffline.token)?.status).toBe('expired');
    expect(host.approval.getTicket(expiringOffline.token)).toBeUndefined();

    // Unexpired pending ticket is hydrated and can be resolved & consumed
    const pendingList = host.approval.listPendingTickets();
    expect(pendingList.map((t) => t.token)).toEqual([survivingPending.token]);

    host.approval.resolveByCallback({
      token: survivingPending.token,
      decision: 'approve',
      channel: 'webui',
      senderId: 'webui-local',
    });
    expect(backingStore.get(survivingPending.token)?.status).toBe('approved');

    host.approval.consumeApprovedTicket(survivingPending.token, 'mail_send');
    expect(backingStore.get(survivingPending.token)?.status).toBe('consumed');

    // Unexpired pre-approved ticket can be consumed immediately after restart
    const consumedAfterRestart = host.approval.consumeApprovedTicket<{ taskId: string }>(
      survivingApproved.token,
      'worker_plan',
    );
    expect(consumedAfterRestart.payload.taskId).toBe('t_approved');
    expect(backingStore.get(survivingApproved.token)?.status).toBe('consumed');

    // Detaching adapter prevents any subsequent writes (e.g. after storage plugin unloads)
    detach2();
    detached = true;

    host.approval.createTicket({
      actionType: 'soul_edit',
      summary: 'Post-detach in-memory ticket',
      payload: { proposalId: 'p_mem' },
    });
    expect(upsertCallsAfterDetach).toBe(0);
  });
});
