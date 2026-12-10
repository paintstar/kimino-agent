import fs from 'node:fs';
import path from 'node:path';
import {
  KIMINO_SERVICES,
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
} from '@kimino/core';
import {
  buildFeishuApprovalCard,
  buildFeishuResolvedApprovalCard,
  buildFeishuRichCard,
  formatSoulPixelBadge,
  parseFeishuApprovalActionValue,
} from './cards.js';
import {
  LarkSdkFeishuTransport,
  inferFeishuReceiveIdType,
  type FeishuCardActionTriggerEvent,
  type FeishuCardCallbackResponse,
  type FeishuInboundMessageEvent,
  type FeishuTransport,
} from './transport.js';

export const PACKAGE_NAME = '@kimino/channel-feishu' as const;
export const name = 'channel-feishu';
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.CHANNELS,
  KIMINO_SERVICES.APPROVAL,
] as const;

export type FeishuPairingMode = 'challenge' | 'drop' | 'passthrough' | 'disabled';

export interface FeishuChannelPluginOptions {
  enabled?: boolean;
  appId?: string;
  appSecret?: string;
  streamingCards?: boolean;
  transport?: FeishuTransport;
  createTransport?: (params: { appId: string; appSecret: string }) => FeishuTransport;
  pairingMode?: FeishuPairingMode;
  downloadAttachments?: boolean;
  backoffOptions?: BackoffOptions;
  now?: () => Date;
}

const FEISHU_CAPABILITIES: ChannelCapabilities = {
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
  update('channel:feishu');
  update(name);
}

function stripFeishuMentionPlaceholders(
  text: string,
  mentions?: FeishuInboundMessageEvent['message']['mentions'],
): string {
  if (!mentions || mentions.length === 0) {
    return text.trim();
  }
  let cleaned = text;
  for (const mention of mentions) {
    if (mention.key) {
      cleaned = cleaned.replaceAll(mention.key, '').trim();
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channelId = 'feishu' as const;
  readonly capabilities: ChannelCapabilities = FEISHU_CAPABILITIES;

  private readonly ctx: Context;
  private readonly transport: FeishuTransport;
  private readonly streamingCards: boolean;
  private readonly nowFn: () => Date;
  private readonly messageFormats = new Map<string, 'text' | 'interactive'>();
  private readonly approvalCardContexts = new Map<string, string>();

  constructor(params: {
    ctx: Context;
    transport: FeishuTransport;
    streamingCards: boolean;
    nowFn: () => Date;
  }) {
    this.ctx = params.ctx;
    this.transport = params.transport;
    this.streamingCards = params.streamingCards;
    this.nowFn = params.nowFn;
  }

  isSenderAllowed(senderId: string): boolean {
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (channels) {
      return channels.listAllowedSenders(this.channelId).includes(senderId);
    }
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    return cfg?.channels.feishu.allowedSenderIds.includes(senderId) ?? false;
  }

  async sendMessage(message: OutboundChannelMessage): Promise<OutboundSendResult> {
    const receiveIdType = inferFeishuReceiveIdType(message.chatId);
    let stickerImageKey: string | undefined;

    const stickerPath = resolveStickerFilePath(this.ctx, message.emotionSticker);
    if (stickerPath) {
      const buffer = await fs.promises.readFile(stickerPath);
      stickerImageKey = await this.transport.uploadImage(buffer);
    }

    const soulDisplayName =
      this.ctx.get(KIMINO_SERVICES.CONFIG)?.get().soul.displayName?.trim() || 'Kimino';

    if (message.approvalPrompt) {
      const card = buildFeishuApprovalCard({
        chatId: message.chatId,
        text: message.text,
        prompt: message.approvalPrompt,
        pixelStateBadge: message.pixelStateBadge,
        soulDisplayName,
        stickerImageKey,
        emotionSticker: message.emotionSticker,
        deeplinkUrl: message.deeplinkUrl,
        deeplinkLabel: message.deeplinkLabel,
      });

      const sent = await this.transport.sendMessage({
        receiveId: message.chatId,
        receiveIdType,
        msgType: 'interactive',
        content: JSON.stringify(card),
        replyToMessageId: message.replyToMessageId,
      });

      this.messageFormats.set(sent.messageId, 'interactive');
      if (message.text.trim().length > 0) {
        this.approvalCardContexts.set(sent.messageId, message.text);
      }

      return {
        messageId: sent.messageId,
        channel: this.channelId,
        deliveredAt: this.nowFn().toISOString(),
      };
    }

    const useInteractiveCard =
      Boolean(message.deeplinkUrl) ||
      Boolean(message.pixelStateBadge && message.markdown) ||
      Boolean(message.markdown && this.streamingCards);

    if (useInteractiveCard) {
      const card = buildFeishuRichCard({
        text: message.text,
        pixelStateBadge: message.pixelStateBadge,
        soulDisplayName,
        stickerImageKey,
        emotionSticker: message.emotionSticker,
        deeplinkUrl: message.deeplinkUrl,
        deeplinkLabel: message.deeplinkLabel,
      });

      const sent = await this.transport.sendMessage({
        receiveId: message.chatId,
        receiveIdType,
        msgType: 'interactive',
        content: JSON.stringify(card),
        replyToMessageId: message.replyToMessageId,
      });

      this.messageFormats.set(sent.messageId, 'interactive');
      return {
        messageId: sent.messageId,
        channel: this.channelId,
        deliveredAt: this.nowFn().toISOString(),
      };
    }

    const badgeText = formatSoulPixelBadge(message.pixelStateBadge, soulDisplayName);
    const renderedText = badgeText ? `[${badgeText}] ${message.text}` : message.text;

    const sent = await this.transport.sendMessage({
      receiveId: message.chatId,
      receiveIdType,
      msgType: 'text',
      content: JSON.stringify({ text: renderedText }),
      replyToMessageId: message.replyToMessageId,
    });
    this.messageFormats.set(sent.messageId, 'text');

    if (stickerImageKey) {
      await this.transport.sendMessage({
        receiveId: message.chatId,
        receiveIdType,
        msgType: 'image',
        content: JSON.stringify({ image_key: stickerImageKey }),
      });
    }

    return {
      messageId: sent.messageId,
      channel: this.channelId,
      deliveredAt: this.nowFn().toISOString(),
    };
  }

  async editMessage(messageId: string, _chatId: string, newText: string): Promise<void> {
    const format = this.messageFormats.get(messageId);
    if (format === 'interactive') {
      const updatedCard = buildFeishuRichCard({ text: newText });
      await this.transport.patchCardMessage(messageId, updatedCard);
      return;
    }
    await this.transport.updateTextMessage(messageId, newText);
  }

  async updateApprovalCard(
    messageId: string,
    _chatId: string,
    ticket: ApprovalTicket,
  ): Promise<void> {
    const contextText = this.approvalCardContexts.get(messageId);
    const resolvedCard = buildFeishuResolvedApprovalCard(ticket, contextText);
    await this.transport.patchCardMessage(messageId, resolvedCard);
  }

  getApprovalCardContext(messageId: string): string | undefined {
    return this.approvalCardContexts.get(messageId);
  }
}

export async function apply(
  ctx: Context,
  options: FeishuChannelPluginOptions = {},
): Promise<void> {
  const configSvc = ctx.get(KIMINO_SERVICES.CONFIG);
  const health = ctx.get(KIMINO_SERVICES.HEALTH);
  const channels = ctx.get(KIMINO_SERVICES.CHANNELS);
  const approval = ctx.get(KIMINO_SERVICES.APPROVAL);
  if (!configSvc || !health || !channels || !approval) {
    throw new Error('FeishuChannelPlugin missing required injected Kimino core services');
  }
  const cfg = configSvc.get();
  const nowFn = options.now ?? (() => new Date());

  const enabled = options.enabled ?? cfg.channels.feishu.enabled;
  const appId = options.appId ?? cfg.channels.feishu.appId;
  const appSecret = options.appSecret ?? cfg.channels.feishu.appSecret;
  const streamingCards = options.streamingCards ?? cfg.channels.feishu.streamingCards;
  const pairingMode = options.pairingMode ?? 'challenge';
  const downloadAttachments = options.downloadAttachments ?? true;

  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let unregisterAdapter: (() => void) | undefined;
  let activeTransport: FeishuTransport | undefined;

  ctx.effect(() => {
    return async () => {
      disposed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      unregisterAdapter?.();
      unregisterAdapter = undefined;
      if (activeTransport) {
        await activeTransport.stop().catch(() => undefined);
        activeTransport = undefined;
      }
    };
  }, 'channel-feishu:lifecycle');

  if (!enabled) {
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportStopped(id, 'Feishu channel disabled');
    });
    return;
  }

  if (!options.transport && (!appId.trim() || !appSecret.trim())) {
    const err = new Error('Feishu channel missing appId or appSecret');
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      health.reportDegraded(id, err, options.backoffOptions);
    });
    return;
  }

  const transport =
    options.transport ??
    options.createTransport?.({ appId, appSecret }) ??
    new LarkSdkFeishuTransport({ appId, appSecret });

  activeTransport = transport;

  const adapter = new FeishuChannelAdapter({
    ctx,
    transport,
    streamingCards,
    nowFn,
  });

  unregisterAdapter = channels.registerAdapter(adapter);

  const mediaDir = path.join(cfg.paths.runtimeDir, 'sessions', 'feishu-media');

  const downloadToTemp = async (
    messageId: string,
    fileKey: string,
    resourceType: 'image' | 'file',
    fileNameHint: string,
  ): Promise<{ localPath?: string; sizeBytes?: number }> => {
    if (!downloadAttachments) {
      return {};
    }
    try {
      const buffer = await transport.downloadMessageResource(messageId, fileKey, resourceType);
      await fs.promises.mkdir(mediaDir, { recursive: true });
      const safeName = `${sanitizeFileSegment(messageId)}-${sanitizeFileSegment(fileNameHint)}`;
      const localPath = path.join(mediaDir, safeName);
      await fs.promises.writeFile(localPath, buffer);
      return { localPath, sizeBytes: buffer.byteLength };
    } catch {
      return {};
    }
  };

  const handleInboundMessage = async (event: FeishuInboundMessageEvent): Promise<void> => {
    if (disposed) {
      return;
    }

    const senderIdObj = event.sender?.sender_id;
    const senderId =
      senderIdObj?.open_id ?? senderIdObj?.user_id ?? senderIdObj?.union_id ?? '';
    const msg = event.message;
    if (!senderId || !msg?.message_id || !msg.chat_id) {
      return;
    }

    if (
      pairingMode !== 'disabled' &&
      pairingMode !== 'passthrough' &&
      !channels.isSenderAllowed('feishu', senderId)
    ) {
      if (pairingMode === 'challenge') {
        const challenge = channels.issuePairingChallenge('feishu', senderId);
        await adapter
          .sendMessage({
            channel: 'feishu',
            chatId: msg.chat_id,
            text: `🔒 未授权访问。请在本地终端执行配对命令：\nkimino approve feishu ${challenge.code}\n（有效期至 ${challenge.expiresAt}）`,
            replyToMessageId: msg.message_id,
          })
          .catch(() => undefined);
      }
      return;
    }

    let parsedContent: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(msg.content) as unknown;
      if (parsed && typeof parsed === 'object') {
        parsedContent = parsed as Record<string, unknown>;
      }
    } catch {
      parsedContent = { text: msg.content };
    }

    let text = '';
    const attachments: InboundAttachment[] = [];

    switch (msg.message_type) {
      case 'text': {
        const rawText = typeof parsedContent.text === 'string' ? parsedContent.text : '';
        text = stripFeishuMentionPlaceholders(rawText, msg.mentions);
        break;
      }
      case 'post': {
        const title = typeof parsedContent.title === 'string' ? parsedContent.title.trim() : '';
        const lines: string[] = title ? [title] : [];
        const rows = Array.isArray(parsedContent.content) ? parsedContent.content : [];
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const rowParts: string[] = [];
          for (const item of row) {
            if (!item || typeof item !== 'object') continue;
            const elem = item as Record<string, unknown>;
            if (elem.tag === 'text' && typeof elem.text === 'string') {
              rowParts.push(elem.text);
            } else if (elem.tag === 'a' && typeof elem.href === 'string') {
              const label = typeof elem.text === 'string' ? elem.text : elem.href;
              rowParts.push(`${label} (${elem.href})`);
            } else if (elem.tag === 'img' && typeof elem.image_key === 'string') {
              const downloaded = await downloadToTemp(
                msg.message_id,
                elem.image_key,
                'image',
                `${elem.image_key}.png`,
              );
              attachments.push({
                type: 'image',
                name: `${elem.image_key}.png`,
                ...downloaded,
              });
            }
          }
          if (rowParts.length > 0) {
            lines.push(rowParts.join(''));
          }
        }
        text = stripFeishuMentionPlaceholders(lines.join('\n'), msg.mentions);
        break;
      }
      case 'image': {
        const imageKey =
          typeof parsedContent.image_key === 'string' ? parsedContent.image_key : '';
        if (imageKey) {
          const downloaded = await downloadToTemp(
            msg.message_id,
            imageKey,
            'image',
            `${imageKey}.png`,
          );
          attachments.push({
            type: 'image',
            name: `${imageKey}.png`,
            mimeType: 'image/png',
            ...downloaded,
          });
        }
        break;
      }
      case 'audio': {
        const fileKey =
          typeof parsedContent.file_key === 'string' ? parsedContent.file_key : '';
        if (fileKey) {
          const downloaded = await downloadToTemp(
            msg.message_id,
            fileKey,
            'file',
            `${fileKey}.ogg`,
          );
          attachments.push({
            type: 'audio',
            name: `${fileKey}.ogg`,
            mimeType: 'audio/ogg',
            ...downloaded,
          });
        }
        break;
      }
      case 'file':
      case 'media':
      case 'video': {
        const fileKey =
          typeof parsedContent.file_key === 'string' ? parsedContent.file_key : '';
        const fileName =
          typeof parsedContent.file_name === 'string' && parsedContent.file_name.length > 0
            ? parsedContent.file_name
            : `${fileKey || 'attachment'}.bin`;
        const type: InboundAttachment['type'] =
          msg.message_type === 'media' || msg.message_type === 'video' ? 'video' : 'file';
        if (fileKey) {
          const downloaded = await downloadToTemp(msg.message_id, fileKey, 'file', fileName);
          attachments.push({
            type,
            name: fileName,
            ...downloaded,
          });
        }
        break;
      }
      default: {
        if (typeof parsedContent.text === 'string') {
          text = parsedContent.text;
        }
        break;
      }
    }

    const createTimeMs = msg.create_time ? Number(msg.create_time) : Number.NaN;
    const receivedAt = Number.isFinite(createTimeMs)
      ? new Date(createTimeMs).toISOString()
      : nowFn().toISOString();
    const replyToMessageId = msg.parent_id ?? msg.root_id;

    const inbound: InboundChannelMessage = {
      id: msg.message_id,
      channel: 'feishu',
      senderId,
      chatId: msg.chat_id,
      isDirect: (msg.chat_type ?? 'p2p') === 'p2p',
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      receivedAt,
      raw: event,
    };

    try {
      await ctx.emit('kimino/inbound-message', inbound);
    } catch {
      // Fault-isolate downstream message consumers so WS listener stays alive
    }
  };

  const handleCardAction = async (
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardCallbackResponse | void> => {
    if (disposed) {
      return undefined;
    }

    const parsedAction = parseFeishuApprovalActionValue(event.action?.value);
    if (!parsedAction) {
      return undefined;
    }

    const operatorId =
      event.operator?.open_id ??
      event.open_id ??
      event.operator?.user_id ??
      event.user_id ??
      '';

    if (!operatorId || (pairingMode !== 'disabled' && !channels.isSenderAllowed('feishu', operatorId))) {
      return {
        toast: {
          type: 'error',
          content: '未授权的审批操作',
        },
      };
    }

    const messageId = event.context?.open_message_id ?? event.open_message_id ?? '';
    const chatId =
      event.context?.open_chat_id ?? event.open_chat_id ?? parsedAction.chatId ?? '';

    try {
      const resolvedTicket = approval.resolveByCallback({
        token: parsedAction.ticketToken,
        selectedOptionKey: parsedAction.optionKey,
        channel: 'feishu',
        senderId: operatorId,
      });

      if (messageId) {
        await adapter.updateApprovalCard(messageId, chatId, resolvedTicket);
      }

      return {
        toast: {
          type: 'success',
          content: '✅ 已处理',
        },
        card: {
          type: 'raw',
          data: buildFeishuResolvedApprovalCard(
            resolvedTicket,
            messageId ? adapter.getApprovalCardContext(messageId) : undefined,
          ),
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        toast: {
          type: 'warning',
          content: `审批无法完成：${msg}`,
        },
      };
    }
  };

  const scheduleReconnect = (error: unknown): void => {
    if (disposed) {
      return;
    }
    const record = health.reportDegraded('channel:feishu', error, options.backoffOptions);
    syncPluginHealthAlias(ctx, () => disposed, (id) => {
      if (id !== 'channel:feishu') {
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
        health.reportReconnecting(id, 'Retrying Feishu WS connection', options.backoffOptions);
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
        onMessage: handleInboundMessage,
        onCardAction: handleCardAction,
        onReady: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportHealthy(id, 'Feishu WebSocket connected');
            });
          }
        },
        onReconnecting: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportReconnecting(id, 'Feishu WebSocket reconnecting', options.backoffOptions);
            });
          }
        },
        onReconnected: () => {
          if (!disposed) {
            syncPluginHealthAlias(ctx, () => disposed, (id) => {
              health.reportHealthy(id, 'Feishu WebSocket reconnected');
            });
          }
        },
        onError: (err) => {
          scheduleReconnect(err);
        },
      });
      if (!disposed) {
        syncPluginHealthAlias(ctx, () => disposed, (id) => {
          health.reportHealthy(id, 'Feishu WebSocket active');
        });
      }
    } catch (err) {
      scheduleReconnect(err);
    }
  };

  await startTransport();
}

export const FeishuChannelPlugin = defineComponent({
  name,
  inject,
  apply,
});
