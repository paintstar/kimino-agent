import fs from 'node:fs';
import path from 'node:path';
import {
  KIMINO_SERVICES,
  SOUL_PIXEL_BADGES,
  defineComponent,
  type ApprovalNumericCode,
  type BackoffOptions,
  type ChannelAdapter,
  type ChannelCapabilities,
  type Context,
  type InboundAttachment,
  type InboundChannelMessage,
  type KiminoConfig,
  type OutboundApprovalPrompt,
  type OutboundChannelMessage,
  type OutboundSendResult,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';
import {
  DEFAULT_WEIXIN_ILINK_BASE_URL,
  loadWeixinSession,
  renderWeixinQrTerminal,
  resolveWeixinSessionFilePath,
  saveWeixinSession,
  type WeixinPersistedSession,
} from './session.js';
import {
  HttpWeixinOfficialTransport,
  type WeixinOfficialTransport,
  type WeixinRawInboundMessage,
} from './transport.js';

export const PACKAGE_NAME = '@kimino/channel-weixin-official' as const;
export const name = 'channel-weixin-official';
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.CHANNELS,
  KIMINO_SERVICES.APPROVAL,
] as const;

export type WeixinLoginState =
  | 'logged_out'
  | 'qr_pending'
  | 'qr_scanned'
  | 'authenticated'
  | 'expired'
  | 'error';

export interface WeixinLoginStatus {
  state: WeixinLoginState;
  sessionFile: string;
  qrcodeId?: string;
  qrContent?: string;
  qrTerminalAscii?: string;
  expiresAt?: string;
  accountId?: string;
  ownerUserId?: string;
  authenticatedAt?: string;
  errorMessage?: string;
}

export interface RequestWeixinQrLoginOptions {
  /** Render compact half-block ASCII QR code for CLI display (default `true`). */
  smallQr?: boolean;
  /** Optional abort signal. */
  signal?: AbortSignal;
}

export interface WaitForWeixinQrLoginOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStatusChange?: (status: WeixinLoginStatus) => void;
}

export type WeixinPairingMode = 'challenge' | 'drop' | 'passthrough' | 'disabled';

export interface WeixinOfficialChannelPluginOptions {
  enabled?: boolean;
  sessionFile?: string;
  pollTimeoutMs?: number;
  transport?: WeixinOfficialTransport;
  pairingMode?: WeixinPairingMode;
  interceptNumericApproval?: boolean;
  backoffOptions?: BackoffOptions;
  now?: () => Date;
}

const WEIXIN_CAPABILITIES: ChannelCapabilities = {
  richApprovalCards: false,
  inlineButtons: false,
  streamingEdits: false,
  stickers: true,
  voiceInput: true,
  fileAttachments: true,
};

function inferStickerMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  return 'image/webp';
}

function formatPixelBadge(state?: SoulPixelState): string | undefined {
  if (!state) return undefined;
  const badge = SOUL_PIXEL_BADGES[state];
  if (!badge) return undefined;
  return `[${badge.symbol} ${badge.labelZh}]`;
}

function resolveStickerFilePath(ctx: Context, emotion?: SoulEmotionTag): string | undefined {
  if (!emotion) return undefined;
  const soulSvc = ctx.get(KIMINO_SERVICES.SOUL);
  if (soulSvc) {
    const resolved = soulSvc.resolveStickerPath(emotion);
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  }
  const cfg = ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  if (!cfg) return undefined;
  const fileName = cfg.soul.assets.stickers[emotion];
  if (!fileName) return undefined;
  const candidate = path.resolve(cfg.soul.assets.portraitDir, fileName);
  return fs.existsSync(candidate) ? candidate : undefined;
}

function formatFallbackPlainTextApproval(prompt: OutboundApprovalPrompt): string {
  const optionSummary = prompt.options
    .map((opt) => `回复 ${opt.code}: ${opt.label}`)
    .join(' / ');
  return `【需确认：${prompt.actionType}】${prompt.summary}\n${optionSummary}`;
}

function isNumericApprovalReply(text: string): text is ApprovalNumericCode {
  return text === '1' || text === '2' || text === '3';
}

function syncPluginHealthAlias(
  _ctx: Context,
  isDisposed: () => boolean,
  update: (pluginId: string) => void,
): void {
  if (isDisposed()) {
    return;
  }
  update('channel:weixin-official');
  update(name);
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Manages the WeChat Official QR login state machine and session file persistence.
 * Used both inside `WeixinOfficialChannelAdapter` and by standalone CLI `kimino login weixin`.
 */
export class WeixinLoginController {
  private readonly sessionFile: string;
  private readonly transport: WeixinOfficialTransport;
  private readonly nowFn: () => Date;
  private readonly onAuthenticated?: (session: WeixinPersistedSession) => Promise<void> | void;

  private session: WeixinPersistedSession | null = null;
  private status: WeixinLoginStatus;

  constructor(params: {
    sessionFile: string;
    transport: WeixinOfficialTransport;
    nowFn?: () => Date;
    onAuthenticated?: (session: WeixinPersistedSession) => Promise<void> | void;
  }) {
    this.sessionFile = params.sessionFile;
    this.transport = params.transport;
    this.nowFn = params.nowFn ?? (() => new Date());
    this.onAuthenticated = params.onAuthenticated;
    this.status = {
      state: 'logged_out',
      sessionFile: this.sessionFile,
    };
  }

  async initializeFromDisk(): Promise<WeixinPersistedSession | null> {
    const loaded = await loadWeixinSession(this.sessionFile);
    if (loaded) {
      this.session = loaded;
      this.status = {
        state: 'authenticated',
        sessionFile: this.sessionFile,
        accountId: loaded.accountId,
        ...(loaded.ownerUserId ? { ownerUserId: loaded.ownerUserId } : {}),
        authenticatedAt: loaded.authenticatedAt,
      };
      return loaded;
    }
    this.session = null;
    this.status = {
      state: 'logged_out',
      sessionFile: this.sessionFile,
    };
    return null;
  }

  getSession(): WeixinPersistedSession | null {
    return this.session ? structuredClone(this.session) : null;
  }

  async updateSyncCursor(nextCursor: string): Promise<void> {
    if (!this.session || this.session.syncCursor === nextCursor) {
      return;
    }
    this.session = {
      ...this.session,
      syncCursor: nextCursor,
      updatedAt: this.nowFn().toISOString(),
    };
    await saveWeixinSession(this.sessionFile, this.session);
  }

  markSessionExpired(reason?: string): void {
    this.session = null;
    this.status = {
      state: 'expired',
      sessionFile: this.sessionFile,
      ...(reason ? { errorMessage: reason } : {}),
    };
  }

  getLoginStatus(): WeixinLoginStatus {
    return structuredClone(this.status);
  }

  async requestQrLogin(
    options: RequestWeixinQrLoginOptions = {},
  ): Promise<WeixinLoginStatus> {
    const ticket = await this.transport.fetchQrCode(options.signal);
    const qrTerminalAscii = await renderWeixinQrTerminal(
      ticket.qrContent,
      options.smallQr ?? true,
    );
    const expiresAt = new Date(
      this.nowFn().getTime() + ticket.expiresInSeconds * 1000,
    ).toISOString();

    this.status = {
      state: 'qr_pending',
      sessionFile: this.sessionFile,
      qrcodeId: ticket.qrcodeId,
      qrContent: ticket.qrContent,
      qrTerminalAscii,
      expiresAt,
    };
    return this.getLoginStatus();
  }

  async pollQrLoginOnce(signal?: AbortSignal): Promise<WeixinLoginStatus> {
    const qrcodeId = this.status.qrcodeId;
    if (!qrcodeId) {
      throw new Error('No active QR login ticket; call requestQrLogin() first');
    }

    const result = await this.transport.pollQrStatus(qrcodeId, signal);

    if (result.status === 'scanned') {
      this.status = {
        ...this.status,
        state: 'qr_scanned',
      };
      return this.getLoginStatus();
    }

    if (result.status === 'expired') {
      this.status = {
        state: 'expired',
        sessionFile: this.sessionFile,
        qrcodeId,
      };
      return this.getLoginStatus();
    }

    if (result.status === 'confirmed') {
      if (!result.botToken || !result.accountId) {
        this.status = {
          state: 'error',
          sessionFile: this.sessionFile,
          errorMessage: 'Weixin QR login confirmed without bot_token or ilink_bot_id',
        };
        return this.getLoginStatus();
      }

      const nowIso = this.nowFn().toISOString();
      const newSession: WeixinPersistedSession = {
        botToken: result.botToken,
        accountId: result.accountId,
        ...(result.ownerUserId ? { ownerUserId: result.ownerUserId } : {}),
        baseUrl: result.baseUrl ?? DEFAULT_WEIXIN_ILINK_BASE_URL,
        syncCursor: '',
        authenticatedAt: nowIso,
        updatedAt: nowIso,
      };

      await saveWeixinSession(this.sessionFile, newSession);
      this.session = newSession;
      this.status = {
        state: 'authenticated',
        sessionFile: this.sessionFile,
        accountId: newSession.accountId,
        ...(newSession.ownerUserId ? { ownerUserId: newSession.ownerUserId } : {}),
        authenticatedAt: nowIso,
      };
      await this.onAuthenticated?.(newSession);
      return this.getLoginStatus();
    }

    return this.getLoginStatus();
  }

  async waitForQrLogin(
    options: WaitForWeixinQrLoginOptions = {},
  ): Promise<WeixinLoginStatus> {
    const pollIntervalMs = options.pollIntervalMs ?? 1500;
    const timeoutMs = options.timeoutMs ?? 300_000;
    const deadlineMs = Date.now() + timeoutMs;

    const controller = new AbortController();
    const onAbort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      while (!controller.signal.aborted && Date.now() < deadlineMs) {
        const prevState = this.status.state;
        const current = await this.pollQrLoginOnce(controller.signal);
        if (current.state !== prevState) {
          options.onStatusChange?.(current);
        }
        if (
          current.state === 'authenticated' ||
          current.state === 'expired' ||
          current.state === 'error'
        ) {
          return current;
        }
        await abortableDelay(pollIntervalMs, controller.signal);
      }

      if (this.status.state !== 'authenticated') {
        this.status = {
          state: 'expired',
          sessionFile: this.sessionFile,
          ...(this.status.qrcodeId ? { qrcodeId: this.status.qrcodeId } : {}),
        };
      }
      return this.getLoginStatus();
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

export class WeixinOfficialChannelAdapter implements ChannelAdapter {
  readonly channelId = 'weixin-official' as const;
  readonly capabilities: ChannelCapabilities = WEIXIN_CAPABILITIES;

  private readonly ctx: Context;
  private readonly transport: WeixinOfficialTransport;
  private readonly loginController: WeixinLoginController;
  private readonly nowFn: () => Date;
  private readonly contextTokens = new Map<string, string>();

  constructor(params: {
    ctx: Context;
    transport: WeixinOfficialTransport;
    loginController: WeixinLoginController;
    nowFn: () => Date;
  }) {
    this.ctx = params.ctx;
    this.transport = params.transport;
    this.loginController = params.loginController;
    this.nowFn = params.nowFn;
  }

  recordContextToken(chatId: string, contextToken?: string): void {
    if (contextToken) {
      this.contextTokens.set(chatId, contextToken);
    }
  }

  isSenderAllowed(senderId: string): boolean {
    const sessionOwner = this.loginController.getSession()?.ownerUserId;
    if (sessionOwner && sessionOwner === senderId) {
      return true;
    }
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (channels) {
      return channels.listAllowedSenders(this.channelId).includes(senderId);
    }
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    return cfg?.channels.weixinOfficial.allowedSenderIds.includes(senderId) ?? false;
  }

  async requestQrLogin(
    options?: RequestWeixinQrLoginOptions,
  ): Promise<WeixinLoginStatus> {
    return this.loginController.requestQrLogin(options);
  }

  getLoginStatus(): WeixinLoginStatus {
    return this.loginController.getLoginStatus();
  }

  async pollQrLoginOnce(signal?: AbortSignal): Promise<WeixinLoginStatus> {
    return this.loginController.pollQrLoginOnce(signal);
  }

  async waitForQrLogin(
    options?: WaitForWeixinQrLoginOptions,
  ): Promise<WeixinLoginStatus> {
    return this.loginController.waitForQrLogin(options);
  }

  async sendMessage(message: OutboundChannelMessage): Promise<OutboundSendResult> {
    const session = this.loginController.getSession();
    if (!session) {
      throw new Error(
        'Weixin Official channel is not authenticated; run `kimino login weixin` first',
      );
    }

    const contextToken = this.contextTokens.get(message.chatId);
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);

    const parts: string[] = [];
    const badge = formatPixelBadge(message.pixelStateBadge);
    const baseText = badge ? `${badge} ${message.text}` : message.text;
    if (baseText.trim().length > 0) {
      parts.push(baseText.trim());
    }

    if (message.deeplinkUrl) {
      const label = message.deeplinkLabel ?? '直达链接';
      parts.push(`🔗 ${label}: ${message.deeplinkUrl}`);
    }

    if (message.approvalPrompt) {
      const existingTicket = approvalSvc?.getTicket(message.approvalPrompt.ticketToken);
      const formattedPrompt =
        existingTicket && approvalSvc
          ? approvalSvc.formatPlainTextPrompt(existingTicket)
          : formatFallbackPlainTextApproval(message.approvalPrompt);
      parts.push(formattedPrompt);
    }

    const finalText = parts.length > 0 ? parts.join('\n\n') : ' ';
    const sent = await this.transport.sendText(session, {
      chatId: message.chatId,
      text: finalText,
      ...(contextToken ? { contextToken } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
    });

    const stickerPath = resolveStickerFilePath(this.ctx, message.emotionSticker);
    if (stickerPath) {
      const buffer = await fs.promises.readFile(stickerPath);
      await this.transport.sendImage(session, {
        chatId: message.chatId,
        filePath: stickerPath,
        buffer,
        mimeType: inferStickerMimeType(stickerPath),
        ...(contextToken ? { contextToken } : {}),
      });
    }

    return {
      messageId: sent.messageId,
      channel: this.channelId,
      deliveredAt: this.nowFn().toISOString(),
    };
  }
}

/**
 * Convenience helper for CLI `kimino login weixin`: locates the active `WeixinOfficialChannelAdapter`
 * on `ctx` if loaded, or creates a standalone `WeixinLoginController` against `config`.
 */
export async function requestQrLogin(params: {
  ctx?: Context;
  config?: KiminoConfig;
  sessionFile?: string;
  transport?: WeixinOfficialTransport;
  smallQr?: boolean;
  signal?: AbortSignal;
}): Promise<{ status: WeixinLoginStatus; controller?: WeixinLoginController }> {
  const existingAdapter = params.ctx
    ?.get(KIMINO_SERVICES.CHANNELS)
    ?.getAdapter('weixin-official');
  if (existingAdapter instanceof WeixinOfficialChannelAdapter) {
    const status = await existingAdapter.requestQrLogin({
      smallQr: params.smallQr,
      signal: params.signal,
    });
    return { status };
  }

  const cfg = params.config ?? params.ctx?.get(KIMINO_SERVICES.CONFIG)?.get();
  if (!cfg && !params.sessionFile) {
    throw new Error('Either ctx, config, or sessionFile is required for requestQrLogin()');
  }
  const sessionFile = cfg
    ? resolveWeixinSessionFilePath(cfg, params.sessionFile)
    : path.resolve(params.sessionFile!);

  const controller = new WeixinLoginController({
    sessionFile,
    transport: params.transport ?? new HttpWeixinOfficialTransport(),
  });
  const status = await controller.requestQrLogin({
    smallQr: params.smallQr,
    signal: params.signal,
  });
  return { status, controller };
}

/**
 * Convenience helper for CLI `kimino status` / `kimino login weixin` to inspect login status.
 */
export async function getLoginStatus(params: {
  ctx?: Context;
  config?: KiminoConfig;
  sessionFile?: string;
  transport?: WeixinOfficialTransport;
}): Promise<WeixinLoginStatus> {
  const existingAdapter = params.ctx
    ?.get(KIMINO_SERVICES.CHANNELS)
    ?.getAdapter('weixin-official');
  if (existingAdapter instanceof WeixinOfficialChannelAdapter) {
    return existingAdapter.getLoginStatus();
  }

  const cfg = params.config ?? params.ctx?.get(KIMINO_SERVICES.CONFIG)?.get();
  if (!cfg && !params.sessionFile) {
    throw new Error('Either ctx, config, or sessionFile is required for getLoginStatus()');
  }
  const sessionFile = cfg
    ? resolveWeixinSessionFilePath(cfg, params.sessionFile)
    : path.resolve(params.sessionFile!);

  const controller = new WeixinLoginController({
    sessionFile,
    transport: params.transport ?? new HttpWeixinOfficialTransport(),
  });
  await controller.initializeFromDisk();
  return controller.getLoginStatus();
}

export async function apply(
  ctx: Context,
  options: WeixinOfficialChannelPluginOptions = {},
): Promise<void> {
  const configSvc = ctx.get(KIMINO_SERVICES.CONFIG);
  const healthSvc = ctx.get(KIMINO_SERVICES.HEALTH);
  const channelsSvc = ctx.get(KIMINO_SERVICES.CHANNELS);
  const approvalSvc = ctx.get(KIMINO_SERVICES.APPROVAL);
  if (!configSvc || !healthSvc || !channelsSvc || !approvalSvc) {
    throw new Error('WeixinOfficialChannelPlugin missing required injected Kimino core services');
  }
  const health = healthSvc;
  const channels = channelsSvc;
  const approval = approvalSvc;

  const cfg = configSvc.get();
  const nowFn = options.now ?? (() => new Date());
  const enabled = options.enabled ?? cfg.channels.weixinOfficial.enabled;
  const pollTimeoutMs = options.pollTimeoutMs ?? cfg.channels.weixinOfficial.pollTimeoutMs;
  const sessionFile = resolveWeixinSessionFilePath(cfg, options.sessionFile);
  const pairingMode = options.pairingMode ?? 'challenge';
  const interceptNumericApproval = options.interceptNumericApproval ?? true;

  let disposed = false;
  let pollAbortController: AbortController | null = null;
  let pollLoopRunning = false;
  let pollLoopPromise: Promise<void> | null = null;
  let unregisterAdapter: (() => void) | undefined;

  ctx.effect(() => {
    return async () => {
      disposed = true;
      pollAbortController?.abort(new Error('WeixinOfficialChannelPlugin disposed'));
      pollAbortController = null;
      unregisterAdapter?.();
      unregisterAdapter = undefined;
      if (pollLoopPromise) {
        await pollLoopPromise.catch(() => undefined);
        pollLoopPromise = null;
      }
    };
  }, 'channel-weixin-official:lifecycle');

  if (!enabled) {
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportStopped(id, 'Weixin Official channel disabled');
    });
    return;
  }

  const transport = options.transport ?? new HttpWeixinOfficialTransport();

  const loginController = new WeixinLoginController({
    sessionFile,
    transport,
    nowFn,
    onAuthenticated: (session) => {
      if (session.ownerUserId) {
        channels.allowSender('weixin-official', session.ownerUserId);
      }
      if (!disposed) {
        ensurePollLoopStarted();
      }
    },
  });

  const adapter = new WeixinOfficialChannelAdapter({
    ctx,
    transport,
    loginController,
    nowFn,
  });

  unregisterAdapter = channels.registerAdapter(adapter);

  const handleRawInboundMessage = async (rawMsg: WeixinRawInboundMessage): Promise<void> => {
    if (disposed) return;

    adapter.recordContextToken(rawMsg.chatId, rawMsg.contextToken);

    if (
      pairingMode !== 'disabled' &&
      pairingMode !== 'passthrough' &&
      !channels.isSenderAllowed('weixin-official', rawMsg.senderId)
    ) {
      if (pairingMode === 'challenge') {
        const challenge = channels.issuePairingChallenge('weixin-official', rawMsg.senderId);
        await adapter
          .sendMessage({
            channel: 'weixin-official',
            chatId: rawMsg.chatId,
            text: `🔒 未授权访问。请在本地终端执行配对命令：\nkimino approve weixin-official ${challenge.code}\n（有效期至 ${challenge.expiresAt}）`,
          })
          .catch(() => undefined);
      }
      return;
    }

    const textParts: string[] = [];
    const attachments: InboundAttachment[] = [];

    for (const item of rawMsg.items) {
      if (item.type === 'text') {
        if (item.text.length > 0) {
          textParts.push(item.text);
        }
      } else if (item.type === 'link') {
        const linkLines = [`[链接分享] ${item.title}`];
        if (item.description) {
          linkLines.push(item.description);
        }
        if (item.url) {
          linkLines.push(item.url);
        }
        textParts.push(linkLines.join('\n'));
      } else if (item.type === 'image') {
        attachments.push({
          type: 'image',
          ...(item.name ? { name: item.name } : {}),
          mimeType: item.mimeType ?? 'image/jpeg',
          ...(item.url ? { url: item.url } : {}),
          ...(item.localPath ? { localPath: item.localPath } : {}),
          ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        });
      } else if (item.type === 'voice') {
        if (item.transcript) {
          textParts.push(item.transcript);
        }
        attachments.push({
          type: 'audio',
          ...(item.name ? { name: item.name } : {}),
          mimeType: item.mimeType ?? 'audio/silk',
          ...(item.url ? { url: item.url } : {}),
          ...(item.localPath ? { localPath: item.localPath } : {}),
          ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        });
      }
    }

    const combinedText = textParts.join('\n').trim();

    if (
      interceptNumericApproval &&
      attachments.length === 0 &&
      isNumericApprovalReply(combinedText)
    ) {
      const resolvedTicket = approval.resolveByNumericReply({
        channel: 'weixin-official',
        senderId: rawMsg.senderId,
        code: combinedText,
      });

      if (resolvedTicket) {
        const selectedOption = resolvedTicket.options.find(
          (opt) => opt.key === resolvedTicket.selectedOptionKey,
        );
        const statusZh = resolvedTicket.status === 'approved' ? '已批准' : '已拒绝 / 已取消';
        await adapter
          .sendMessage({
            channel: 'weixin-official',
            chatId: rawMsg.chatId,
            text: `✅ 已处理审批：${selectedOption?.label ?? resolvedTicket.selectedOptionKey}（${statusZh}）`,
          })
          .catch(() => undefined);
        return;
      }
    }

    const receivedAt =
      rawMsg.timestampMs && Number.isFinite(rawMsg.timestampMs)
        ? new Date(rawMsg.timestampMs).toISOString()
        : nowFn().toISOString();

    const inbound: InboundChannelMessage = {
      id: rawMsg.messageId,
      channel: 'weixin-official',
      senderId: rawMsg.senderId,
      ...(rawMsg.senderName ? { senderName: rawMsg.senderName } : {}),
      chatId: rawMsg.chatId,
      isDirect: true,
      text: combinedText,
      ...(attachments.length > 0 ? { attachments } : {}),
      receivedAt,
      raw: rawMsg.raw ?? rawMsg,
    };

    try {
      await ctx.emit('kimino/inbound-message', inbound);
    } catch {
      // Fault-isolate downstream message consumers
    }
  };

  const runLongPollLoop = async (signal: AbortSignal): Promise<void> => {
    let activePollTimeout = pollTimeoutMs;

    while (!disposed && !signal.aborted) {
      const session = loginController.getSession();
      if (!session) {
        break;
      }

      try {
        const result = await transport.pollUpdates(
          session,
          session.syncCursor,
          activePollTimeout,
          signal,
        );

        if (disposed || signal.aborted) {
          break;
        }

        if (result.sessionExpired) {
          const expiredErr = new Error(
            'Weixin Official QR session expired; run `kimino login weixin` to re-pair',
          );
          loginController.markSessionExpired(expiredErr.message);
          syncPluginHealthAlias(ctx, () => disposed, (id) => {
            health.reportDegraded(id, expiredErr, options.backoffOptions);
          });
          break;
        }

        if (result.suggestedTimeoutMs && result.suggestedTimeoutMs > 0) {
          activePollTimeout = result.suggestedTimeoutMs;
        }

        if (result.nextCursor !== session.syncCursor) {
          await loginController.updateSyncCursor(result.nextCursor);
        }

        syncPluginHealthAlias(ctx, () => disposed, (id) => {
          health.reportHealthy(id, 'Weixin Official long-poll active');
        });

        for (const msg of result.messages) {
          if (disposed || signal.aborted) break;
          await handleRawInboundMessage(msg);
        }
      } catch (err) {
        if (disposed || signal.aborted) {
          break;
        }
        const record = health.reportDegraded(
          'channel:weixin-official',
          err,
          options.backoffOptions,
        );
        syncPluginHealthAlias(ctx, () => disposed, (id) => {
          if (id !== 'channel:weixin-official') {
            health.reportDegraded(id, err, options.backoffOptions);
          }
        });
        await abortableDelay(record.backoffMs, signal);
        if (!disposed && !signal.aborted) {
          syncPluginHealthAlias(ctx, () => disposed, (id) => {
            health.reportReconnecting(
              id,
              'Retrying Weixin Official long-poll',
              options.backoffOptions,
            );
          });
        }
      }
    }
  };

  function ensurePollLoopStarted(): void {
    if (disposed || pollLoopRunning) {
      return;
    }
    const controller = new AbortController();
    pollAbortController = controller;
    pollLoopRunning = true;

    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportHealthy(id, 'Weixin Official authenticated and polling');
    });

    pollLoopPromise = runLongPollLoop(controller.signal).finally(() => {
      pollLoopRunning = false;
    });
  }

  const initialSession = await loginController.initializeFromDisk();
  if (!initialSession) {
    const unauthErr = new Error(
      `Weixin Official session not paired yet (${sessionFile}); run kimino login weixin`,
    );
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportDegraded(id, unauthErr, options.backoffOptions);
    });
    return;
  }

  if (initialSession.ownerUserId) {
    channels.allowSender('weixin-official', initialSession.ownerUserId);
  }
  ensurePollLoopStarted();
}

export const WeixinOfficialChannelPlugin = defineComponent({
  name,
  inject,
  apply,
});
