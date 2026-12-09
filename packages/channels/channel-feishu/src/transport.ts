import type { Readable } from 'node:stream';
import {
  Client,
  EventDispatcher,
  LoggerLevel,
  WSClient,
} from '@larksuiteoapi/node-sdk';

export type FeishuReceiveIdType = 'chat_id' | 'open_id' | 'union_id' | 'user_id' | 'email';

export interface FeishuRawSenderId {
  open_id?: string;
  user_id?: string;
  union_id?: string;
}

export interface FeishuRawMention {
  key?: string;
  name?: string;
  id?: FeishuRawSenderId;
}

export interface FeishuInboundMessageEvent {
  sender?: {
    sender_id?: FeishuRawSenderId;
    sender_type?: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    create_time?: string;
    chat_id: string;
    chat_type?: 'p2p' | 'group' | string;
    message_type: string;
    content: string;
    mentions?: FeishuRawMention[];
  };
}

export interface FeishuCardActionTriggerEvent {
  open_id?: string;
  user_id?: string;
  open_message_id?: string;
  open_chat_id?: string;
  token?: string;
  operator?: {
    open_id?: string;
    user_id?: string;
    union_id?: string;
    name?: string;
  };
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
  action?: {
    value?: unknown;
    tag?: string;
    name?: string;
    option?: string;
  };
}

export interface FeishuCardCallbackResponse {
  toast?: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
  card?: {
    type: 'raw';
    data: Record<string, unknown>;
  };
}

export interface FeishuTransportHandlers {
  onMessage: (event: FeishuInboundMessageEvent) => Promise<void> | void;
  onCardAction: (
    event: FeishuCardActionTriggerEvent,
  ) => Promise<FeishuCardCallbackResponse | void> | FeishuCardCallbackResponse | void;
  onReady?: () => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  onError?: (error: Error) => void;
}

export interface FeishuSendMessagePayload {
  receiveId: string;
  receiveIdType: FeishuReceiveIdType;
  msgType: string;
  content: string;
  replyToMessageId?: string;
}

/**
 * Injectable transport abstraction wrapping Feishu OpenAPI + `WSClient` so
 * unit tests run completely offline while production runs over real Lark WebSocket.
 */
export interface FeishuTransport {
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  sendMessage(payload: FeishuSendMessagePayload): Promise<{ messageId: string }>;
  updateTextMessage(messageId: string, text: string): Promise<void>;
  patchCardMessage(messageId: string, card: Record<string, unknown>): Promise<void>;
  uploadImage(buffer: Buffer): Promise<string>;
  downloadMessageResource(
    messageId: string,
    fileKey: string,
    resourceType: 'image' | 'file',
  ): Promise<Buffer>;
}

export interface LarkSdkFeishuTransportOptions {
  appId: string;
  appSecret: string;
  loggerLevel?: LoggerLevel;
  handshakeTimeoutMs?: number;
}

async function readableToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/**
 * Production Feishu transport powered by `@larksuiteoapi/node-sdk` `Client` + `WSClient`.
 */
export class LarkSdkFeishuTransport implements FeishuTransport {
  private readonly options: LarkSdkFeishuTransportOptions;
  private readonly client: Client;
  private wsClient: WSClient | null = null;

  constructor(options: LarkSdkFeishuTransportOptions) {
    this.options = options;
    this.client = new Client({
      appId: options.appId,
      appSecret: options.appSecret,
      loggerLevel: options.loggerLevel ?? LoggerLevel.error,
    });
  }

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    if (this.wsClient) {
      this.wsClient.close({ force: true });
      this.wsClient = null;
    }

    const loggerLevel = this.options.loggerLevel ?? LoggerLevel.error;
    const dispatcher = new EventDispatcher({ loggerLevel }).register({
      'im.message.receive_v1': async (data: unknown) => {
        await handlers.onMessage(data as FeishuInboundMessageEvent);
      },
      'card.action.trigger': async (data: unknown) => {
        return await handlers.onCardAction(data as FeishuCardActionTriggerEvent);
      },
    });

    const wsClient = new WSClient({
      appId: this.options.appId,
      appSecret: this.options.appSecret,
      loggerLevel,
      autoReconnect: true,
      ...(this.options.handshakeTimeoutMs !== undefined
        ? { handshakeTimeoutMs: this.options.handshakeTimeoutMs }
        : {}),
      onReady: () => handlers.onReady?.(),
      onReconnecting: () => handlers.onReconnecting?.(),
      onReconnected: () => handlers.onReconnected?.(),
      onError: (err) => handlers.onError?.(err),
    });

    this.wsClient = wsClient;
    await wsClient.start({ eventDispatcher: dispatcher });
  }

  async stop(): Promise<void> {
    if (this.wsClient) {
      this.wsClient.close({ force: true });
      this.wsClient = null;
    }
  }

  async sendMessage(payload: FeishuSendMessagePayload): Promise<{ messageId: string }> {
    if (payload.replyToMessageId) {
      const res = await this.client.im.v1.message.reply({
        path: { message_id: payload.replyToMessageId },
        data: {
          msg_type: payload.msgType,
          content: payload.content,
        },
      });
      const messageId = res?.data?.message_id ?? '';
      return { messageId };
    }

    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: payload.receiveIdType },
      data: {
        receive_id: payload.receiveId,
        msg_type: payload.msgType,
        content: payload.content,
      },
    });
    const messageId = res?.data?.message_id ?? '';
    return { messageId };
  }

  async updateTextMessage(messageId: string, text: string): Promise<void> {
    await this.client.im.v1.message.update({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
  }

  async patchCardMessage(messageId: string, card: Record<string, unknown>): Promise<void> {
    await this.client.im.v1.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(card),
      },
    });
  }

  async uploadImage(buffer: Buffer): Promise<string> {
    const res = (await this.client.im.v1.image.create({
      data: {
        image_type: 'message',
        image: buffer,
      },
    })) as { image_key?: string; data?: { image_key?: string } } | null;

    const key = res?.image_key ?? res?.data?.image_key;
    if (!key) {
      throw new Error('Feishu image upload returned empty image_key');
    }
    return key;
  }

  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    resourceType: 'image' | 'file',
  ): Promise<Buffer> {
    const res = await this.client.im.v1.messageResource.get({
      path: {
        message_id: messageId,
        file_key: fileKey,
      },
      params: {
        type: resourceType,
      },
    });
    return readableToBuffer(res.getReadableStream());
  }
}

export function inferFeishuReceiveIdType(receiveId: string): FeishuReceiveIdType {
  if (receiveId.startsWith('oc_')) {
    return 'chat_id';
  }
  if (receiveId.startsWith('ou_')) {
    return 'open_id';
  }
  if (receiveId.startsWith('on_')) {
    return 'union_id';
  }
  if (receiveId.includes('@')) {
    return 'email';
  }
  return 'chat_id';
}
