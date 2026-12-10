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
  type OutboundApprovalPrompt,
  type OutboundChannelMessage,
  type OutboundSendResult,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';
import {
  HttpQqOfficialRestTransport,
  QqGatewaySessionClient,
  parseQqChatId,
  type QqOfficialRestTransport,
  type QqRawAttachment,
  type QqRawDispatchMessagePayload,
  type QqWebSocketFactory,
} from './transport.js';

export const PACKAGE_NAME = '@kimino/channel-qq-official' as const;
export const name = 'channel-qq-official';
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.CHANNELS,
  KIMINO_SERVICES.APPROVAL,
] as const;

export type QqPairingMode = 'challenge' | 'drop' | 'passthrough' | 'disabled';

export interface QqOfficialChannelPluginOptions {
  enabled?: boolean;
  appId?: string;
  clientSecret?: string;
  sandbox?: boolean;
  restTransport?: QqOfficialRestTransport;
  wsFactory?: QqWebSocketFactory;
  intents?: number;
  pairingMode?: QqPairingMode;
  interceptNumericApproval?: boolean;
  backoffOptions?: BackoffOptions;
  now?: () => Date;
}

const QQ_CAPABILITIES: ChannelCapabilities = {
  richApprovalCards: false,
  inlineButtons: false,
  streamingEdits: false,
  stickers: true,
  voiceInput: true,
  fileAttachments: true,
};

const PASSIVE_REPLY_WINDOW_MS = 5 * 60 * 1000;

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

function stripQqBotMentions(rawContent: string): string {
  return rawContent
    .replace(/<@!?\d+>/g, '')
    .replace(/^\s*@\S+\s*/, (match) => (rawContent.includes('<@') ? match : ''))
    .trim();
}

function normalizeQqAttachments(rawList?: QqRawAttachment[]): InboundAttachment[] {
  if (!rawList || rawList.length === 0) {
    return [];
  }
  const attachments: InboundAttachment[] = [];
  for (const att of rawList) {
    const mime = att.content_type ?? '';
    let type: InboundAttachment['type'] = 'file';
    if (mime.startsWith('image/')) {
      type = 'image';
    } else if (mime.startsWith('audio/') || mime.includes('voice') || mime.includes('silk')) {
      type = 'audio';
    } else if (mime.startsWith('video/')) {
      type = 'video';
    }
    const normalizedUrl =
      att.url && att.url.startsWith('//') ? `https:${att.url}` : att.url;

    attachments.push({
      type,
      ...(att.filename ? { name: att.filename } : {}),
      ...(mime ? { mimeType: mime } : {}),
      ...(normalizedUrl ? { url: normalizedUrl } : {}),
      ...(typeof att.size === 'number' ? { sizeBytes: att.size } : {}),
    });
  }
  return attachments;
}

function formatFallbackPlainTextApproval(prompt: OutboundApprovalPrompt): string {
  const optionSummary = prompt.options
    .map((opt) => `回复 ${opt.code} ${opt.label}`)
    .join(' / ');
  return `【需确认：${prompt.actionType}】${prompt.summary}\n${optionSummary}`;
}

function isNumericApprovalCode(text: string): text is ApprovalNumericCode {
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
  update('channel:qq-official');
  update(name);
}

export class QqOfficialChannelAdapter implements ChannelAdapter {
  readonly channelId = 'qq-official' as const;
  readonly capabilities: ChannelCapabilities = QQ_CAPABILITIES;

  private readonly ctx: Context;
  private readonly rest: QqOfficialRestTransport;
  private readonly nowFn: () => Date;
  private readonly msgSeqCounters = new Map<string, number>();
  private readonly recentInboundMsgIds = new Map<
    string,
    { msgId: string; receivedAtMs: number }
  >();

  constructor(params: {
    ctx: Context;
    rest: QqOfficialRestTransport;
    nowFn: () => Date;
  }) {
    this.ctx = params.ctx;
    this.rest = params.rest;
    this.nowFn = params.nowFn;
  }

  recordPassiveReplyCandidate(chatId: string, msgId: string): void {
    this.recentInboundMsgIds.set(chatId, {
      msgId,
      receivedAtMs: this.nowFn().getTime(),
    });
  }

  private allocateMsgSeq(msgId: string): number {
    const next = (this.msgSeqCounters.get(msgId) ?? 0) + 1;
    this.msgSeqCounters.set(msgId, next);
    if (this.msgSeqCounters.size > 1024) {
      const oldest = this.msgSeqCounters.keys().next().value;
      if (oldest !== undefined) {
        this.msgSeqCounters.delete(oldest);
      }
    }
    return next;
  }

  private resolveReplyToMsgId(
    chatId: string,
    explicitReplyTo?: string,
  ): string | undefined {
    if (explicitReplyTo) {
      return explicitReplyTo;
    }
    const cached = this.recentInboundMsgIds.get(chatId);
    if (!cached) {
      return undefined;
    }
    if (this.nowFn().getTime() - cached.receivedAtMs > PASSIVE_REPLY_WINDOW_MS) {
      this.recentInboundMsgIds.delete(chatId);
      return undefined;
    }
    return undefined;
  }

  isSenderAllowed(senderId: string): boolean {
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (channels) {
      return channels.listAllowedSenders(this.channelId).includes(senderId);
    }
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    return cfg?.channels.qqOfficial.allowedSenderIds.includes(senderId) ?? false;
  }

  async sendMessage(message: OutboundChannelMessage): Promise<OutboundSendResult> {
    const target = parseQqChatId(message.chatId);
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    const replyToMessageId = this.resolveReplyToMsgId(
      message.chatId,
      message.replyToMessageId,
    );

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
    const textSeq = replyToMessageId ? this.allocateMsgSeq(replyToMessageId) : undefined;

    const sent = await this.rest.sendText({
      target,
      text: finalText,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(textSeq !== undefined ? { msgSeq: textSeq } : {}),
    });

    const stickerPath = resolveStickerFilePath(this.ctx, message.emotionSticker);
    if (stickerPath) {
      const buffer = await fs.promises.readFile(stickerPath);
      const imgSeq = replyToMessageId ? this.allocateMsgSeq(replyToMessageId) : undefined;
      await this.rest.sendImage({
        target,
        buffer,
        mimeType: inferStickerMimeType(stickerPath),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(imgSeq !== undefined ? { msgSeq: imgSeq } : {}),
      });
    }

    return {
      messageId: sent.messageId,
      channel: this.channelId,
      deliveredAt: this.nowFn().toISOString(),
    };
  }
}

export async function apply(
  ctx: Context,
  options: QqOfficialChannelPluginOptions = {},
): Promise<void> {
  const configSvc = ctx.get(KIMINO_SERVICES.CONFIG);
  const healthSvc = ctx.get(KIMINO_SERVICES.HEALTH);
  const channelsSvc = ctx.get(KIMINO_SERVICES.CHANNELS);
  const approvalSvc = ctx.get(KIMINO_SERVICES.APPROVAL);
  if (!configSvc || !healthSvc || !channelsSvc || !approvalSvc) {
    throw new Error('QqOfficialChannelPlugin missing required injected Kimino core services');
  }
  const health = healthSvc;
  const channels = channelsSvc;
  const approval = approvalSvc;

  const cfg = configSvc.get();
  const nowFn = options.now ?? (() => new Date());
  const enabled = options.enabled ?? cfg.channels.qqOfficial.enabled;
  const appId = options.appId ?? cfg.channels.qqOfficial.appId;
  const clientSecret = options.clientSecret ?? cfg.channels.qqOfficial.clientSecret;
  const sandbox = options.sandbox ?? cfg.channels.qqOfficial.sandbox;
  const pairingMode = options.pairingMode ?? 'challenge';
  const interceptNumericApproval = options.interceptNumericApproval ?? true;

  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let unregisterAdapter: (() => void) | undefined;
  let gatewayClient: QqGatewaySessionClient | undefined;

  ctx.effect(() => {
    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      unregisterAdapter?.();
      unregisterAdapter = undefined;
      gatewayClient?.close();
      gatewayClient = undefined;
    };
  }, 'channel-qq-official:lifecycle');

  if (!enabled) {
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportStopped(id, 'QQ Official channel disabled');
    });
    return;
  }

  if (!options.restTransport && (!appId.trim() || !clientSecret.trim())) {
    const err = new Error('QQ Official channel missing appId or clientSecret');
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportDegraded(id, err, options.backoffOptions);
    });
    return;
  }

  const rest =
    options.restTransport ??
    new HttpQqOfficialRestTransport({
      appId,
      clientSecret,
      sandbox,
    });

  const adapter = new QqOfficialChannelAdapter({
    ctx,
    rest,
    nowFn,
  });

  unregisterAdapter = channels.registerAdapter(adapter);

  gatewayClient = new QqGatewaySessionClient({
    rest,
    wsFactory: options.wsFactory,
    intents: options.intents,
  });

  const handleDispatch = async (eventType: string, rawPayload: unknown): Promise<void> => {
    if (disposed || !rawPayload || typeof rawPayload !== 'object') {
      return;
    }

    const payload = rawPayload as QqRawDispatchMessagePayload;
    if (!payload.id) {
      return;
    }

    let chatId = '';
    let senderId = '';
    let isDirect = false;

    if (eventType === 'C2C_MESSAGE_CREATE') {
      senderId = payload.author?.user_openid ?? payload.author?.id ?? '';
      if (!senderId) return;
      chatId = `c2c:${senderId}`;
      isDirect = true;
    } else if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
      senderId = payload.author?.member_openid ?? payload.author?.id ?? '';
      const groupOpenId = payload.group_openid ?? '';
      if (!senderId || !groupOpenId) return;
      chatId = `group:${groupOpenId}`;
      isDirect = false;
    } else if (eventType === 'AT_MESSAGE_CREATE') {
      senderId = payload.author?.id ?? '';
      const channelId = payload.channel_id ?? '';
      if (!senderId || !channelId) return;
      chatId = `channel:${channelId}`;
      isDirect = false;
    } else if (eventType === 'DIRECT_MESSAGE_CREATE') {
      senderId = payload.author?.id ?? '';
      const guildId = payload.guild_id ?? '';
      if (!senderId || !guildId) return;
      chatId = `dms:${guildId}`;
      isDirect = true;
    } else {
      return;
    }

    adapter.recordPassiveReplyCandidate(chatId, payload.id);

    if (
      pairingMode !== 'disabled' &&
      pairingMode !== 'passthrough' &&
      !channels.isSenderAllowed('qq-official', senderId)
    ) {
      if (pairingMode === 'challenge') {
        const challenge = channels.issuePairingChallenge('qq-official', senderId);
        await adapter
          .sendMessage({
            channel: 'qq-official',
            chatId,
            text: `🔒 未授权访问。请在本地终端执行配对命令：\nkimino approve qq-official ${challenge.code}\n（有效期至 ${challenge.expiresAt}）`,
            replyToMessageId: payload.id,
          })
          .catch(() => undefined);
      }
      return;
    }

    const cleanedText = stripQqBotMentions(payload.content ?? '');
    const attachments = normalizeQqAttachments(payload.attachments);

    if (
      interceptNumericApproval &&
      attachments.length === 0 &&
      isNumericApprovalCode(cleanedText)
    ) {
      const resolvedTicket = approval.resolveByNumericReply({
        channel: 'qq-official',
        senderId,
        code: cleanedText,
      });

      if (resolvedTicket) {
        const selectedOption = resolvedTicket.options.find(
          (opt) => opt.key === resolvedTicket.selectedOptionKey,
        );
        const statusZh = resolvedTicket.status === 'approved' ? '已批准' : '已拒绝 / 已取消';
        await adapter
          .sendMessage({
            channel: 'qq-official',
            chatId,
            text: `✅ 已处理审批：${selectedOption?.label ?? resolvedTicket.selectedOptionKey}（${statusZh}）`,
            replyToMessageId: payload.id,
          })
          .catch(() => undefined);
        return;
      }
    }

    const parsedTs = payload.timestamp ? Date.parse(payload.timestamp) : Number.NaN;
    const receivedAt = Number.isFinite(parsedTs)
      ? new Date(parsedTs).toISOString()
      : nowFn().toISOString();

    const inbound: InboundChannelMessage = {
      id: payload.id,
      channel: 'qq-official',
      senderId,
      ...(payload.author?.username ? { senderName: payload.author.username } : {}),
      chatId,
      isDirect,
      text: cleanedText,
      ...(attachments.length > 0 ? { attachments } : {}),
      receivedAt,
      raw: payload,
    };

    try {
      await ctx.emit('kimino/inbound-message', inbound);
    } catch {
      // Fault-isolate downstream listeners
    }
  };

  const scheduleReconnect = (error: unknown): void => {
    if (disposed) {
      return;
    }
    const record = health.reportDegraded('channel:qq-official', error, options.backoffOptions);
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      if (id !== 'channel:qq-official') {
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
          'Reconnecting QQ Official WebSocket Gateway',
          options.backoffOptions,
        );
      });
      void connectGateway();
    }, record.backoffMs);
  };

  const connectGateway = async (): Promise<void> => {
    if (disposed || !gatewayClient) {
      return;
    }
    try {
      await gatewayClient.connect({
        onDispatch: handleDispatch,
        onReady: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportHealthy(id, 'QQ Official Gateway READY');
            });
          }
        },
        onResumed: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportHealthy(id, 'QQ Official Gateway RESUMED');
            });
          }
        },
        onDisconnect: (err) => {
          scheduleReconnect(err);
        },
      });
    } catch (err) {
      scheduleReconnect(err);
    }
  };

  await connectGateway();
}

export const QqOfficialChannelPlugin = defineComponent({
  name,
  inject,
  apply,
});
