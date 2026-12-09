import { randomUUID } from 'node:crypto';
import {
  ApprovalRequiredError,
  Context,
  KIMINO_SERVICES,
  Service,
  type ApprovalActionType,
  type ApprovalServiceContract,
  type ApprovalTicket,
  type JsonObject,
  type KiminoConfig,
  type MailCategory,
  type MailDraftInput,
  type MailDraftRecord,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailSyncService,
  type ProactiveNotificationCandidate,
  type SendMailRequest,
} from '@kimino/core';
import {
  buildRfc822DraftMime,
  defaultImapClientFactory,
  defaultSmtpClientFactory,
} from './clients.js';
import {
  resolveMailAccountConfig,
  validateImapCredentials,
  validateSmtpCredentials,
} from './credentials.js';
import { parseAndSanitizeRawEmail, triageIncomingEmail } from './parser-triage.js';
import { MailSqliteRepository } from './storage.js';
import type {
  ImapClientFactory,
  ImapClientLike,
  ImapExistsEvent,
  ImapFetchedRawMessage,
  ImapMailServiceOptions,
  RequestMailApprovalOptions,
  ResolvedMailAccount,
  SmtpClientFactory,
  SmtpTransportLike,
} from './types.js';

interface ManagedImapSession {
  account: ResolvedMailAccount;
  client: ImapClientLike;
  connected: boolean;
  closing: boolean;
}

function normalizeEmailList(addrs: readonly string[]): string[] {
  return addrs.map((a) => a.trim().toLowerCase()).filter(Boolean);
}

function sameEmailList(a: readonly string[], b: readonly string[]): boolean {
  const normA = normalizeEmailList(a);
  const normB = normalizeEmailList(b);
  if (normA.length !== normB.length) {
    return false;
  }
  return normA.every((val, idx) => val === normB[idx]);
}

async function safeCloseImapClient(client: ImapClientLike): Promise<void> {
  try {
    client.removeAllListeners?.();
  } catch {
    // Ignore listener cleanup errors
  }
  try {
    await client.logout();
  } catch {
    // Fall through to hard close
  }
  try {
    client.close();
  } catch {
    // Ignore socket close errors
  }
}

/**
 * `ImapMailService` (`kimino.mail`) — Universal multi-account `imapflow` incremental sync
 * & `IDLE` real-time listener, `mailparser` + `<untrusted_external_content>` prompt-injection
 * isolation gateway, `fast`-slot smart triage, and physical code-level `ApprovalService`
 * outbound/delete lock.
 */
export class ImapMailService extends Service implements MailSyncService {
  static inject = [
    KIMINO_SERVICES.CONFIG,
    KIMINO_SERVICES.HEALTH,
    KIMINO_SERVICES.APPROVAL,
  ] as const;

  readonly repo: MailSqliteRepository;

  private readonly options: ImapMailServiceOptions;
  private readonly config: KiminoConfig;
  private readonly env: Record<string, string | undefined>;
  private readonly imapClientFactory: ImapClientFactory;
  private readonly smtpClientFactory: SmtpClientFactory;
  private readonly nowFn: () => Date;
  private readonly autoStartIdle: boolean;
  private readonly appendDraftsToImap: boolean;
  private readonly draftsFolder: string;
  private readonly autoCreateActionTodos: boolean;
  private readonly maxIdleTimeMs: number;

  private readonly accounts = new Map<string, ResolvedMailAccount>();
  private readonly sessions = new Map<string, ManagedImapSession>();
  private readonly smtpTransports = new Map<string, SmtpTransportLike>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly idleYieldTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly accountSyncQueues = new Map<string, Promise<unknown>>();

  private startupPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(ctx: Context, options: ImapMailServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.MAIL);
    this.options = options;

    const cfg = options.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    if (!cfg) {
      throw new Error(
        'ImapMailService requires `kimino.config` on Context or explicit `options.config`',
      );
    }

    this.config = cfg;
    this.env = options.env ?? process.env;
    this.imapClientFactory = options.imapClientFactory ?? defaultImapClientFactory;
    this.smtpClientFactory = options.smtpClientFactory ?? defaultSmtpClientFactory;
    this.nowFn = options.now ?? (() => new Date());
    this.autoStartIdle = options.autoStartIdle ?? true;
    this.appendDraftsToImap = options.appendDraftsToImap ?? false;
    this.draftsFolder = options.draftsFolder ?? 'Drafts';
    this.autoCreateActionTodos = options.autoCreateActionTodos ?? true;
    this.maxIdleTimeMs = options.maxIdleTimeMs ?? 25 * 60 * 1000;

    for (const rawAcc of this.config.mail.accounts) {
      const resolved = resolveMailAccountConfig(rawAcc, this.env);
      this.accounts.set(resolved.id, resolved);
    }

    this.repo = new MailSqliteRepository({
      ctx,
      dbPath: options.dbPath,
      config: this.config,
    });

    ctx.effect(() => {
      if (this.config.mail.enabled && this.autoStartIdle) {
        this.startupPromise = this.startBackgroundLoops();
      }
      return async () => {
        await this.disposeService();
      };
    }, 'pim-mail-imap:lifecycle');
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get activeIdleAccountIds(): string[] {
    return Array.from(this.sessions.entries())
      .filter(([, s]) => s.connected && !s.closing)
      .map(([id]) => id);
  }

  get pendingReconnectCount(): number {
    return this.reconnectTimers.size;
  }

  get activePollTimerCount(): number {
    return this.pollTimers.size + this.idleYieldTimers.size;
  }

  /**
   * Awaits initial background IDLE startup attempts when `autoStartIdle` is enabled.
   */
  async waitForIdleStartup(): Promise<void> {
    if (this.startupPromise) {
      await this.startupPromise;
    }
  }

  /**
   * Creates an `ApprovalTicket` (`actionType: 'mail_send'`) bound to the exact
   * recipients, subject, body, accountId, and optional draftId of `request`.
   */
  requestSendApproval(
    request: SendMailRequest,
    options: RequestMailApprovalOptions = {},
  ): ApprovalTicket {
    const approval = this.requireApprovalService('mail_send');
    const payload: JsonObject = {
      accountId: request.accountId,
      ...(request.draftId ? { draftId: request.draftId } : {}),
      to: [...request.to],
      cc: [...(request.cc ?? [])],
      subject: request.subject,
      textBody: request.textBody,
    };

    return approval.createTicket({
      actionType: 'mail_send',
      summary: `发送外部邮件至 ${request.to.join(', ')}｜主题：${request.subject}`,
      payload,
      ...(options.boundChannel ? { boundChannel: options.boundChannel } : {}),
      ...(options.boundSenderId ? { boundSenderId: options.boundSenderId } : {}),
      ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    });
  }

  /**
   * Creates an `ApprovalTicket` (`actionType: 'mail_delete'`) bound to `mailId`.
   */
  requestDeleteApproval(
    mailId: string,
    options: RequestMailApprovalOptions = {},
  ): ApprovalTicket {
    const approval = this.requireApprovalService('mail_delete');
    const existing = this.repo.getMessage(mailId);
    const label = existing
      ? `${existing.subject || '(无主题)'} (from ${existing.fromAddr})`
      : mailId;

    return approval.createTicket({
      actionType: 'mail_delete',
      summary: `删除邮件：${label}`,
      payload: { mailId },
      ...(options.boundChannel ? { boundChannel: options.boundChannel } : {}),
      ...(options.boundSenderId ? { boundSenderId: options.boundSenderId } : {}),
      ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    });
  }

  /**
   * Hard physical outbound safety boundary (`AGENTS.md` §6.1):
   * Line 1 MUST consume an explicitly user-approved `'mail_send'` `ApprovalTicket`
   * and verify payload integrity BEFORE touching any SMTP client or network socket.
   */
  async sendMail(
    request: SendMailRequest,
    approvalToken: string,
  ): Promise<{ messageId: string }> {
    const approval = this.requireApprovalService('mail_send', approvalToken);
    const ticket = approval.consumeApprovedTicket(approvalToken, 'mail_send');
    this.verifySendTicketIntegrity(ticket, request, approvalToken);

    if (!request.to || request.to.length === 0) {
      throw new Error('sendMail requires at least one recipient in `to`');
    }

    const account = this.getRequiredAccount(request.accountId);
    const smtpCredError = validateSmtpCredentials(account);
    if (smtpCredError) {
      this.reportAccountDegraded(account.id, new Error(smtpCredError));
      throw new Error(smtpCredError);
    }

    let inReplyTo: string | undefined;
    if (request.draftId) {
      const storedDraft = this.repo.getDraft(request.draftId);
      inReplyTo = storedDraft?.inReplyToMessageId;
    }

    const transport = await this.getOrCreateSmtpTransport(account);
    const fromAddr = account.email || account.smtp!.user;

    const result = await transport.sendMail({
      from: fromAddr,
      to: [...request.to],
      ...(request.cc && request.cc.length > 0 ? { cc: [...request.cc] } : {}),
      subject: request.subject,
      text: request.textBody,
      ...(inReplyTo ? { inReplyTo } : {}),
    });

    return {
      messageId:
        result.messageId && result.messageId.trim().length > 0
          ? result.messageId.trim()
          : `<sent-${randomUUID()}@${account.id}>`,
    };
  }

  /**
   * Hard physical deletion safety boundary (`AGENTS.md` §6.1):
   * Line 1 MUST consume an explicitly user-approved `'mail_delete'` `ApprovalTicket`
   * BEFORE deleting any remote IMAP or local SQLite email record.
   */
  async deleteMail(id: string, approvalToken: string): Promise<void> {
    const approval = this.requireApprovalService('mail_delete', approvalToken);
    const ticket = approval.consumeApprovedTicket(approvalToken, 'mail_delete');
    this.verifyDeleteTicketIntegrity(ticket, id, approvalToken);

    const row = this.repo.getMessageRow(id);
    if (!row) {
      throw new Error(`Mail message not found: ${id}`);
    }

    const account = this.accounts.get(row.account_id);
    if (account && validateImapCredentials(account) === null) {
      await this.runAccountSerialized(account.id, async () => {
        await this.withAccountImapClient(account, async (client) => {
          if (typeof client.messageDelete !== 'function') {
            return;
          }
          const lock = await client.getMailboxLock(row.folder);
          try {
            await client.messageDelete([row.uid], { uid: true });
          } finally {
            lock.release();
          }
        });
      });
    }

    this.repo.deleteMessage(id);
  }

  /**
   * Safe operation: persists a draft locally (and optionally appends `\\Draft` to IMAP `Drafts`)
   * without ever transmitting externally over SMTP.
   */
  async createDraft(input: MailDraftInput): Promise<MailDraftRecord> {
    if (!input.accountId || input.accountId.trim().length === 0) {
      throw new Error('createDraft requires `accountId`');
    }
    if (!input.to || input.to.length === 0) {
      throw new Error('createDraft requires at least one recipient in `to`');
    }

    const now = this.nowFn();
    const draftId = `draft_${randomUUID()}`;
    const record: MailDraftRecord = {
      draftId,
      accountId: input.accountId.trim(),
      to: input.to.map((addr) => addr.trim()).filter(Boolean),
      ...(input.cc && input.cc.length > 0
        ? { cc: input.cc.map((addr) => addr.trim()).filter(Boolean) }
        : {}),
      subject: input.subject,
      textBody: input.textBody,
      ...(input.inReplyToMessageId
        ? { inReplyToMessageId: input.inReplyToMessageId }
        : {}),
      createdAt: now.toISOString(),
    };

    let remoteMeta: { folder?: string; uid?: number } | undefined;
    const account = this.accounts.get(record.accountId);
    if (
      this.appendDraftsToImap &&
      account &&
      account.enabled &&
      validateImapCredentials(account) === null
    ) {
      try {
        const appendedUid = await this.runAccountSerialized(account.id, async () => {
          return await this.withAccountImapClient(account, async (client) => {
            if (typeof client.append !== 'function') {
              return undefined;
            }
            const mime = buildRfc822DraftMime(
              account.email || account.imap.user,
              record,
              now,
              draftId,
            );
            const res = await client.append(
              this.draftsFolder,
              mime,
              ['\\Draft', '\\Seen'],
              now,
            );
            return res && typeof res.uid === 'number' ? res.uid : undefined;
          });
        });
        remoteMeta = {
          folder: this.draftsFolder,
          ...(appendedUid !== undefined ? { uid: appendedUid } : {}),
        };
      } catch (error) {
        // Isolate remote Drafts folder append error; local draft persistence still succeeds safely
        this.reportAccountDegraded(account.id, error);
      }
    }

    return this.repo.saveDraft(record, remoteMeta);
  }

  getDraft(draftId: string): MailDraftRecord | null {
    return this.repo.getDraft(draftId);
  }

  listDrafts(accountId?: string): MailDraftRecord[] {
    return this.repo.listDrafts(accountId);
  }

  async listMessages(filter?: {
    accountId?: string;
    categories?: MailCategory[];
    limit?: number;
  }): Promise<MailMessageSummary[]> {
    return this.repo.listMessages(filter);
  }

  async getMessage(id: string): Promise<MailMessageDetail | null> {
    return this.repo.getMessage(id);
  }

  /**
   * Runs incremental UID-watermarked sync across either a specific `accountId`
   * or all enabled mail accounts, isolating per-account credential/network errors.
   */
  async syncNow(accountId?: string): Promise<{ fetched: number }> {
    if (this.disposed) {
      return { fetched: 0 };
    }

    let targets: ResolvedMailAccount[];
    if (accountId) {
      targets = [this.getRequiredAccount(accountId)];
    } else {
      targets = Array.from(this.accounts.values()).filter((acc) => acc.enabled);
    }

    let totalFetched = 0;

    for (const account of targets) {
      const credError = validateImapCredentials(account);
      if (credError) {
        this.reportAccountDegraded(account.id, new Error(credError));
        continue;
      }

      try {
        const fetched = await this.runAccountSerialized(account.id, async () => {
          return await this.withAccountImapClient(account, async (client) => {
            return await this.syncAccountFoldersWithClient(account, client, account.folders);
          });
        });
        totalFetched += fetched;
        this.reportAccountHealthy(
          account.id,
          `Incremental sync succeeded (${fetched} new message(s))`,
        );
      } catch (error) {
        this.reportAccountDegraded(account.id, error);
      }
    }

    return { fetched: totalFetched };
  }

  private async startBackgroundLoops(): Promise<void> {
    const enabledAccounts = Array.from(this.accounts.values()).filter((a) => a.enabled);
    const startupTasks = enabledAccounts.map(async (account) => {
      const credError = validateImapCredentials(account);
      if (credError) {
        this.reportAccountDegraded(account.id, new Error(credError));
        return;
      }

      this.installFallbackPoller(account);
      await this.connectAndStartIdle(account);
    });

    await Promise.allSettled(startupTasks);
  }

  private installFallbackPoller(account: ResolvedMailAccount): void {
    if (this.disposed || this.pollTimers.has(account.id)) {
      return;
    }
    const intervalMs = Math.max(1, this.config.mail.pollFallbackMinutes) * 60_000;
    const timer = setInterval(() => {
      if (this.disposed) {
        return;
      }
      void this.syncNow(account.id);
    }, intervalMs);
    this.pollTimers.set(account.id, timer);
  }

  private async connectAndStartIdle(account: ResolvedMailAccount): Promise<void> {
    if (this.disposed) {
      return;
    }

    const existingTimer = this.reconnectTimers.get(account.id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.reconnectTimers.delete(account.id);
    }

    let client: ImapClientLike;
    try {
      client = await this.imapClientFactory(account);
    } catch (error) {
      this.scheduleReconnect(account, error);
      return;
    }

    const session: ManagedImapSession = {
      account,
      client,
      connected: false,
      closing: false,
    };
    this.sessions.set(account.id, session);

    client.on('error', (err: Error) => {
      if (this.disposed || session.closing) {
        return;
      }
      this.handleUnexpectedDisconnect(account, session, err);
    });

    client.on('close', () => {
      if (this.disposed || session.closing) {
        return;
      }
      this.handleUnexpectedDisconnect(
        account,
        session,
        new Error(`IMAP connection closed unexpectedly for account "${account.id}"`),
      );
    });

    client.on('exists', (evt: ImapExistsEvent) => {
      if (this.disposed || session.closing || !session.connected) {
        return;
      }
      const targetFolder =
        evt?.path && account.folders.includes(evt.path)
          ? evt.path
          : (account.folders[0] ?? 'INBOX');
      void this.handleRealtimeExists(account, session, targetFolder);
    });

    try {
      await client.connect();
      if (this.disposed || session.closing) {
        session.closing = true;
        await safeCloseImapClient(client);
        return;
      }

      session.connected = true;

      const initialFetched = await this.runAccountSerialized(account.id, async () => {
        return await this.syncAccountFoldersWithClient(account, client, account.folders);
      });

      this.reportAccountHealthy(
        account.id,
        `IMAP IDLE connected (${initialFetched} message(s) synced)`,
      );

      if (!this.disposed && !session.closing && typeof client.idle === 'function') {
        void this.maintainIdleLoop(account, session);
      }
    } catch (error) {
      this.handleUnexpectedDisconnect(account, session, error);
    }
  }

  private async maintainIdleLoop(
    account: ResolvedMailAccount,
    session: ManagedImapSession,
  ): Promise<void> {
    while (!this.disposed && !session.closing && session.connected) {
      const startedAt = Date.now();
      try {
        await session.client.idle?.({ maxIdleTime: this.maxIdleTimeMs });
      } catch (error) {
        if (!this.disposed && !session.closing) {
          this.handleUnexpectedDisconnect(account, session, error);
        }
        return;
      }

      if (this.disposed || session.closing || !session.connected) {
        return;
      }

      // Guard against non-blocking mock `idle()` implementations resolving immediately
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs < 25) {
        await new Promise<void>((resolve) => {
          const yieldTimer = setTimeout(() => {
            this.idleYieldTimers.delete(account.id);
            resolve();
          }, 500);
          this.idleYieldTimers.set(account.id, yieldTimer);
        });
      }
    }
  }

  private async handleRealtimeExists(
    account: ResolvedMailAccount,
    session: ManagedImapSession,
    folder: string,
  ): Promise<void> {
    try {
      const fetched = await this.runAccountSerialized(account.id, async () => {
        if (this.disposed || session.closing || !session.connected) {
          return 0;
        }
        return await this.syncAccountFoldersWithClient(account, session.client, [folder]);
      });
      if (fetched > 0 && !this.disposed) {
        this.reportAccountHealthy(
          account.id,
          `IDLE push synced ${fetched} new message(s) in ${folder}`,
        );
      }
    } catch (error) {
      if (!this.disposed && !session.closing) {
        this.handleUnexpectedDisconnect(account, session, error);
      }
    }
  }

  private handleUnexpectedDisconnect(
    account: ResolvedMailAccount,
    session: ManagedImapSession,
    error: unknown,
  ): void {
    if (session.closing) {
      return;
    }
    session.closing = true;
    session.connected = false;

    const yieldTimer = this.idleYieldTimers.get(account.id);
    if (yieldTimer) {
      clearTimeout(yieldTimer);
      this.idleYieldTimers.delete(account.id);
    }

    if (this.sessions.get(account.id) === session) {
      this.sessions.delete(account.id);
    }

    void safeCloseImapClient(session.client);

    if (!this.disposed) {
      this.scheduleReconnect(account, error);
    }
  }

  private scheduleReconnect(account: ResolvedMailAccount, error: unknown): void {
    if (this.disposed || this.reconnectTimers.has(account.id)) {
      return;
    }

    const degraded = this.reportAccountDegraded(account.id, error);
    const errMsg = error instanceof Error ? error.message : String(error);
    const reconnecting = this.ctx
      .get(KIMINO_SERVICES.HEALTH)
      ?.reportReconnecting(
        this.accountHealthId(account.id),
        `Scheduling IMAP reconnect for "${account.id}": ${errMsg}`,
        this.options.backoffOptions,
      );

    const delayMs =
      reconnecting?.backoffMs ??
      degraded?.backoffMs ??
      this.options.backoffOptions?.baseDelayMs ??
      1000;

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(account.id);
      if (!this.disposed) {
        void this.connectAndStartIdle(account);
      }
    }, delayMs);

    this.reconnectTimers.set(account.id, timer);
  }

  private async withAccountImapClient<T>(
    account: ResolvedMailAccount,
    fn: (client: ImapClientLike) => Promise<T>,
  ): Promise<T> {
    const activeSession = this.sessions.get(account.id);
    if (activeSession && activeSession.connected && !activeSession.closing) {
      return await fn(activeSession.client);
    }

    const client = await this.imapClientFactory(account);
    client.on('error', () => {
      // Absorb socket errors so transient operations never emit uncaught EventEmitter errors
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await safeCloseImapClient(client);
    }
  }

  private async syncAccountFoldersWithClient(
    account: ResolvedMailAccount,
    client: ImapClientLike,
    folders: readonly string[],
  ): Promise<number> {
    let fetchedTotal = 0;

    for (const folder of folders) {
      if (this.disposed) {
        break;
      }

      const lastUid = this.repo.getUidWatermark(account.id, folder);
      const range = `${lastUid + 1}:*`;
      const rawBatch: ImapFetchedRawMessage[] = [];

      const lock = await client.getMailboxLock(folder);
      try {
        for await (const msg of client.fetch(
          range,
          { uid: true, source: true, flags: true, internalDate: true },
          { uid: true },
        )) {
          // RFC 3501: `UID FETCH (max+1):*` returns UID `max`; strictly skip `uid <= lastUid`
          if (typeof msg.uid !== 'number' || msg.uid <= lastUid) {
            continue;
          }
          rawBatch.push(msg);
        }
      } finally {
        lock.release();
      }

      rawBatch.sort((a, b) => a.uid - b.uid);

      for (const rawMsg of rawBatch) {
        if (this.disposed) {
          break;
        }
        const ingested = await this.ingestSingleRawMessage(account, folder, rawMsg);
        if (ingested) {
          fetchedTotal += 1;
        }
      }
    }

    return fetchedTotal;
  }

  private async ingestSingleRawMessage(
    account: ResolvedMailAccount,
    folder: string,
    rawMsg: ImapFetchedRawMessage,
  ): Promise<boolean> {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const rawSource = rawMsg.source ?? '';

    const parsed = await parseAndSanitizeRawEmail(rawSource, {
      accountId: account.id,
      uid: rawMsg.uid,
      internalDate: rawMsg.internalDate,
      fallbackNow: now,
    });

    const llm = this.ctx.get(KIMINO_SERVICES.LLM);
    const triage = await triageIncomingEmail(parsed, llm);

    const recordId = `mail_${account.id}_${folder}_${rawMsg.uid}`;
    const processedFlags: Record<string, unknown> = {
      triagedBy: triage.triagedBy,
      ...(triage.actionTitle ? { actionTitle: triage.actionTitle } : {}),
    };

    const { record, inserted } = this.repo.upsertMessage({
      id: recordId,
      accountId: account.id,
      uid: rawMsg.uid,
      messageId: parsed.messageId,
      folder,
      fromAddr: parsed.fromAddr,
      toAddrs: parsed.toAddrs,
      ccAddrs: parsed.ccAddrs,
      subject: parsed.subject,
      receivedAt: parsed.receivedAt,
      category: triage.category,
      summary: triage.summary,
      sanitizedBody: parsed.sanitizedBody,
      processedFlags,
      nowIso,
    });

    if (inserted && (triage.category === 'urgent' || triage.category === 'action')) {
      await this.dispatchHighSignalMailOutcome(record, triage, now);
    }

    return inserted;
  }

  private async dispatchHighSignalMailOutcome(
    record: MailMessageDetail,
    triage: { category: MailCategory; summary: string; actionTitle?: string },
    now: Date,
  ): Promise<void> {
    let createdTodoId: string | undefined;
    const todoService = this.ctx.get(KIMINO_SERVICES.TODO);

    if (
      this.autoCreateActionTodos &&
      todoService &&
      triage.category === 'action'
    ) {
      try {
        const todoTitle = `[邮件待办] ${triage.actionTitle || record.subject || '处理来信'}`;
        const createdTodo = await todoService.create({
          title: todoTitle,
          notes: `来自：${record.fromAddr}\n摘要：${triage.summary}`,
          priority: 'P1',
          sourceType: 'mail',
          sourceRef: record.id,
        });
        createdTodoId = createdTodo.id;
        this.repo.updateProcessedFlags(
          record.id,
          { todoId: createdTodoId },
          now.toISOString(),
        );
      } catch (error) {
        this.ctx
          .get(KIMINO_SERVICES.HEALTH)
          ?.reportDegraded('pim-mail-imap:todo-bridge', error);
      }
    }

    const isUrgent = triage.category === 'urgent';
    const todoSuffix = createdTodoId ? `\n已同步创建待办事项（${createdTodoId}）。` : '';

    const candidate: ProactiveNotificationCandidate = {
      id: `mail_${triage.category}_${record.id}`,
      priority: isUrgent ? 'P0' : 'P1',
      category: 'mail',
      title: `${isUrgent ? '🚨 紧急邮件' : '📬 待办邮件'}：${record.subject || '(无主题)'}`,
      body: `发件人：${record.fromAddr}\n摘要：${triage.summary}${todoSuffix}`,
      emotionSticker: isUrgent ? 'protest_pout' : 'question_chin',
      pixelStateBadge: isUrgent ? 'protest_alert' : 'thinking_question',
      createdAt: now.toISOString(),
      metadata: {
        mailId: record.id,
        accountId: record.accountId,
        uid: record.uid,
        fromAddr: record.fromAddr,
        mailCategory: triage.category,
        ...(triage.actionTitle ? { actionTitle: triage.actionTitle } : {}),
        ...(createdTodoId ? { todoId: createdTodoId } : {}),
      },
    };

    try {
      await this.ctx.parallel('kimino/proactive-candidate', candidate);
    } catch {
      // Fault-isolate downstream proactive subscriber failures
    }
  }

  private requireApprovalService(
    expectedAction: ApprovalActionType,
    token?: string,
  ): ApprovalServiceContract {
    const approval = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    if (!approval) {
      throw new ApprovalRequiredError(
        'TICKET_NOT_FOUND',
        `ApprovalService (kimino.approval) is unavailable; physical gate blocked "${expectedAction}"`,
        { expectedAction, ...(token ? { token } : {}) },
      );
    }
    return approval;
  }

  private verifySendTicketIntegrity(
    ticket: ApprovalTicket,
    request: SendMailRequest,
    token: string,
  ): void {
    const payload = ticket.payload;
    const boundDraftId =
      typeof payload.draftId === 'string' && payload.draftId.trim().length > 0
        ? payload.draftId.trim()
        : undefined;
    const storedDraft = boundDraftId ? this.repo.getDraft(boundDraftId) : null;

    if (boundDraftId && boundDraftId !== request.draftId) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket bound to draftId "${boundDraftId}", got "${request.draftId ?? 'none'}"`,
        { expectedAction: 'mail_send', token },
      );
    }

    const hasExplicitEnvelopeBinding =
      typeof payload.accountId === 'string' &&
      Array.isArray(payload.to) &&
      payload.to.length > 0 &&
      typeof payload.subject === 'string' &&
      typeof payload.textBody === 'string';

    if (!hasExplicitEnvelopeBinding && !storedDraft) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        'Approval ticket payload is missing bound outbound mail parameters (accountId, to, subject, textBody) or a valid stored draftId',
        { expectedAction: 'mail_send', token },
      );
    }

    if (
      typeof payload.accountId === 'string' &&
      payload.accountId !== request.accountId
    ) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket bound to accountId "${payload.accountId}", cannot send from "${request.accountId}"`,
        { expectedAction: 'mail_send', token },
      );
    }

    if (Array.isArray(payload.to)) {
      const boundTo = payload.to.filter((x): x is string => typeof x === 'string');
      if (boundTo.length === 0 || !sameEmailList(boundTo, request.to)) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          'Approval ticket recipient list (`to`) does not match sendMail request',
          { expectedAction: 'mail_send', token },
        );
      }
    }

    if (Array.isArray(payload.cc)) {
      const boundCc = payload.cc.filter((x): x is string => typeof x === 'string');
      if (!sameEmailList(boundCc, request.cc ?? [])) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          'Approval ticket `cc` list does not match sendMail request',
          { expectedAction: 'mail_send', token },
        );
      }
    } else if (!storedDraft && !sameEmailList([], request.cc ?? [])) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        'Approval ticket did not authorize any `cc` recipients',
        { expectedAction: 'mail_send', token },
      );
    }

    if (
      typeof payload.subject === 'string' &&
      payload.subject !== request.subject
    ) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        'Approval ticket `subject` does not match sendMail request',
        { expectedAction: 'mail_send', token },
      );
    }

    if (
      typeof payload.textBody === 'string' &&
      payload.textBody !== request.textBody
    ) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        'Approval ticket `textBody` does not match sendMail request',
        { expectedAction: 'mail_send', token },
      );
    }

    // Extra defense: if bound to a stored draftId, ensure request matches the draft itself
    if (storedDraft) {
      if (
        storedDraft.accountId !== request.accountId ||
        !sameEmailList(storedDraft.to, request.to) ||
        !sameEmailList(storedDraft.cc ?? [], request.cc ?? []) ||
        storedDraft.subject !== request.subject ||
        storedDraft.textBody !== request.textBody
      ) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `sendMail request parameters diverge from approved draft "${boundDraftId}"`,
          { expectedAction: 'mail_send', token },
        );
      }
    }
  }

  private verifyDeleteTicketIntegrity(
    ticket: ApprovalTicket,
    mailId: string,
    token: string,
  ): void {
    const rawBoundId =
      typeof ticket.payload.mailId === 'string'
        ? ticket.payload.mailId.trim()
        : typeof ticket.payload.id === 'string'
          ? ticket.payload.id.trim()
          : '';

    if (!rawBoundId || rawBoundId !== mailId) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket bound to mailId "${rawBoundId || 'unbound'}", cannot delete "${mailId}"`,
        { expectedAction: 'mail_delete', token },
      );
    }
  }

  private getRequiredAccount(accountId: string): ResolvedMailAccount {
    const account = this.accounts.get(accountId);
    if (!account) {
      throw new Error(`Unknown mail account "${accountId}"`);
    }
    return account;
  }

  private async getOrCreateSmtpTransport(
    account: ResolvedMailAccount,
  ): Promise<SmtpTransportLike> {
    const existing = this.smtpTransports.get(account.id);
    if (existing) {
      return existing;
    }
    const created = await this.smtpClientFactory(account);
    this.smtpTransports.set(account.id, created);
    return created;
  }

  private runAccountSerialized<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.accountSyncQueues.get(accountId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.accountSyncQueues.set(
      accountId,
      next.finally(() => {
        if (this.accountSyncQueues.get(accountId) === next) {
          this.accountSyncQueues.delete(accountId);
        }
      }),
    );
    return next;
  }

  private accountHealthId(accountId: string): string {
    return `pim-mail-imap:${accountId}`;
  }

  private reportAccountHealthy(accountId: string, message?: string): void {
    this.ctx
      .get(KIMINO_SERVICES.HEALTH)
      ?.reportHealthy(this.accountHealthId(accountId), message);
  }

  private reportAccountDegraded(accountId: string, error: unknown) {
    return this.ctx
      .get(KIMINO_SERVICES.HEALTH)
      ?.reportDegraded(
        this.accountHealthId(accountId),
        error,
        this.options.backoffOptions,
      );
  }

  private async disposeService(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();

    for (const timer of this.pollTimers.values()) {
      clearInterval(timer);
    }
    this.pollTimers.clear();

    for (const timer of this.idleYieldTimers.values()) {
      clearTimeout(timer);
    }
    this.idleYieldTimers.clear();

    const activeSessions = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.allSettled(
      activeSessions.map(async (session) => {
        session.closing = true;
        session.connected = false;
        await safeCloseImapClient(session.client);
      }),
    );

    for (const transport of this.smtpTransports.values()) {
      try {
        transport.close?.();
      } catch {
        // Ignore transport close errors
      }
    }
    this.smtpTransports.clear();

    // Drain any in-flight SQLite writes before closing owned DB handle
    const pendingQueues = Array.from(this.accountSyncQueues.values());
    this.accountSyncQueues.clear();
    if (pendingQueues.length > 0) {
      await Promise.allSettled(pendingQueues);
    }

    this.repo.close();
  }
}
