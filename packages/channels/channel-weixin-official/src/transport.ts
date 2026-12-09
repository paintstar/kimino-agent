import { randomUUID } from 'node:crypto';
import {
  DEFAULT_WEIXIN_ILINK_BASE_URL,
  type WeixinPersistedSession,
} from './session.js';

export interface WeixinQrCodeTicket {
  qrcodeId: string;
  qrContent: string;
  expiresInSeconds: number;
}

export interface WeixinQrPollResult {
  status: 'waiting' | 'scanned' | 'confirmed' | 'expired';
  botToken?: string;
  accountId?: string;
  ownerUserId?: string;
  baseUrl?: string;
}

export type WeixinRawInboundItem =
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'link';
      title: string;
      description?: string;
      url: string;
    }
  | {
      type: 'image';
      name?: string;
      mimeType?: string;
      url?: string;
      localPath?: string;
      sizeBytes?: number;
    }
  | {
      type: 'voice';
      name?: string;
      mimeType?: string;
      url?: string;
      localPath?: string;
      sizeBytes?: number;
      transcript?: string;
    };

export interface WeixinRawInboundMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  chatId: string;
  contextToken?: string;
  timestampMs?: number;
  items: WeixinRawInboundItem[];
  raw?: unknown;
}

export interface WeixinPollUpdatesResult {
  messages: WeixinRawInboundMessage[];
  nextCursor: string;
  sessionExpired?: boolean;
  suggestedTimeoutMs?: number;
}

/**
 * Injectable transport abstraction modeling the WeChat Official personal assistant
 * iLink QR login & long-polling message protocol.
 */
export interface WeixinOfficialTransport {
  fetchQrCode(signal?: AbortSignal): Promise<WeixinQrCodeTicket>;
  pollQrStatus(qrcodeId: string, signal?: AbortSignal): Promise<WeixinQrPollResult>;
  pollUpdates(
    session: WeixinPersistedSession,
    cursor: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<WeixinPollUpdatesResult>;
  sendText(
    session: WeixinPersistedSession,
    payload: {
      chatId: string;
      text: string;
      contextToken?: string;
      replyToMessageId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ messageId: string }>;
  sendImage(
    session: WeixinPersistedSession,
    payload: {
      chatId: string;
      filePath: string;
      buffer: Buffer;
      mimeType: string;
      contextToken?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ messageId: string }>;
}

export interface HttpWeixinOfficialTransportOptions {
  baseUrl?: string;
  botType?: string;
  channelVersion?: string;
  fetch?: typeof globalThis.fetch;
}

function buildAuthHeaders(botToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken.trim()}`,
  };
}

function parseIlinkRawItems(rawItems: unknown[]): WeixinRawInboundItem[] {
  const items: WeixinRawInboundItem[] = [];
  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const itemType = item.type;

    if (itemType === 1 || itemType === 'text') {
      const textObj = item.text_item as Record<string, unknown> | undefined;
      const text =
        typeof textObj?.text === 'string'
          ? textObj.text
          : typeof item.text === 'string'
            ? item.text
            : '';
      items.push({ type: 'text', text });
    } else if (itemType === 'link' || item.link_item || item.app_msg_item) {
      const linkObj = (item.link_item ?? item.app_msg_item ?? item) as Record<
        string,
        unknown
      >;
      const title = typeof linkObj.title === 'string' ? linkObj.title : '分享链接';
      const description =
        typeof linkObj.desc === 'string'
          ? linkObj.desc
          : typeof linkObj.description === 'string'
            ? linkObj.description
            : undefined;
      const url = typeof linkObj.url === 'string' ? linkObj.url : '';
      items.push({
        type: 'link',
        title,
        ...(description ? { description } : {}),
        url,
      });
    } else if (itemType === 2 || itemType === 'image') {
      const imgObj = (item.image_item ?? item) as Record<string, unknown>;
      items.push({
        type: 'image',
        mimeType: 'image/jpeg',
        ...(typeof imgObj.url === 'string' ? { url: imgObj.url } : {}),
        ...(typeof imgObj.hd_size === 'number' ? { sizeBytes: imgObj.hd_size } : {}),
      });
    } else if (itemType === 3 || itemType === 'voice') {
      const voiceObj = (item.voice_item ?? item) as Record<string, unknown>;
      items.push({
        type: 'voice',
        mimeType: 'audio/silk',
        ...(typeof voiceObj.url === 'string' ? { url: voiceObj.url } : {}),
        ...(typeof voiceObj.text === 'string' && voiceObj.text.length > 0
          ? { transcript: voiceObj.text }
          : {}),
      });
    }
  }
  return items;
}

/**
 * Production HTTP iLink transport compatible with `@tencent-weixin/openclaw-weixin` endpoints.
 */
export class HttpWeixinOfficialTransport implements WeixinOfficialTransport {
  private readonly baseUrl: string;
  private readonly botType: string;
  private readonly channelVersion: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: HttpWeixinOfficialTransportOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_WEIXIN_ILINK_BASE_URL).replace(/\/$/, '');
    this.botType = options.botType ?? '3';
    this.channelVersion = options.channelVersion ?? '0.1.0';
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  async fetchQrCode(signal?: AbortSignal): Promise<WeixinQrCodeTicket> {
    const url = `${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(this.botType)}`;
    const res = await this.fetchFn(url, { method: 'GET', signal });
    if (!res.ok) {
      throw new Error(`Weixin get_bot_qrcode failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      qrcode?: string;
      qrcode_img_content?: string;
      expire_seconds?: number;
    };
    if (!data.qrcode || !data.qrcode_img_content) {
      throw new Error('Weixin get_bot_qrcode returned incomplete QR payload');
    }
    return {
      qrcodeId: data.qrcode,
      qrContent: data.qrcode_img_content,
      expiresInSeconds: data.expire_seconds ?? 300,
    };
  }

  async pollQrStatus(qrcodeId: string, signal?: AbortSignal): Promise<WeixinQrPollResult> {
    const url = `${this.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcodeId)}`;
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { 'iLink-App-ClientVersion': '1' },
      signal,
    });
    if (!res.ok) {
      throw new Error(`Weixin get_qrcode_status failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      status?: string;
      bot_token?: string;
      ilink_bot_id?: string;
      ilink_user_id?: string;
      baseurl?: string;
    };

    switch (data.status) {
      case 'scaned':
      case 'scanned':
        return { status: 'scanned' };
      case 'confirmed':
        return {
          status: 'confirmed',
          botToken: data.bot_token,
          accountId: data.ilink_bot_id,
          ownerUserId: data.ilink_user_id,
          baseUrl: data.baseurl ?? this.baseUrl,
        };
      case 'expired':
        return { status: 'expired' };
      default:
        return { status: 'waiting' };
    }
  }

  async pollUpdates(
    session: WeixinPersistedSession,
    cursor: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<WeixinPollUpdatesResult> {
    const base = (session.baseUrl || this.baseUrl).replace(/\/$/, '');
    const timeoutController = new AbortController();
    const onExternalAbort = (): void => timeoutController.abort(signal.reason);
    signal.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

    try {
      const res = await this.fetchFn(`${base}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: buildAuthHeaders(session.botToken),
        body: JSON.stringify({
          get_updates_buf: cursor,
          base_info: { channel_version: this.channelVersion },
        }),
        signal: timeoutController.signal,
      });

      if (res.status === 401 || res.status === 403) {
        return { messages: [], nextCursor: cursor, sessionExpired: true };
      }
      if (!res.ok) {
        throw new Error(`Weixin getupdates failed with HTTP ${res.status}`);
      }

      const data = (await res.json()) as {
        ret?: number;
        errcode?: number;
        errmsg?: string;
        msgs?: Array<Record<string, unknown>>;
        get_updates_buf?: string;
        longpolling_timeout_ms?: number;
      };

      if (data.errcode === -14 || data.ret === -14) {
        return { messages: [], nextCursor: cursor, sessionExpired: true };
      }
      if ((data.ret !== undefined && data.ret !== 0) || (data.errcode && data.errcode !== 0)) {
        throw new Error(
          `Weixin getupdates API error (${data.errcode ?? data.ret}): ${data.errmsg ?? 'unknown'}`,
        );
      }

      const rawMsgs = Array.isArray(data.msgs) ? data.msgs : [];
      const messages: WeixinRawInboundMessage[] = [];

      for (const rawMsg of rawMsgs) {
        const senderId =
          typeof rawMsg.from_user_id === 'string' ? rawMsg.from_user_id : '';
        if (!senderId) continue;

        const messageId =
          rawMsg.message_id !== undefined
            ? String(rawMsg.message_id)
            : `wx_${randomUUID()}`;
        const rawItems = Array.isArray(rawMsg.item_list) ? rawMsg.item_list : [];
        const items = parseIlinkRawItems(rawItems);

        messages.push({
          messageId,
          senderId,
          chatId: senderId,
          ...(typeof rawMsg.context_token === 'string'
            ? { contextToken: rawMsg.context_token }
            : {}),
          ...(typeof rawMsg.create_time_ms === 'number'
            ? { timestampMs: rawMsg.create_time_ms }
            : {}),
          items,
          raw: rawMsg,
        });
      }

      return {
        messages,
        nextCursor: data.get_updates_buf ?? cursor,
        ...(typeof data.longpolling_timeout_ms === 'number'
          ? { suggestedTimeoutMs: data.longpolling_timeout_ms }
          : {}),
      };
    } catch (err) {
      // Timeout aborts on idle long-poll windows are normal when no外部 signal aborted
      if (!signal.aborted && timeoutController.signal.aborted) {
        return { messages: [], nextCursor: cursor };
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  async sendText(
    session: WeixinPersistedSession,
    payload: {
      chatId: string;
      text: string;
      contextToken?: string;
      replyToMessageId?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ messageId: string }> {
    const base = (session.baseUrl || this.baseUrl).replace(/\/$/, '');
    const clientId = `kimino_${randomUUID()}`;
    const res = await this.fetchFn(`${base}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: buildAuthHeaders(session.botToken),
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: payload.chatId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          ...(payload.contextToken ? { context_token: payload.contextToken } : {}),
          item_list: [
            {
              type: 1,
              text_item: { text: payload.text },
            },
          ],
        },
        base_info: { channel_version: this.channelVersion },
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Weixin sendmessage failed with HTTP ${res.status}`);
    }
    return { messageId: clientId };
  }

  async sendImage(
    session: WeixinPersistedSession,
    payload: {
      chatId: string;
      filePath: string;
      buffer: Buffer;
      mimeType: string;
      contextToken?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ messageId: string }> {
    const base = (session.baseUrl || this.baseUrl).replace(/\/$/, '');
    const clientId = `kimino_img_${randomUUID()}`;
    const res = await this.fetchFn(`${base}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: buildAuthHeaders(session.botToken),
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: payload.chatId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          ...(payload.contextToken ? { context_token: payload.contextToken } : {}),
          item_list: [
            {
              type: 2,
              image_item: {
                mime_type: payload.mimeType,
                data_base64: payload.buffer.toString('base64'),
                hd_size: payload.buffer.byteLength,
              },
            },
          ],
        },
        base_info: { channel_version: this.channelVersion },
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Weixin sendImage failed with HTTP ${res.status}`);
    }
    return { messageId: clientId };
  }
}
