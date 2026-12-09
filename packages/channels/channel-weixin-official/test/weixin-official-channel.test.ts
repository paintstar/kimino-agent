import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KiminoHost,
  type InboundChannelMessage,
} from '@kimino/core';
import {
  HttpWeixinOfficialTransport,
  WeixinOfficialChannelAdapter,
  WeixinOfficialChannelPlugin,
  getLoginStatus,
  requestQrLogin,
  type WeixinOfficialTransport,
  type WeixinPersistedSession,
  type WeixinPollUpdatesResult,
  type WeixinQrCodeTicket,
  type WeixinQrPollResult,
  type WeixinRawInboundMessage,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

class MockWeixinTransport implements WeixinOfficialTransport {
  qrPollQueue: WeixinQrPollResult[] = [];
  sentTexts: Array<{ chatId: string; text: string; contextToken?: string; messageId: string }> = [];
  sentImages: Array<{ chatId: string; filePath: string; byteLength: number; mimeType: string }> =
    [];
  failPollCount = 0;

  private readonly pendingBatches: WeixinPollUpdatesResult[] = [];
  private wakeResolver: (() => void) | null = null;
  private msgSeq = 0;

  enqueueUpdates(batch: WeixinPollUpdatesResult): void {
    this.pendingBatches.push(batch);
    const wake = this.wakeResolver;
    this.wakeResolver = null;
    wake?.();
  }

  async fetchQrCode(): Promise<WeixinQrCodeTicket> {
    return {
      qrcodeId: 'qr_ticket_001',
      qrContent: 'https://ilinkai.weixin.qq.com/qr/qr_ticket_001',
      expiresInSeconds: 300,
    };
  }

  async pollQrStatus(_qrcodeId: string): Promise<WeixinQrPollResult> {
    return this.qrPollQueue.shift() ?? { status: 'waiting' };
  }

  async pollUpdates(
    _session: WeixinPersistedSession,
    cursor: string,
    _timeoutMs: number,
    signal: AbortSignal,
  ): Promise<WeixinPollUpdatesResult> {
    if (this.failPollCount > 0) {
      this.failPollCount -= 1;
      throw new Error('Weixin iLink long-poll ECONNRESET');
    }

    if (this.pendingBatches.length > 0) {
      return this.pendingBatches.shift()!;
    }

    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          this.wakeResolver = null;
          resolve();
        };
        this.wakeResolver = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    return this.pendingBatches.shift() ?? { messages: [], nextCursor: cursor };
  }

  async sendText(
    _session: WeixinPersistedSession,
    payload: { chatId: string; text: string; contextToken?: string },
  ): Promise<{ messageId: string }> {
    const messageId = `wx_out_${++this.msgSeq}`;
    this.sentTexts.push({ ...payload, messageId });
    return { messageId };
  }

  async sendImage(
    _session: WeixinPersistedSession,
    payload: { chatId: string; filePath: string; buffer: Buffer; mimeType: string },
  ): Promise<{ messageId: string }> {
    const messageId = `wx_img_${++this.msgSeq}`;
    this.sentImages.push({
      chatId: payload.chatId,
      filePath: payload.filePath,
      byteLength: payload.buffer.byteLength,
      mimeType: payload.mimeType,
    });
    return { messageId };
  }
}

async function flushAsyncEvents(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
}

describe('@kimino/channel-weixin-official (WeixinOfficialChannelPlugin)', () => {
  let tempDir: string;
  let host: KiminoHost | null = null;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-wx-test-'));
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('drives QR login state machine, persists session to runtimeDir/sessions/weixin-official.json, and receives text/link/image/voice messages', async () => {
    const runtimeDir = path.join(tempDir, 'runtime');
    const expectedSessionFile = path.join(runtimeDir, 'sessions', 'weixin-official.json');

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir },
          channels: {
            weixinOfficial: {
              enabled: true,
              pollTimeoutMs: 5000,
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockWeixinTransport();
    const inbound: InboundChannelMessage[] = [];
    host.ctx.on('kimino/inbound-message', (msg) => inbound.push(msg));

    const handle = await host.registerPlugin(WeixinOfficialChannelPlugin, { transport });
    expect(handle).not.toBeNull();

    // Before QR login: registered adapter reports logged_out & channel degraded (not crashing host)
    const adapter = host.channels.getAdapter('weixin-official') as WeixinOfficialChannelAdapter;
    expect(adapter).toBeInstanceOf(WeixinOfficialChannelAdapter);
    expect(adapter.getLoginStatus().state).toBe('logged_out');
    expect(host.health.getHealth('channel:weixin-official')?.state).toBe('degraded');

    // Start QR login via public helper
    const qrInit = await requestQrLogin({ ctx: host.ctx, smallQr: true });
    expect(qrInit.status.state).toBe('qr_pending');
    expect(qrInit.status.qrcodeId).toBe('qr_ticket_001');
    expect(qrInit.status.qrTerminalAscii).toBeTruthy();

    // Transition: scanned -> confirmed
    transport.qrPollQueue.push(
      { status: 'scanned' },
      {
        status: 'confirmed',
        botToken: 'ilink_secret_token_001',
        accountId: 'wx_bot_001',
        ownerUserId: 'wxid_owner_alice',
        baseUrl: 'https://ilinkai.weixin.qq.com',
      },
    );

    const observedStates: string[] = [];
    const finalStatus = await adapter.waitForQrLogin({
      pollIntervalMs: 10,
      timeoutMs: 2000,
      onStatusChange: (s) => observedStates.push(s.state),
    });

    expect(observedStates).toEqual(['qr_scanned', 'authenticated']);
    expect(finalStatus.state).toBe('authenticated');
    expect((await getLoginStatus({ ctx: host.ctx })).state).toBe('authenticated');
    expect(fs.existsSync(expectedSessionFile)).toBe(true);

    const savedJson = JSON.parse(fs.readFileSync(expectedSessionFile, 'utf8')) as {
      botToken: string;
      ownerUserId: string;
    };
    expect(savedJson.botToken).toBe('ilink_secret_token_001');
    expect(savedJson.ownerUserId).toBe('wxid_owner_alice');
    expect(host.health.getHealth('channel:weixin-official')?.state).toBe('healthy');

    // Enqueue private text, link share, image, voice, and an unauthorized stranger message
    const rawBatch: WeixinRawInboundMessage[] = [
      {
        messageId: 'wx_in_stranger',
        senderId: 'wxid_stranger_bob',
        chatId: 'wxid_stranger_bob',
        items: [{ type: 'text', text: '偷看备忘录' }],
      },
      {
        messageId: 'wx_in_1',
        senderId: 'wxid_owner_alice',
        chatId: 'wxid_owner_alice',
        contextToken: 'ctx_tok_alice',
        items: [{ type: 'text', text: '把今天下午三点的会议记一下' }],
      },
      {
        messageId: 'wx_in_2',
        senderId: 'wxid_owner_alice',
        chatId: 'wxid_owner_alice',
        items: [
          {
            type: 'link',
            title: '鸣潮 2.8 版本更新公告',
            description: '新共鸣者与前瞻活动汇总',
            url: 'https://mc.kurogames.com/news/28',
          },
        ],
      },
      {
        messageId: 'wx_in_3',
        senderId: 'wxid_owner_alice',
        chatId: 'wxid_owner_alice',
        items: [{ type: 'image', url: 'https://cdn.weixin.qq.com/img1.jpg', sizeBytes: 12345 }],
      },
      {
        messageId: 'wx_in_4',
        senderId: 'wxid_owner_alice',
        chatId: 'wxid_owner_alice',
        items: [
          {
            type: 'voice',
            url: 'https://cdn.weixin.qq.com/voice1.silk',
            transcript: '晚上十点提醒我领月卡',
          },
        ],
      },
    ];

    transport.enqueueUpdates({
      messages: rawBatch,
      nextCursor: 'cursor_v2',
    });
    await flushAsyncEvents();

    // Stranger got pairing challenge and did not trigger kimino/inbound-message
    expect(
      transport.sentTexts.some(
        (m) =>
          m.chatId === 'wxid_stranger_bob' &&
          m.text.includes('kimino approve weixin-official'),
      ),
    ).toBe(true);

    expect(inbound).toHaveLength(4);
    expect(inbound[0]?.text).toBe('把今天下午三点的会议记一下');
    expect(inbound[1]?.text).toContain('[链接分享] 鸣潮 2.8 版本更新公告');
    expect(inbound[1]?.text).toContain('https://mc.kurogames.com/news/28');
    expect(inbound[2]?.attachments?.[0]?.type).toBe('image');
    expect(inbound[3]?.attachments?.[0]?.type).toBe('audio');
    expect(inbound[3]?.text).toBe('晚上十点提醒我领月卡');
  });

  it('formats plain-text numeric approval prompts, sends emotionSticker image, and resolves single-digit reply via ApprovalService', async () => {
    const runtimeDir = path.join(tempDir, 'runtime');
    const sessionDir = path.join(runtimeDir, 'sessions');
    const portraitDir = path.join(tempDir, 'portraits');
    await fs.promises.mkdir(sessionDir, { recursive: true });
    await fs.promises.mkdir(portraitDir, { recursive: true });

    await fs.promises.writeFile(
      path.join(portraitDir, 'question_chin.webp'),
      Buffer.from('soul-question-chin-webp'),
    );

    const nowIso = new Date().toISOString();
    await fs.promises.writeFile(
      path.join(sessionDir, 'weixin-official.json'),
      JSON.stringify({
        botToken: 'ilink_tok_ready',
        accountId: 'wx_bot_ready',
        ownerUserId: 'wxid_owner_1',
        baseUrl: 'https://ilinkai.weixin.qq.com',
        syncCursor: 'cur_0',
        authenticatedAt: nowIso,
        updatedAt: nowIso,
      }),
    );

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir },
          soul: { assets: { portraitDir } },
          channels: {
            weixinOfficial: {
              enabled: true,
              allowedSenderIds: ['wxid_owner_1'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockWeixinTransport();
    const inbound: InboundChannelMessage[] = [];
    host.ctx.on('kimino/inbound-message', (m) => inbound.push(m));

    await host.registerPlugin(WeixinOfficialChannelPlugin, { transport });

    const ticket = host.approval.createTicket({
      actionType: 'worker_plan',
      summary: '在 worktree 中重构 CalDAV 时区归一化模块',
      payload: { taskId: 'task_cal_1' },
      boundChannel: 'weixin-official',
      boundSenderId: 'wxid_owner_1',
    });

    await host.channels.send({
      channel: 'weixin-official',
      chatId: 'wxid_owner_1',
      text: 'Kimino 收到了 agy 的执行计划，请过目：',
      emotionSticker: 'question_chin',
      pixelStateBadge: 'thinking_question',
      deeplinkUrl: 'bilibili://space/1955897084',
      approvalPrompt: {
        ticketToken: ticket.token,
        actionType: ticket.actionType,
        title: 'Worker 计划确认',
        summary: ticket.summary,
        options: ticket.options,
        expiresAt: ticket.expiresAt,
      },
    });

    expect(transport.sentTexts).toHaveLength(1);
    const promptBody = transport.sentTexts[0]!.text;
    expect(promptBody).toContain('歪头思考');
    expect(promptBody).toContain('回复 1 批准执行');
    expect(promptBody).toContain('回复 2 补充要求 / 暂缓');
    expect(promptBody).toContain('回复 3 取消');
    expect(promptBody).toContain('bilibili://space/1955897084');

    // Sticker image sent alongside text
    expect(transport.sentImages).toHaveLength(1);
    expect(transport.sentImages[0]?.mimeType).toBe('image/webp');

    // User replies "1" in WeChat -> resolves ticket in ApprovalService
    transport.enqueueUpdates({
      messages: [
        {
          messageId: 'wx_reply_num_1',
          senderId: 'wxid_owner_1',
          chatId: 'wxid_owner_1',
          items: [{ type: 'text', text: ' 1 ' }],
        },
      ],
      nextCursor: 'cur_1',
    });
    await flushAsyncEvents();

    expect(host.approval.getTicket(ticket.token)?.status).toBe('approved');
    expect(inbound).toHaveLength(0);
    expect(
      transport.sentTexts.some((t) => t.text.includes('✅ 已处理审批：批准执行')),
    ).toBe(true);
  });

  it('aborts long-poll AbortController and clears retry backoff timers cleanly on plugin dispose', async () => {
    const baselineTimers = countActiveTimers();
    const runtimeDir = path.join(tempDir, 'runtime');
    const sessionDir = path.join(runtimeDir, 'sessions');
    await fs.promises.mkdir(sessionDir, { recursive: true });
    const nowIso = new Date().toISOString();
    await fs.promises.writeFile(
      path.join(sessionDir, 'weixin-official.json'),
      JSON.stringify({
        botToken: 'ilink_tok_err',
        accountId: 'wx_bot_err',
        ownerUserId: 'wxid_owner_1',
        baseUrl: 'https://ilinkai.weixin.qq.com',
        syncCursor: '',
        authenticatedAt: nowIso,
        updatedAt: nowIso,
      }),
    );

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir },
          channels: {
            weixinOfficial: {
              enabled: true,
            },
          },
        },
        env: {},
      },
      approvalOptions: { cleanupIntervalMs: 30_000 },
    });
    await host.start();

    const transport = new MockWeixinTransport();
    transport.failPollCount = 5;

    const handle = await host.registerPlugin(WeixinOfficialChannelPlugin, {
      transport,
      backoffOptions: { baseDelayMs: 20_000, maxDelayMs: 60_000 },
    });
    expect(handle).not.toBeNull();
    await flushAsyncEvents();

    expect(host.health.getHealth('channel:weixin-official')?.state).toBe('degraded');
    expect(host.health.getHealth('channel:weixin-official')?.backoffMs).toBe(20_000);
    const timersDuringBackoff = countActiveTimers();
    expect(timersDuringBackoff).toBeGreaterThanOrEqual(2);

    await handle?.dispose();
    expect(host.channels.getAdapter('weixin-official')).toBeUndefined();
    expect(countActiveTimers()).toBeLessThan(timersDuringBackoff);

    await host.stop();
    host = null;
    expect(countActiveTimers()).toBeLessThanOrEqual(baselineTimers);
  });

  it('HttpWeixinOfficialTransport speaks iLink QR and getupdates/sendmessage wire format with injected fetch', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, init });

      if (url.includes('/ilink/bot/get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_99',
            qrcode_img_content: 'https://ilinkai.weixin.qq.com/qr/99',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/ilink/bot/get_qrcode_status')) {
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'tok_99',
            ilink_bot_id: 'bot_99',
            ilink_user_id: 'usr_99',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/ilink/bot/getupdates')) {
        return new Response(
          JSON.stringify({
            ret: 0,
            get_updates_buf: 'buf_next',
            msgs: [
              {
                message_id: 501,
                from_user_id: 'usr_99',
                context_token: 'ct_501',
                item_list: [{ type: 1, text_item: { text: '你好 Kimino' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
    };

    const httpTransport = new HttpWeixinOfficialTransport({ fetch: mockFetch });
    const qr = await httpTransport.fetchQrCode();
    expect(qr.qrcodeId).toBe('qr_99');

    const status = await httpTransport.pollQrStatus('qr_99');
    expect(status).toMatchObject({
      status: 'confirmed',
      botToken: 'tok_99',
      accountId: 'bot_99',
      ownerUserId: 'usr_99',
    });

    const nowIso = new Date().toISOString();
    const session: WeixinPersistedSession = {
      botToken: 'tok_99',
      accountId: 'bot_99',
      ownerUserId: 'usr_99',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      syncCursor: '',
      authenticatedAt: nowIso,
      updatedAt: nowIso,
    };

    const controller = new AbortController();
    const polled = await httpTransport.pollUpdates(session, '', 5000, controller.signal);
    expect(polled.nextCursor).toBe('buf_next');
    expect(polled.messages[0]?.items[0]).toEqual({ type: 'text', text: '你好 Kimino' });

    const sent = await httpTransport.sendText(session, {
      chatId: 'usr_99',
      text: '收到啦！',
      contextToken: 'ct_501',
    });
    expect(sent.messageId).toContain('kimino_');
    expect(requests).toHaveLength(4);
  });
});
