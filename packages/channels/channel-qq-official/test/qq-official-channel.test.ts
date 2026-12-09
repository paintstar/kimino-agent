import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  KiminoHost,
  type InboundChannelMessage,
} from '@kimino/core';
import {
  HttpQqOfficialRestTransport,
  QQ_GATEWAY_OP,
  QqOfficialChannelPlugin,
  type QqGatewayFrame,
  type QqOfficialRestTransport,
  type QqSendImagePayload,
  type QqSendTextPayload,
  type QqWebSocketLike,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

class MockQqWebSocket extends EventEmitter implements QqWebSocketLike {
  readyState: number = WebSocket.OPEN;
  sentFrames: QqGatewayFrame[] = [];
  closed = false;

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as QqGatewayFrame);
  }

  close(code: number = 1000): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit('close', code, Buffer.alloc(0));
  }

  terminate(): void {
    this.close(1006);
  }

  serverSend(frame: QqGatewayFrame): void {
    this.emit('message', JSON.stringify(frame));
  }
}

class MockQqRestTransport implements QqOfficialRestTransport {
  failGatewayCount = 0;
  sentTexts: Array<QqSendTextPayload & { messageId: string }> = [];
  sentImages: Array<QqSendImagePayload & { messageId: string }> = [];
  private seq = 0;

  async getAccessToken(): Promise<string> {
    return 'qq_app_access_token_test';
  }

  async getGatewayUrl(): Promise<string> {
    if (this.failGatewayCount > 0) {
      this.failGatewayCount -= 1;
      throw new Error('QQ /gateway 503 Service Unavailable');
    }
    return 'wss://sandbox.api.sgroup.qq.com/websocket';
  }

  async sendText(payload: QqSendTextPayload): Promise<{ messageId: string }> {
    const messageId = `qq_out_${++this.seq}`;
    this.sentTexts.push({ ...payload, messageId });
    return { messageId };
  }

  async sendImage(payload: QqSendImagePayload): Promise<{ messageId: string }> {
    const messageId = `qq_img_${++this.seq}`;
    this.sentImages.push({ ...payload, messageId });
    return { messageId };
  }
}

async function flushAsyncEvents(ms: number = 25): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

describe('@kimino/channel-qq-official (QqOfficialChannelPlugin)', () => {
  let tempDir: string;
  let host: KiminoHost | null = null;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-qq-test-'));
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('completes Identify, Heartbeat, and Resume across WS reconnects and normalizes C2C & Group @ messages', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            qqOfficial: {
              enabled: true,
              appId: '10203040',
              clientSecret: 'qq_sec_001',
              sandbox: true,
              allowedSenderIds: ['qq_openid_owner'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const rest = new MockQqRestTransport();
    const sockets: MockQqWebSocket[] = [];
    const inbound: InboundChannelMessage[] = [];
    host.ctx.on('kimino/inbound-message', (m) => inbound.push(m));

    const handle = await host.registerPlugin(QqOfficialChannelPlugin, {
      restTransport: rest,
      wsFactory: () => {
        const sock = new MockQqWebSocket();
        sockets.push(sock);
        return sock;
      },
      backoffOptions: { baseDelayMs: 20, maxDelayMs: 100 },
    });
    expect(handle).not.toBeNull();
    expect(sockets).toHaveLength(1);

    const ws1 = sockets[0]!;
    // 1. Server sends HELLO -> Client sends IDENTIFY
    ws1.serverSend({
      op: QQ_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 500 },
    });

    expect(ws1.sentFrames[0]).toMatchObject({
      op: QQ_GATEWAY_OP.IDENTIFY,
      d: { token: 'QQBot qq_app_access_token_test' },
    });

    // 2. Server sends READY with session_id
    ws1.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 1,
      t: 'READY',
      d: { session_id: 'qq_sess_alpha' },
    });
    expect(host.health.getHealth('channel:qq-official')?.state).toBe('healthy');

    // 3. Stranger message blocked by Pairing Gate
    ws1.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 2,
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'qq_msg_stranger',
        content: '看看日程',
        author: { user_openid: 'qq_stranger_999' },
      },
    });
    await flushAsyncEvents();
    expect(inbound).toHaveLength(0);
    expect(
      rest.sentTexts.some((t) => t.text.includes('kimino approve qq-official')),
    ).toBe(true);

    // 4. Allowed owner sends C2C message & Group @ message
    ws1.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 3,
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'qq_c2c_1',
        content: '帮我查一下原神前瞻时间',
        timestamp: '2026-12-09T10:30:00Z',
        author: { user_openid: 'qq_openid_owner', username: 'Rover' },
      },
    });

    ws1.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 4,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'qq_grp_1',
        group_openid: 'grp_acg_club',
        content: '<@!10203040>   汇总今天的订阅提醒  ',
        author: { member_openid: 'qq_openid_owner' },
        attachments: [
          {
            content_type: 'image/png',
            filename: 'poster.png',
            url: '//multimedia.nt.qq.com/poster.png',
            size: 4096,
          },
        ],
      },
    });
    await flushAsyncEvents();

    expect(inbound).toHaveLength(2);
    expect(inbound[0]).toMatchObject({
      channel: 'qq-official',
      chatId: 'c2c:qq_openid_owner',
      isDirect: true,
      text: '帮我查一下原神前瞻时间',
    });
    expect(inbound[1]).toMatchObject({
      channel: 'qq-official',
      chatId: 'group:grp_acg_club',
      isDirect: false,
      text: '汇总今天的订阅提醒',
    });
    expect(inbound[1]?.attachments?.[0]).toMatchObject({
      type: 'image',
      url: 'https://multimedia.nt.qq.com/poster.png',
    });

    // 5. Server requests RECONNECT (op 7) -> client reconnects after backoff and sends RESUME (op 6)
    ws1.serverSend({ op: QQ_GATEWAY_OP.RECONNECT });
    expect(host.health.getHealth('channel:qq-official')?.state).toBe('degraded');

    await flushAsyncEvents(45);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;

    ws2.serverSend({
      op: QQ_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 500 },
    });

    expect(ws2.sentFrames[0]).toEqual({
      op: QQ_GATEWAY_OP.RESUME,
      d: {
        token: 'QQBot qq_app_access_token_test',
        session_id: 'qq_sess_alpha',
        seq: 4,
      },
    });

    ws2.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 5,
      t: 'RESUMED',
      d: {},
    });
    expect(host.health.getHealth('channel:qq-official')?.state).toBe('healthy');
  });

  it('supports active/passive msg_id replies, sticker images, deeplinkUrl, and numeric approval resolution', async () => {
    const portraitDir = path.join(tempDir, 'portraits');
    await fs.promises.mkdir(portraitDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(portraitDir, 'animated_cheer.webp'),
      Buffer.from('soul-cheer-sticker'),
    );

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          soul: { assets: { portraitDir } },
          channels: {
            qqOfficial: {
              enabled: true,
              appId: '10203040',
              clientSecret: 'qq_sec_001',
              allowedSenderIds: ['qq_openid_owner'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const rest = new MockQqRestTransport();
    let activeSocket: MockQqWebSocket | null = null;
    await host.registerPlugin(QqOfficialChannelPlugin, {
      restTransport: rest,
      wsFactory: () => {
        activeSocket = new MockQqWebSocket();
        return activeSocket;
      },
    });

    const ticket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: '合入 cc 分支 feat/qq-gateway',
      payload: { branch: 'feat/qq-gateway' },
      boundChannel: 'qq-official',
      boundSenderId: 'qq_openid_owner',
    });

    // Passive reply (`replyToMessageId`) with approvalPrompt + deeplinkUrl + emotionSticker
    await host.channels.send({
      channel: 'qq-official',
      chatId: 'group:grp_acg_club',
      text: 'Kimino 已完成测试校验：',
      replyToMessageId: 'passive_msg_888',
      emotionSticker: 'animated_cheer',
      pixelStateBadge: 'idle_gaze',
      deeplinkUrl: 'bilibili://opus/112233',
      deeplinkLabel: '动态抽奖直达',
      approvalPrompt: {
        ticketToken: ticket.token,
        actionType: ticket.actionType,
        title: '合并确认',
        summary: ticket.summary,
        options: ticket.options,
        expiresAt: ticket.expiresAt,
      },
    });

    expect(rest.sentTexts).toHaveLength(1);
    expect(rest.sentTexts[0]).toMatchObject({
      target: { kind: 'group', groupOpenId: 'grp_acg_club' },
      replyToMessageId: 'passive_msg_888',
      msgSeq: 1,
    });
    expect(rest.sentTexts[0]?.text).toContain('安静待命');
    expect(rest.sentTexts[0]?.text).toContain('bilibili://opus/112233');
    expect(rest.sentTexts[0]?.text).toContain('回复 1 批准合入主分支');
    expect(rest.sentTexts[0]?.text).toContain('回复 2 保留分支自查');

    // Sticker sent on incremented msg_seq = 2 for the same passive msg_id
    expect(rest.sentImages).toHaveLength(1);
    expect(rest.sentImages[0]).toMatchObject({
      replyToMessageId: 'passive_msg_888',
      msgSeq: 2,
    });

    // User replies "@bot 2" in group -> resolves ticket in ApprovalService via resolveByNumericReply
    activeSocket!.serverSend({
      op: QQ_GATEWAY_OP.DISPATCH,
      s: 10,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'passive_msg_889',
        group_openid: 'grp_acg_club',
        content: '<@!10203040> 2',
        author: { member_openid: 'qq_openid_owner' },
      },
    });
    await flushAsyncEvents();

    const updatedTicket = host.approval.getTicket(ticket.token);
    expect(updatedTicket?.status).toBe('approved');
    expect(updatedTicket?.selectedOptionKey).toBe('keep_branch');
    expect(
      rest.sentTexts.some((t) => t.text.includes('✅ 已处理审批：保留分支自查')),
    ).toBe(true);
  });

  it('isolates missing credentials and gateway failures and closes WebSocket + heartbeat timers cleanly on dispose', async () => {
    const baselineTimers = countActiveTimers();

    // Missing credentials -> degraded without crashing host
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            qqOfficial: {
              enabled: true,
              appId: '',
              clientSecret: '',
            },
          },
        },
        env: {},
      },
      approvalOptions: { cleanupIntervalMs: 30_000 },
    });
    await host.start();

    const missingHandle = await host.registerPlugin(QqOfficialChannelPlugin);
    expect(missingHandle).not.toBeNull();
    expect(host.health.getHealth('channel:qq-official')?.state).toBe('degraded');
    await missingHandle?.dispose();

    // Active socket with heartbeat timer -> unloading closes socket & clears heartbeat timer
    const rest = new MockQqRestTransport();
    let createdSocket: MockQqWebSocket | null = null;
    const activeHandle = await host.registerPlugin(QqOfficialChannelPlugin, {
      enabled: true,
      appId: '10203040',
      clientSecret: 'qq_sec_001',
      restTransport: rest,
      wsFactory: () => {
        createdSocket = new MockQqWebSocket();
        return createdSocket;
      },
    });

    createdSocket!.serverSend({
      op: QQ_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 5_000 },
    });

    const timersWithHeartbeat = countActiveTimers();
    expect(timersWithHeartbeat).toBeGreaterThanOrEqual(2);

    await activeHandle?.dispose();
    expect(createdSocket!.closed).toBe(true);
    expect(host.channels.getAdapter('qq-official')).toBeUndefined();
    expect(countActiveTimers()).toBeLessThan(timersWithHeartbeat);

    await host.stop();
    host = null;
    expect(countActiveTimers()).toBeLessThanOrEqual(baselineTimers);
  });

  it('HttpQqOfficialRestTransport caches AppAccessToken and formats sandbox C2C/Group v2 REST calls', async () => {
    const calls: Array<{ url: string; auth?: string; body?: unknown }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ url, auth: headers.Authorization, body });

      if (url.includes('getAppAccessToken')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_qq_v2', expires_in: '7200' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/gateway')) {
        return new Response(
          JSON.stringify({ url: 'wss://sandbox.api.sgroup.qq.com/websocket' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/files')) {
        return new Response(JSON.stringify({ file_info: 'fi_sticker_01' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: 'msg_qq_rest_1' }), { status: 200 });
    };

    const rest = new HttpQqOfficialRestTransport({
      appId: '102030',
      clientSecret: 'sec_xyz',
      sandbox: true,
      fetch: mockFetch,
    });

    const gw = await rest.getGatewayUrl();
    expect(gw).toBe('wss://sandbox.api.sgroup.qq.com/websocket');

    const sentText = await rest.sendText({
      target: { kind: 'c2c', openId: 'user_open_1' },
      text: '你好呀',
      replyToMessageId: 'in_msg_1',
      msgSeq: 1,
    });
    expect(sentText.messageId).toBe('msg_qq_rest_1');

    const sentImg = await rest.sendImage({
      target: { kind: 'group', groupOpenId: 'grp_open_1' },
      buffer: Buffer.from('sticker-bytes'),
      mimeType: 'image/webp',
      replyToMessageId: 'in_msg_1',
      msgSeq: 2,
    });
    expect(sentImg.messageId).toBe('msg_qq_rest_1');

    // Token endpoint should only be called once due to caching
    const tokenCalls = calls.filter((c) => c.url.includes('getAppAccessToken'));
    expect(tokenCalls).toHaveLength(1);
    expect(calls[1]?.auth).toBe('QQBot tok_qq_v2');
  });
});
