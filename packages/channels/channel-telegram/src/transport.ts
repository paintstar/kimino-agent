import {
  Bot,
  InlineKeyboard,
  InputFile,
  type ApiClientOptions,
  type Transformer,
} from 'grammy';
import type { BotFullInfo, Update } from 'grammy/types';

export interface TelegramButtonSpec {
  label: string;
  callbackData?: string;
  url?: string;
}

export interface TelegramInboundAttachmentDescriptor {
  type: 'image' | 'audio' | 'file' | 'video';
  fileId: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface TelegramInboundEvent {
  messageId: string;
  chatId: string;
  isDirect: boolean;
  senderId: string;
  senderName?: string;
  text: string;
  replyToMessageId?: string;
  timestampSeconds: number;
  attachments: TelegramInboundAttachmentDescriptor[];
  raw: unknown;
}

export interface TelegramCallbackQueryEvent {
  callbackQueryId: string;
  data: string;
  senderId: string;
  senderName?: string;
  chatId?: string;
  messageId?: string;
  raw: unknown;
}

export interface TelegramTransportHandlers {
  onMessage: (event: TelegramInboundEvent) => Promise<void> | void;
  onCallbackQuery: (event: TelegramCallbackQueryEvent) => Promise<void> | void;
  onReady?: () => void;
  onError?: (error: Error) => void;
}

export interface TelegramSendTextOptions {
  chatId: string;
  text: string;
  markdown?: boolean;
  replyToMessageId?: string;
  keyboardRows?: TelegramButtonSpec[][];
}

export interface TelegramEditTextOptions {
  chatId: string;
  messageId: string;
  text: string;
  markdown?: boolean;
  keyboardRows?: TelegramButtonSpec[][];
}

/**
 * Injectable Telegram Bot transport contract for seamless switching between
 * production `grammY` long polling and offline unit testing.
 */
export interface TelegramTransport {
  start(handlers: TelegramTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  sendText(options: TelegramSendTextOptions): Promise<{ messageId: string }>;
  sendPhoto(options: {
    chatId: string;
    filePath: string;
    caption?: string;
    replyToMessageId?: string;
  }): Promise<{ messageId: string }>;
  editText(options: TelegramEditTextOptions): Promise<void>;
  answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<void>;
  downloadFile?(fileId: string): Promise<Buffer | undefined>;
}

export interface GrammyTelegramTransportOptions {
  botToken: string;
  clientOptions?: ApiClientOptions;
  botInfo?: BotFullInfo;
  apiTransformers?: Transformer[];
  enablePolling?: boolean;
}

function buildInlineKeyboard(
  rows?: TelegramButtonSpec[][],
): InlineKeyboard | { inline_keyboard: never[] } | undefined {
  if (!rows) {
    return undefined;
  }
  if (rows.length === 0) {
    return { inline_keyboard: [] };
  }
  const kb = new InlineKeyboard();
  rows.forEach((row, rowIdx) => {
    if (rowIdx > 0) {
      kb.row();
    }
    for (const btn of row) {
      if (btn.url) {
        kb.url(btn.label, btn.url);
      } else if (btn.callbackData !== undefined) {
        kb.text(btn.label, btn.callbackData);
      }
    }
  });
  return kb;
}

function toNumericOrStringChatId(chatId: string): string | number {
  if (/^-?\d+$/.test(chatId)) {
    const asNumber = Number(chatId);
    if (Number.isSafeInteger(asNumber)) {
      return asNumber;
    }
  }
  return chatId;
}

/**
 * Production Telegram transport built directly on `grammY` (`Bot`, `InlineKeyboard`, `InputFile`).
 */
export class GrammyTelegramTransport implements TelegramTransport {
  readonly bot: Bot;
  private readonly options: GrammyTelegramTransportOptions;
  private pollingPromise: Promise<void> | null = null;
  private stopped = false;
  private handlersBound = false;
  private currentHandlers: TelegramTransportHandlers | null = null;

  constructor(options: GrammyTelegramTransportOptions) {
    this.options = options;
    this.bot = new Bot(options.botToken, {
      ...(options.clientOptions ? { client: options.clientOptions } : {}),
      ...(options.botInfo ? { botInfo: options.botInfo } : {}),
    });

    if (options.apiTransformers) {
      for (const transformer of options.apiTransformers) {
        this.bot.api.config.use(transformer);
      }
    }
  }

  private bindBotHandlers(): void {
    if (this.handlersBound) {
      return;
    }
    this.handlersBound = true;

    this.bot.catch((botErr) => {
      const err =
        botErr.error instanceof Error ? botErr.error : new Error(String(botErr.error));
      this.currentHandlers?.onError?.(err);
    });

    this.bot.on('message', async (grammyCtx) => {
      const msg = grammyCtx.message;
      const from = msg.from;
      if (!from) {
        return;
      }

      const attachments: TelegramInboundAttachmentDescriptor[] = [];

      if (msg.photo && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        if (largest) {
          attachments.push({
            type: 'image',
            fileId: largest.file_id,
            mimeType: 'image/jpeg',
            sizeBytes: largest.file_size,
          });
        }
      }

      if (msg.voice) {
        attachments.push({
          type: 'audio',
          fileId: msg.voice.file_id,
          mimeType: msg.voice.mime_type ?? 'audio/ogg',
          sizeBytes: msg.voice.file_size,
        });
      }

      if (msg.audio) {
        attachments.push({
          type: 'audio',
          fileId: msg.audio.file_id,
          name: msg.audio.file_name,
          mimeType: msg.audio.mime_type,
          sizeBytes: msg.audio.file_size,
        });
      }

      if (msg.document) {
        attachments.push({
          type: 'file',
          fileId: msg.document.file_id,
          name: msg.document.file_name,
          mimeType: msg.document.mime_type,
          sizeBytes: msg.document.file_size,
        });
      }

      if (msg.video) {
        attachments.push({
          type: 'video',
          fileId: msg.video.file_id,
          name: msg.video.file_name,
          mimeType: msg.video.mime_type,
          sizeBytes: msg.video.file_size,
        });
      }

      const senderNameParts = [from.first_name, from.last_name].filter(Boolean);
      const senderName =
        senderNameParts.length > 0 ? senderNameParts.join(' ') : from.username;

      const event: TelegramInboundEvent = {
        messageId: String(msg.message_id),
        chatId: String(msg.chat.id),
        isDirect: msg.chat.type === 'private',
        senderId: String(from.id),
        ...(senderName ? { senderName } : {}),
        text: msg.text ?? msg.caption ?? '',
        ...(msg.reply_to_message
          ? { replyToMessageId: String(msg.reply_to_message.message_id) }
          : {}),
        timestampSeconds: msg.date,
        attachments,
        raw: msg,
      };

      await this.currentHandlers?.onMessage(event);
    });

    this.bot.on('callback_query:data', async (grammyCtx) => {
      const cq = grammyCtx.callbackQuery;
      const from = cq.from;
      const senderNameParts = [from.first_name, from.last_name].filter(Boolean);
      const senderName =
        senderNameParts.length > 0 ? senderNameParts.join(' ') : from.username;

      const event: TelegramCallbackQueryEvent = {
        callbackQueryId: cq.id,
        data: cq.data,
        senderId: String(from.id),
        ...(senderName ? { senderName } : {}),
        ...(cq.message ? { chatId: String(cq.message.chat.id) } : {}),
        ...(cq.message ? { messageId: String(cq.message.message_id) } : {}),
        raw: cq,
      };

      await this.currentHandlers?.onCallbackQuery(event);
    });
  }

  async start(handlers: TelegramTransportHandlers): Promise<void> {
    this.stopped = false;
    this.currentHandlers = handlers;
    this.bindBotHandlers();

    await this.bot.init();

    if (this.options.enablePolling === false) {
      handlers.onReady?.();
      return;
    }

    this.pollingPromise = this.bot
      .start({
        onStart: () => {
          handlers.onReady?.();
        },
      })
      .catch((rawErr: unknown) => {
        if (!this.stopped) {
          const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
          handlers.onError?.(err);
        }
      });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.currentHandlers = null;
    if (this.bot.isRunning()) {
      await this.bot.stop();
    }
    if (this.pollingPromise) {
      await this.pollingPromise.catch(() => undefined);
      this.pollingPromise = null;
    }
  }

  async handleUpdate(update: Update): Promise<void> {
    await this.bot.handleUpdate(update);
  }

  async sendText(options: TelegramSendTextOptions): Promise<{ messageId: string }> {
    const targetChatId = toNumericOrStringChatId(options.chatId);
    const replyMarkup = buildInlineKeyboard(options.keyboardRows);
    const replyParams =
      options.replyToMessageId && /^\d+$/.test(options.replyToMessageId)
        ? { message_id: Number(options.replyToMessageId) }
        : undefined;

    try {
      const sent = await this.bot.api.sendMessage(targetChatId, options.text, {
        ...(options.markdown ? { parse_mode: 'Markdown' as const } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        ...(replyParams ? { reply_parameters: replyParams } : {}),
      });
      return { messageId: String(sent.message_id) };
    } catch (err) {
      // Fallback to plain text if legacy Telegram Markdown rejected unescaped punctuation
      if (options.markdown) {
        const sent = await this.bot.api.sendMessage(targetChatId, options.text, {
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...(replyParams ? { reply_parameters: replyParams } : {}),
        });
        return { messageId: String(sent.message_id) };
      }
      throw err;
    }
  }

  async sendPhoto(options: {
    chatId: string;
    filePath: string;
    caption?: string;
    replyToMessageId?: string;
  }): Promise<{ messageId: string }> {
    const targetChatId = toNumericOrStringChatId(options.chatId);
    const replyParams =
      options.replyToMessageId && /^\d+$/.test(options.replyToMessageId)
        ? { message_id: Number(options.replyToMessageId) }
        : undefined;

    const sent = await this.bot.api.sendPhoto(targetChatId, new InputFile(options.filePath), {
      ...(options.caption ? { caption: options.caption } : {}),
      ...(replyParams ? { reply_parameters: replyParams } : {}),
    });
    return { messageId: String(sent.message_id) };
  }

  async editText(options: TelegramEditTextOptions): Promise<void> {
    const targetChatId = toNumericOrStringChatId(options.chatId);
    const msgId = Number(options.messageId);
    const replyMarkup = buildInlineKeyboard(options.keyboardRows);

    await this.bot.api.editMessageText(targetChatId, msgId, options.text, {
      ...(options.markdown ? { parse_mode: 'Markdown' as const } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<void> {
    await this.bot.api.answerCallbackQuery(options.callbackQueryId, {
      ...(options.text ? { text: options.text } : {}),
      ...(options.showAlert !== undefined ? { show_alert: options.showAlert } : {}),
    });
  }

  async downloadFile(fileId: string): Promise<Buffer | undefined> {
    const fileInfo = await this.bot.api.getFile(fileId);
    if (!fileInfo.file_path) {
      return undefined;
    }
    const apiRoot = this.options.clientOptions?.apiRoot ?? 'https://api.telegram.org';
    const fetchFn = this.options.clientOptions?.fetch ?? globalThis.fetch;
    const url = `${apiRoot.replace(/\/$/, '')}/file/bot${this.options.botToken}/${fileInfo.file_path}`;
    const res = await fetchFn(url);
    if (!res.ok) {
      return undefined;
    }
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}

export function isTelegramInlineButtonSafeUrl(url: string): boolean {
  return (
    url.startsWith('https://') || url.startsWith('http://') || url.startsWith('tg://')
  );
}
