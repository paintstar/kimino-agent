import fs from 'node:fs';
import path from 'node:path';
import {
  KIMINO_SERVICES,
  SOUL_PIXEL_BADGES,
  defineComponent,
  type ApprovalTicket,
  type BackoffOptions,
  type ChannelAdapter,
  type ChannelCapabilities,
  type Context,
  type InboundAttachment,
  type InboundChannelMessage,
  type OutboundChannelMessage,
  type OutboundSendResult,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';
import { TelegramCallbackCodec } from './callback-codec.js';
import {
  GrammyTelegramTransport,
  isTelegramInlineButtonSafeUrl,
  type GrammyTelegramTransportOptions,
  type TelegramButtonSpec,
  type TelegramCallbackQueryEvent,
  type TelegramInboundEvent,
  type TelegramTransport,
} from './transport.js';

export const PACKAGE_NAME = '@kimino/channel-telegram' as const;
export const name = 'channel-telegram';
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.CHANNELS,
  KIMINO_SERVICES.APPROVAL,
] as const;

export type TelegramPairingMode = 'challenge' | 'drop' | 'passthrough' | 'disabled';

export interface TelegramChannelPluginOptions {
  enabled?: boolean;
  botToken?: string;
  transport?: TelegramTransport;
  createTransport?: (params: { botToken: string; proxyUrl: string }) => TelegramTransport;
  grammyOptions?: Omit<GrammyTelegramTransportOptions, 'botToken'>;
  pairingMode?: TelegramPairingMode;
  downloadAttachments?: boolean;
  backoffOptions?: BackoffOptions;
  now?: () => Date;
}

const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  richApprovalCards: true,
  inlineButtons: true,
  streamingEdits: true,
  stickers: true,
  voiceInput: true,
  fileAttachments: true,
};

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_');
}

function formatPixelBadge(state?: SoulPixelState): string | undefined {
  if (!state) {
    return undefined;
  }
  const badge = SOUL_PIXEL_BADGES[state];
  if (!badge) {
    return undefined;
  }
  return `[${badge.symbol} ${badge.labelZh}]`;
}

function resolveStickerFilePath(ctx: Context, emotion?: SoulEmotionTag): string | undefined {
  if (!emotion) {
    return undefined;
  }
  const soulSvc = ctx.get(KIMINO_SERVICES.SOUL);
  if (soulSvc) {
    const resolved = soulSvc.resolveStickerPath(emotion);
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  }
  const cfg = ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  if (!cfg) {
    return undefined;
  }
  const fileName = cfg.soul.assets.stickers[emotion];
  if (!fileName) {
    return undefined;
  }
  const candidate = path.resolve(cfg.soul.assets.portraitDir, fileName);
  return fs.existsSync(candidate) ? candidate : undefined;
}

function syncPluginHealthAlias(
  _ctx: Context,
  isDisposed: () => boolean,
  update: (pluginId: string) => void,
): void {
  if (isDisposed()) {
    return;
  }
  update('channel:telegram');
  update(name);
}

function formatResolvedTelegramApprovalText(
  ticket: ApprovalTicket,
  contextText?: string,
): string {
  const matchedOption = ticket.options.find((opt) => opt.key === ticket.selectedOptionKey);
  const selectedLabel = matchedOption?.label ?? ticket.selectedOptionKey ?? ticket.status;
  const isApproved = ticket.status === 'approved' || ticket.status === 'consumed';
  const statusIcon = isApproved ? '✅' : '❌';
  const statusZh = isApproved ? '已批准' : ticket.status === 'expired' ? '已过期' : '已拒绝 / 已取消';

  const lines: string[] = [];
  if (contextText && contextText.trim().length > 0) {
    lines.push(contextText.trim());
    lines.push('');
  }
  lines.push(`🔐 审批事项：${ticket.actionType}`);
  lines.push(`📋 摘要：${ticket.summary}`);
  lines.push(`${statusIcon} 已处理：${selectedLabel}（${statusZh}）`);
  return lines.join('\n');
}

export class TelegramChannelAdapter implements ChannelAdapter {
  readonly channelId = 'telegram' as const;
  readonly capabilities: ChannelCapabilities = TELEGRAM_CAPABILITIES;

  private readonly ctx: Context;
  private readonly transport: TelegramTransport;
  private readonly codec: TelegramCallbackCodec;
  private readonly nowFn: () => Date;
  private readonly approvalContexts = new Map<string, string>();

  constructor(params: {
    ctx: Context;
    transport: TelegramTransport;
    codec: TelegramCallbackCodec;
    nowFn: () => Date;
  }) {
    this.ctx = params.ctx;
    this.transport = params.transport;
    this.codec = params.codec;
    this.nowFn = params.nowFn;
  }

  isSenderAllowed(senderId: string): boolean {
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (channels) {
      return channels.listAllowedSenders(this.channelId).includes(senderId);
    }
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    return cfg?.channels.telegram.allowedSenderIds.includes(senderId) ?? false;
  }

  async sendMessage(message: OutboundChannelMessage): Promise<OutboundSendResult> {
    const stickerPath = resolveStickerFilePath(this.ctx, message.emotionSticker);
    if (stickerPath) {
      await this.transport.sendPhoto({
        chatId: message.chatId,
        filePath: stickerPath,
        replyToMessageId: message.replyToMessageId,
      });
    }

    const badgePrefix = formatPixelBadge(message.pixelStateBadge);
    const lines: string[] = [];
    const baseText = badgePrefix ? `${badgePrefix} ${message.text}` : message.text;
    if (baseText.trim().length > 0) {
      lines.push(baseText);
    }

    const keyboardRows: TelegramButtonSpec[][] = [];

    if (message.approvalPrompt) {
      const prompt = message.approvalPrompt;
      if (lines.length > 0) {
        lines.push('');
      }
      lines.push(`🔐 待确认 · ${prompt.title}`);
      lines.push(`操作类型：${prompt.actionType}`);
      lines.push(`摘要：${prompt.summary}`);

      const approvalButtons: TelegramButtonSpec[] = prompt.options.map((opt) => ({
        label: opt.decision === 'approve' ? `✅ ${opt.label}` : `❌ ${opt.label}`,
        callbackData: this.codec.encode(prompt.ticketToken, opt.key),
      }));
      keyboardRows.push(approvalButtons);
    }

    if (message.deeplinkUrl) {
      const label = message.deeplinkLabel ?? '立即打开';
      if (isTelegramInlineButtonSafeUrl(message.deeplinkUrl)) {
        keyboardRows.push([{ label: `🔗 ${label}`, url: message.deeplinkUrl }]);
      } else {
        // Custom mobile URI schemes (e.g. bilibili://opus/...) are rendered inline so Telegram API never throws BUTTON_URL_INVALID
        lines.push(`🔗 ${label}: ${message.deeplinkUrl}`);
      }
    }

    const renderedText = lines.length > 0 ? lines.join('\n') : ' ';
    const sent = await this.transport.sendText({
      chatId: message.chatId,
      text: renderedText,
      markdown: message.markdown,
      replyToMessageId: message.replyToMessageId,
      ...(keyboardRows.length > 0 ? { keyboardRows } : {}),
    });

    if (message.approvalPrompt && message.text.trim().length > 0) {
      this.approvalContexts.set(`${message.chatId}:${sent.messageId}`, message.text);
    }

    return {
      messageId: sent.messageId,
      channel: this.channelId,
      deliveredAt: this.nowFn().toISOString(),
    };
  }

  async editMessage(messageId: string, chatId: string, newText: string): Promise<void> {
    await this.transport.editText({
      chatId,
      messageId,
      text: newText,
    });
  }

  async updateApprovalCard(
    messageId: string,
    chatId: string,
    ticket: ApprovalTicket,
  ): Promise<void> {
    const contextText = this.approvalContexts.get(`${chatId}:${messageId}`);
    const updatedText = formatResolvedTelegramApprovalText(ticket, contextText);
    await this.transport.editText({
      chatId,
      messageId,
      text: updatedText,
      keyboardRows: [],
    });
  }
}

export async function apply(
  ctx: Context,
  options: TelegramChannelPluginOptions = {},
): Promise<void> {
  const configSvc = ctx.get(KIMINO_SERVICES.CONFIG);
  const health = ctx.get(KIMINO_SERVICES.HEALTH);
  const channels = ctx.get(KIMINO_SERVICES.CHANNELS);
  const approval = ctx.get(KIMINO_SERVICES.APPROVAL);
  if (!configSvc || !health || !channels || !approval) {
    throw new Error('TelegramChannelPlugin missing required injected Kimino core services');
  }

  const cfg = configSvc.get();
  const nowFn = options.now ?? (() => new Date());
  const enabled = options.enabled ?? cfg.channels.telegram.enabled;
  const botToken = options.botToken ?? cfg.channels.telegram.botToken;
  const proxyUrl = cfg.channels.telegram.proxyUrl;
  const pairingMode = options.pairingMode ?? 'challenge';
  const downloadAttachments = options.downloadAttachments ?? false;

  const codec = new TelegramCallbackCodec();
  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let unregisterAdapter: (() => void) | undefined;
  let activeTransport: TelegramTransport | undefined;

  ctx.effect(() => {
    return async () => {
      disposed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      codec.clear();
      unregisterAdapter?.();
      unregisterAdapter = undefined;
      if (activeTransport) {
        await activeTransport.stop().catch(() => undefined);
        activeTransport = undefined;
      }
    };
  }, 'channel-telegram:lifecycle');

  if (!enabled) {
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportStopped(id, 'Telegram channel disabled');
    });
    return;
  }

  if (!options.transport && !botToken.trim()) {
    const err = new Error('Telegram channel missing botToken');
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportDegraded(id, err, options.backoffOptions);
    });
    return;
  }

  const transport =
    options.transport ??
    options.createTransport?.({ botToken, proxyUrl }) ??
    new GrammyTelegramTransport({
      botToken,
      ...options.grammyOptions,
    });

  activeTransport = transport;

  const adapter = new TelegramChannelAdapter({
    ctx,
    transport,
    codec,
    nowFn,
  });

  unregisterAdapter = channels.registerAdapter(adapter);
  const mediaDir = path.join(cfg.paths.runtimeDir, 'sessions', 'telegram-media');

  const handleInbound = async (event: TelegramInboundEvent): Promise<void> => {
    if (disposed) {
      return;
    }

    if (
      pairingMode !== 'disabled' &&
      pairingMode !== 'passthrough' &&
      !channels.isSenderAllowed('telegram', event.senderId)
    ) {
      if (pairingMode === 'challenge') {
        const challenge = channels.issuePairingChallenge('telegram', event.senderId);
        await adapter
          .sendMessage({
            channel: 'telegram',
            chatId: event.chatId,
            text: `🔒 未授权访问。请在本地终端执行配对命令：\nkimino approve telegram ${challenge.code}\n（有效期至 ${challenge.expiresAt}）`,
            replyToMessageId: event.messageId,
          })
          .catch(() => undefined);
      }
      return;
    }

    const attachments: InboundAttachment[] = [];
    for (const att of event.attachments) {
      let localPath: string | undefined;
      let sizeBytes = att.sizeBytes;

      if (downloadAttachments && transport.downloadFile) {
        try {
          const buf = await transport.downloadFile(att.fileId);
          if (buf) {
            await fs.promises.mkdir(mediaDir, { recursive: true });
            const ext =
              att.type === 'image' ? '.jpg' : att.type === 'audio' ? '.ogg' : '.bin';
            const fileName = att.name ?? `${att.fileId}${ext}`;
            const targetPath = path.join(
              mediaDir,
              `${sanitizeFileSegment(event.messageId)}-${sanitizeFileSegment(fileName)}`,
            );
            await fs.promises.writeFile(targetPath, buf);
            localPath = targetPath;
            sizeBytes = buf.byteLength;
          }
        } catch {
          // Ignore optional attachment download errors
        }
      }

      attachments.push({
        type: att.type,
        ...(att.name ? { name: att.name } : {}),
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        ...(localPath ? { localPath } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      });
    }

    const receivedAt = Number.isFinite(event.timestampSeconds)
      ? new Date(event.timestampSeconds * 1000).toISOString()
      : nowFn().toISOString();

    const inbound: InboundChannelMessage = {
      id: event.messageId,
      channel: 'telegram',
      senderId: event.senderId,
      ...(event.senderName ? { senderName: event.senderName } : {}),
      chatId: event.chatId,
      isDirect: event.isDirect,
      text: event.text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(event.replyToMessageId ? { replyToMessageId: event.replyToMessageId } : {}),
      receivedAt,
      raw: event.raw,
    };

    try {
      await ctx.emit('kimino/inbound-message', inbound);
    } catch {
      // Fault-isolate downstream listeners
    }
  };

  const handleCallbackQuery = async (event: TelegramCallbackQueryEvent): Promise<void> => {
    if (disposed) {
      return;
    }

    const decoded = codec.decode(event.data);
    if (!decoded) {
      return;
    }

    if (pairingMode !== 'disabled' && !channels.isSenderAllowed('telegram', event.senderId)) {
      await transport
        .answerCallbackQuery({
          callbackQueryId: event.callbackQueryId,
          text: '未授权的审批操作',
          showAlert: true,
        })
        .catch(() => undefined);
      return;
    }

    try {
      const resolved = approval.resolveByCallback({
        token: decoded.ticketToken,
        selectedOptionKey: decoded.optionKey,
        channel: 'telegram',
        senderId: event.senderId,
      });

      await transport.answerCallbackQuery({
        callbackQueryId: event.callbackQueryId,
        text: resolved.status === 'approved' ? '✅ 已批准' : '❌ 已拒绝',
      });

      if (event.chatId && event.messageId) {
        await adapter.updateApprovalCard(event.messageId, event.chatId, resolved);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await transport
        .answerCallbackQuery({
          callbackQueryId: event.callbackQueryId,
          text: `审批无法完成：${msg}`,
          showAlert: true,
        })
        .catch(() => undefined);
    }
  };

  const scheduleReconnect = (error: unknown): void => {
    if (disposed) {
      return;
    }
    const record = health.reportDegraded('channel:telegram', error, options.backoffOptions);
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      if (id !== 'channel:telegram') {
        health.reportDegraded(id, error, options.backoffOptions);
      }
    });

    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (disposed) {
        return;
      }
      syncPluginHealthAlias(ctx, () => disposed, (id) => {
        health.reportReconnecting(
          id,
          'Retrying Telegram long polling',
          options.backoffOptions,
        );
      });
      void startTransport();
    }, record.backoffMs);
  };

  const startTransport = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    try {
      await transport.start({
        onMessage: handleInbound,
        onCallbackQuery: handleCallbackQuery,
        onReady: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportHealthy(id, 'Telegram polling active');
            });
          }
        },
        onError: (err) => {
          scheduleReconnect(err);
        },
      });
      if (!disposed) {
        syncPluginHealthAlias(ctx, () => disposed, (id) => {
          health.reportHealthy(id, 'Telegram transport started');
        });
      }
    } catch (err) {
      scheduleReconnect(err);
    }
  };

  await startTransport();
}

export const TelegramChannelPlugin = defineComponent({
  name,
  inject,
  apply,
});
