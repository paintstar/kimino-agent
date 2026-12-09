import WebSocket, { type RawData } from 'ws';

export const QQ_AUTH_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const QQ_API_BASE_PRODUCTION = 'https://api.sgroup.qq.com';
export const QQ_API_BASE_SANDBOX = 'https://sandbox.api.sgroup.qq.com';

/**
 * Official QQ Bot Gateway Opcodes.
 */
export const QQ_GATEWAY_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

/**
 * Official QQ Bot Gateway Intent bitmasks:
 * - `DIRECT_MESSAGE` (1 << 12)
 * - `GROUP_AND_C2C_EVENT` (1 << 25)
 * - `PUBLIC_GUILD_MESSAGES` (1 << 30)
 */
export const DEFAULT_QQ_GATEWAY_INTENTS = (1 << 12) | (1 << 25) | (1 << 30);

export interface QqGatewayFrame {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}

export interface QqRawAttachment {
  content_type?: string;
  filename?: string;
  url?: string;
  size?: number;
  width?: number;
  height?: number;
}

export interface QqRawDispatchMessagePayload {
  id: string;
  content?: string;
  timestamp?: string;
  group_openid?: string;
  channel_id?: string;
  guild_id?: string;
  author?: {
    id?: string;
    username?: string;
    user_openid?: string;
    member_openid?: string;
  };
  attachments?: QqRawAttachment[];
}

export type QqTargetChat =
  | { kind: 'c2c'; openId: string }
  | { kind: 'group'; groupOpenId: string }
  | { kind: 'channel'; channelId: string }
  | { kind: 'dms'; guildId: string };

export function parseQqChatId(chatId: string): QqTargetChat {
  if (chatId.startsWith('c2c:')) {
    return { kind: 'c2c', openId: chatId.slice(4) };
  }
  if (chatId.startsWith('group:')) {
    return { kind: 'group', groupOpenId: chatId.slice(6) };
  }
  if (chatId.startsWith('channel:')) {
    return { kind: 'channel', channelId: chatId.slice(8) };
  }
  if (chatId.startsWith('dms:')) {
    return { kind: 'dms', guildId: chatId.slice(4) };
  }
  return { kind: 'c2c', openId: chatId };
}

export interface QqSendTextPayload {
  target: QqTargetChat;
  text: string;
  replyToMessageId?: string;
  msgSeq?: number;
}

export interface QqSendImagePayload {
  target: QqTargetChat;
  buffer: Buffer;
  mimeType: string;
  replyToMessageId?: string;
  msgSeq?: number;
}

/**
 * Injectable REST transport for Official QQ Open Platform Bot v2 APIs.
 */
export interface QqOfficialRestTransport {
  getAccessToken(): Promise<string>;
  getGatewayUrl(): Promise<string>;
  sendText(payload: QqSendTextPayload): Promise<{ messageId: string }>;
  sendImage(payload: QqSendImagePayload): Promise<{ messageId: string }>;
}

/**
 * Minimal `ws` WebSocket interface so unit tests can inject deterministic mock sockets
 * while production uses real `ws` `WebSocket`.
 */
export interface QqWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: RawData | string | Buffer) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  removeAllListeners(): this;
}

export type QqWebSocketFactory = (url: string) => QqWebSocketLike;

export interface HttpQqOfficialRestTransportOptions {
  appId: string;
  clientSecret: string;
  sandbox?: boolean;
  apiBaseUrl?: string;
  tokenUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export class HttpQqOfficialRestTransport implements QqOfficialRestTransport {
  private readonly appId: string;
  private readonly clientSecret: string;
  private readonly apiBaseUrl: string;
  private readonly tokenUrl: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly nowMs: () => number;

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;

  constructor(options: HttpQqOfficialRestTransportOptions) {
    this.appId = options.appId;
    this.clientSecret = options.clientSecret;
    this.apiBaseUrl = (
      options.apiBaseUrl ??
      (options.sandbox !== false ? QQ_API_BASE_SANDBOX : QQ_API_BASE_PRODUCTION)
    ).replace(/\/$/, '');
    this.tokenUrl = options.tokenUrl ?? QQ_AUTH_TOKEN_URL;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.nowMs = options.now ?? (() => Date.now());
  }

  async getAccessToken(): Promise<string> {
    const now = this.nowMs();
    if (this.cachedToken && now + 60_000 < this.tokenExpiresAtMs) {
      return this.cachedToken;
    }

    const res = await this.fetchFn(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: this.appId,
        clientSecret: this.clientSecret,
      }),
    });

    if (!res.ok) {
      throw new Error(`QQ getAppAccessToken failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: string | number;
    };
    if (!data.access_token) {
      throw new Error('QQ getAppAccessToken response missing access_token');
    }

    const expiresInSec = Number(data.expires_in ?? 7200);
    this.cachedToken = data.access_token;
    this.tokenExpiresAtMs = now + (Number.isFinite(expiresInSec) ? expiresInSec : 7200) * 1000;
    return data.access_token;
  }

  private async buildAuthHeaders(): Promise<Record<string, string>> {
    const token = await this.getAccessToken();
    return {
      'Content-Type': 'application/json',
      Authorization: `QQBot ${token}`,
    };
  }

  async getGatewayUrl(): Promise<string> {
    const headers = await this.buildAuthHeaders();
    const res = await this.fetchFn(`${this.apiBaseUrl}/gateway`, {
      method: 'GET',
      headers,
    });
    if (!res.ok) {
      throw new Error(`QQ /gateway discovery failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as { url?: string };
    if (!data.url) {
      throw new Error('QQ /gateway response missing WebSocket url');
    }
    return data.url;
  }

  private resolveMessagesEndpoint(target: QqTargetChat): string {
    switch (target.kind) {
      case 'c2c':
        return `${this.apiBaseUrl}/v2/users/${encodeURIComponent(target.openId)}/messages`;
      case 'group':
        return `${this.apiBaseUrl}/v2/groups/${encodeURIComponent(target.groupOpenId)}/messages`;
      case 'channel':
        return `${this.apiBaseUrl}/channels/${encodeURIComponent(target.channelId)}/messages`;
      case 'dms':
        return `${this.apiBaseUrl}/dms/${encodeURIComponent(target.guildId)}/messages`;
    }
  }

  private resolveFilesEndpoint(target: QqTargetChat): string | undefined {
    if (target.kind === 'c2c') {
      return `${this.apiBaseUrl}/v2/users/${encodeURIComponent(target.openId)}/files`;
    }
    if (target.kind === 'group') {
      return `${this.apiBaseUrl}/v2/groups/${encodeURIComponent(target.groupOpenId)}/files`;
    }
    return undefined;
  }

  async sendText(payload: QqSendTextPayload): Promise<{ messageId: string }> {
    const headers = await this.buildAuthHeaders();
    const endpoint = this.resolveMessagesEndpoint(payload.target);

    const isV2 = payload.target.kind === 'c2c' || payload.target.kind === 'group';
    const body: Record<string, unknown> = isV2
      ? {
          content: payload.text,
          msg_type: 0,
          ...(payload.replyToMessageId ? { msg_id: payload.replyToMessageId } : {}),
          ...(payload.msgSeq !== undefined ? { msg_seq: payload.msgSeq } : {}),
        }
      : {
          content: payload.text,
          ...(payload.replyToMessageId ? { msg_id: payload.replyToMessageId } : {}),
        };

    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`QQ sendText failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as { id?: string };
    return { messageId: data.id ?? `qq_msg_${Date.now()}` };
  }

  async sendImage(payload: QqSendImagePayload): Promise<{ messageId: string }> {
    const headers = await this.buildAuthHeaders();
    const filesEndpoint = this.resolveFilesEndpoint(payload.target);
    if (!filesEndpoint) {
      return this.sendText({
        target: payload.target,
        text: '[图片表情]',
        replyToMessageId: payload.replyToMessageId,
        msgSeq: payload.msgSeq,
      });
    }

    const uploadRes = await this.fetchFn(filesEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        file_type: 1,
        file_data: payload.buffer.toString('base64'),
        srv_send_msg: false,
      }),
    });

    if (!uploadRes.ok) {
      throw new Error(`QQ rich media upload failed with HTTP ${uploadRes.status}`);
    }

    const uploaded = (await uploadRes.json()) as { file_info?: string };
    if (!uploaded.file_info) {
      throw new Error('QQ rich media upload response missing file_info');
    }

    const msgEndpoint = this.resolveMessagesEndpoint(payload.target);
    const sendRes = await this.fetchFn(msgEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        msg_type: 7,
        media: { file_info: uploaded.file_info },
        content: ' ',
        ...(payload.replyToMessageId ? { msg_id: payload.replyToMessageId } : {}),
        ...(payload.msgSeq !== undefined ? { msg_seq: payload.msgSeq } : {}),
      }),
    });

    if (!sendRes.ok) {
      throw new Error(`QQ rich media send failed with HTTP ${sendRes.status}`);
    }

    const sentData = (await sendRes.json()) as { id?: string };
    return { messageId: sentData.id ?? `qq_media_${Date.now()}` };
  }
}

export interface QqGatewayHandlers {
  onDispatch: (eventType: string, payload: unknown) => Promise<void> | void;
  onReady: (sessionId: string) => void;
  onResumed: (sessionId: string) => void;
  onDisconnect: (error: Error) => void;
}

export interface QqGatewaySessionClientOptions {
  rest: QqOfficialRestTransport;
  wsFactory?: QqWebSocketFactory;
  intents?: number;
}

/**
 * Stateful Official QQ Bot WebSocket Gateway client handling `Hello`, `Identify`,
 * `Heartbeat` interval + ACK tracking, `Resume`, `Reconnect`, and `Invalid Session`,
 * with deterministic teardown of all sockets and timers.
 */
export class QqGatewaySessionClient {
  private readonly rest: QqOfficialRestTransport;
  private readonly wsFactory: QqWebSocketFactory;
  private readonly intents: number;

  private socket: QqWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private closedByCaller = false;

  constructor(options: QqGatewaySessionClientOptions) {
    this.rest = options.rest;
    this.wsFactory =
      options.wsFactory ?? ((url: string) => new WebSocket(url) as unknown as QqWebSocketLike);
    this.intents = options.intents ?? DEFAULT_QQ_GATEWAY_INTENTS;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  get currentSeq(): number | null {
    return this.lastSeq;
  }

  async connect(handlers: QqGatewayHandlers): Promise<void> {
    this.closedByCaller = false;
    this.cleanupSocketAndHeartbeat();

    const [accessToken, gatewayUrl] = await Promise.all([
      this.rest.getAccessToken(),
      this.rest.getGatewayUrl(),
    ]);

    if (this.closedByCaller) {
      return;
    }

    const ws = this.wsFactory(gatewayUrl);
    this.socket = ws;
    let notifiedDisconnect = false;

    const reportDisconnectOnce = (err: Error): void => {
      if (this.closedByCaller || notifiedDisconnect || this.socket !== ws) {
        return;
      }
      notifiedDisconnect = true;
      this.cleanupSocketAndHeartbeat();
      handlers.onDisconnect(err);
    };

    const sendFrame = (frame: QqGatewayFrame): void => {
      if (this.closedByCaller || this.socket !== ws) {
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(frame));
      }
    };

    const startHeartbeat = (intervalMs: number): void => {
      if (this.heartbeatTimer !== null) {
        clearInterval(this.heartbeatTimer);
      }
      const safeInterval = Math.max(500, intervalMs);
      this.heartbeatTimer = setInterval(() => {
        if (this.closedByCaller || this.socket !== ws) {
          return;
        }
        sendFrame({
          op: QQ_GATEWAY_OP.HEARTBEAT,
          d: this.lastSeq,
        });
      }, safeInterval);
    };

    ws.on('message', (raw) => {
      if (this.closedByCaller || this.socket !== ws) {
        return;
      }

      let frame: QqGatewayFrame;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        frame = JSON.parse(text) as QqGatewayFrame;
      } catch {
        return;
      }

      if (typeof frame.s === 'number') {
        this.lastSeq = frame.s;
      }

      switch (frame.op) {
        case QQ_GATEWAY_OP.HELLO: {
          const helloData = (frame.d ?? {}) as { heartbeat_interval?: number };
          const heartbeatInterval = helloData.heartbeat_interval ?? 41_250;
          startHeartbeat(heartbeatInterval);

          if (this.sessionId && this.lastSeq !== null) {
            sendFrame({
              op: QQ_GATEWAY_OP.RESUME,
              d: {
                token: `QQBot ${accessToken}`,
                session_id: this.sessionId,
                seq: this.lastSeq,
              },
            });
          } else {
            sendFrame({
              op: QQ_GATEWAY_OP.IDENTIFY,
              d: {
                token: `QQBot ${accessToken}`,
                intents: this.intents,
                shard: [0, 1],
              },
            });
          }
          break;
        }

        case QQ_GATEWAY_OP.HEARTBEAT: {
          sendFrame({
            op: QQ_GATEWAY_OP.HEARTBEAT,
            d: this.lastSeq,
          });
          break;
        }

        case QQ_GATEWAY_OP.HEARTBEAT_ACK: {
          break;
        }

        case QQ_GATEWAY_OP.DISPATCH: {
          const eventType = frame.t ?? '';
          if (eventType === 'READY') {
            const readyData = (frame.d ?? {}) as { session_id?: string };
            if (readyData.session_id) {
              this.sessionId = readyData.session_id;
            }
            handlers.onReady(this.sessionId ?? '');
            break;
          }

          if (eventType === 'RESUMED') {
            handlers.onResumed(this.sessionId ?? '');
            break;
          }

          void Promise.resolve(handlers.onDispatch(eventType, frame.d)).catch(() => {
            // Fault-isolate dispatch handlers
          });
          break;
        }

        case QQ_GATEWAY_OP.RECONNECT: {
          reportDisconnectOnce(new Error('QQ Gateway requested reconnect (op 7)'));
          break;
        }

        case QQ_GATEWAY_OP.INVALID_SESSION: {
          // Clear sessionId & seq so the next reconnect performs a fresh Identify
          this.sessionId = null;
          this.lastSeq = null;
          reportDisconnectOnce(new Error('QQ Gateway reported invalid session (op 9)'));
          break;
        }

        default:
          break;
      }
    });

    ws.on('error', (err) => {
      reportDisconnectOnce(err instanceof Error ? err : new Error(String(err)));
    });

    ws.on('close', (code) => {
      reportDisconnectOnce(new Error(`QQ Gateway WebSocket closed (code ${code})`));
    });
  }

  close(): void {
    this.closedByCaller = true;
    this.cleanupSocketAndHeartbeat();
  }

  private cleanupSocketAndHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.removeAllListeners();
      // Attach silent error sink so async close abort never crashes Node EventEmitter
      ws.on('error', () => undefined);
      try {
        ws.close(1000, 'Plugin disposed');
      } catch {
        ws.terminate?.();
      }
    }
  }
}
