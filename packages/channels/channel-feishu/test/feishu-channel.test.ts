import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KiminoHost,
  type InboundChannelMessage,
} from '@kimino/core';
import {
  FeishuChannelPlugin,
  type FeishuCardActionTriggerEvent,
  type FeishuCardCallbackResponse,
  type FeishuInboundMessageEvent,
  type FeishuSendMessagePayload,
  type FeishuTransport,
  type FeishuTransportHandlers,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

class MockFeishuTransport implements FeishuTransport {
  handlers: FeishuTransportHandlers | null = null;
  startedCount = 0;
  stoppedCount = 0;
  failNextStarts = 0;
  sentMessages: Array<FeishuSendMessagePayload & { messageId: string }> = [];
  updatedTexts: Array<{ messageId: string; text: string }> = [];
  patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  uploadedImages: Array<{ imageKey: string; byteLength: number }> = [];
  resources = new Map<string, Buffer>();

  private messageSeq = 0;
  private imageSeq = 0;

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.startedCount += 1;
    if (this.failNextStarts > 0) {
      this.failNextStarts -= 1;
      throw new Error('Feishu WS endpoint unreachable');
    }
    this.handlers = handlers;
    handlers.onReady?.();
  }

  async stop(): Promise<void> {
    this.stoppedCount += 1;
    this.handlers = null;
  }

  async sendMessage(payload: FeishuSendMessagePayload): Promise<{ messageId: string }> {
    const messageId = `om_feishu_${++this.messageSeq}`;
    this.sentMessages.push({ ...payload, messageId });
    return { messageId };
  }

  async updateTextMessage(messageId: string, text: string): Promise<void> {
    this.updatedTexts.push({ messageId, text });
  }

  async patchCardMessage(messageId: string, card: Record<string, unknown>): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }

  async uploadImage(buffer: Buffer): Promise<string> {
    const imageKey = `img_v3_soul_${++this.imageSeq}`;
    this.uploadedImages.push({ imageKey, byteLength: buffer.byteLength });
    return imageKey;
  }

  async downloadMessageResource(
    _messageId: string,
    fileKey: string,
    _resourceType: 'image' | 'file',
  ): Promise<Buffer> {
    return this.resources.get(fileKey) ?? Buffer.from(`resource:${fileKey}`);
  }

  async simulateInbound(event: FeishuInboundMessageEvent): Promise<void> {
    await this.handlers?.onMessage(event);
  }

  async simulateCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardCallbackResponse | void> {
    return await this.handlers?.onCardAction(event);
  }
}

describe('@kimino/channel-feishu (FeishuChannelPlugin)', () => {
  let tempDir: string;
  let host: KiminoHost | null = null;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-feishu-test-'));
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('registers adapter, sends Markdown/sticker/pixel-badge/deeplink cards, and supports streaming editMessage', async () => {
    const portraitDir = path.join(tempDir, 'portraits');
    await fs.promises.mkdir(portraitDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(portraitDir, 'ack_peace.webp'),
      Buffer.from('fake-webp-sticker-bytes'),
    );

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir: path.join(tempDir, 'runtime') },
          soul: {
            assets: {
              portraitDir,
            },
          },
          channels: {
            feishu: {
              enabled: true,
              appId: 'cli_test_app',
              appSecret: 'sec_test_secret',
              allowedSenderIds: ['ou_owner_1'],
              streamingCards: true,
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockFeishuTransport();
    const handle = await host.registerPlugin(FeishuChannelPlugin, { transport });
    expect(handle).not.toBeNull();

    const adapter = host.channels.getAdapter('feishu');
    expect(adapter).toBeDefined();
    expect(adapter?.capabilities.richApprovalCards).toBe(true);
    expect(adapter?.capabilities.streamingEdits).toBe(true);

    const sendRes = await host.channels.send({
      channel: 'feishu',
      chatId: 'oc_group_001',
      text: '**鸣潮前瞻兑换码**已捕获！',
      markdown: true,
      emotionSticker: 'ack_peace',
      pixelStateBadge: 'jumping_celebrate',
      deeplinkUrl: 'bilibili://opus/998877',
      deeplinkLabel: '前往B站动态',
    });

    expect(sendRes.messageId).toBe('om_feishu_1');
    expect(transport.uploadedImages).toHaveLength(1);
    expect(transport.uploadedImages[0]?.imageKey).toBe('img_v3_soul_1');

    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.msgType).toBe('interactive');
    const cardJson = JSON.parse(transport.sentMessages[0]!.content) as {
      elements: Array<Record<string, unknown>>;
    };
    const serialized = JSON.stringify(cardJson);
    expect(serialized).toContain('鸣潮前瞻兑换码');
    expect(serialized).toContain('img_v3_soul_1');
    expect(serialized).toContain('bilibili://opus/998877');
    expect(serialized).toContain('开心蹦跳');

    // Streaming edit patches the interactive card
    await adapter?.editMessage?.(sendRes.messageId, 'oc_group_001', '**鸣潮前瞻兑换码**（流式更新完毕）');
    expect(transport.patchedCards).toHaveLength(1);
    expect(JSON.stringify(transport.patchedCards[0]?.card)).toContain('流式更新完毕');
  });

  it('normalizes inbound text, images, and voice/file attachments with localPath, and enforces Pairing Gate', async () => {
    const runtimeDir = path.join(tempDir, 'runtime');
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir },
          channels: {
            feishu: {
              enabled: true,
              appId: 'cli_test_app',
              appSecret: 'sec_test_secret',
              allowedSenderIds: ['ou_owner_1'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockFeishuTransport();
    transport.resources.set('img_inbound_1', Buffer.from('png-binary-payload'));
    transport.resources.set('file_voice_1', Buffer.from('ogg-voice-payload'));

    const received: InboundChannelMessage[] = [];
    host.ctx.on('kimino/inbound-message', (msg) => {
      received.push(msg);
    });

    await host.registerPlugin(FeishuChannelPlugin, { transport });

    // 1. Unauthorized stranger gets a pairing challenge and is blocked from inbound bus
    await transport.simulateInbound({
      sender: { sender_id: { open_id: 'ou_stranger_404' } },
      message: {
        message_id: 'om_in_stranger',
        chat_id: 'oc_dm_stranger',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '帮我发邮件' }),
      },
    });
    expect(received).toHaveLength(0);
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.content).toContain('kimino approve feishu');

    // 2. Allowed owner sends text + image + voice
    await transport.simulateInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_in_1',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        create_time: '1765274400000',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 帮我整理今天的日程' }),
        mentions: [{ key: '@_user_1', name: 'Kimino' }],
      },
    });

    await transport.simulateInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_in_2',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_inbound_1' }),
      },
    });

    await transport.simulateInbound({
      sender: { sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_in_3',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'file_voice_1' }),
      },
    });

    expect(received).toHaveLength(3);
    expect(received[0]?.text).toBe('帮我整理今天的日程');
    expect(received[0]?.isDirect).toBe(true);

    const imgAttachment = received[1]?.attachments?.[0];
    expect(imgAttachment?.type).toBe('image');
    expect(imgAttachment?.localPath).toBeTruthy();
    expect(fs.existsSync(imgAttachment!.localPath!)).toBe(true);

    const voiceAttachment = received[2]?.attachments?.[0];
    expect(voiceAttachment?.type).toBe('audio');
    expect(voiceAttachment?.localPath).toBeTruthy();
    expect(fs.readFileSync(voiceAttachment!.localPath!, 'utf8')).toBe('ogg-voice-payload');
  });

  it('resolves ApprovalService via interactive card button callback and patches card to "✅ 已处理"', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir: path.join(tempDir, 'runtime') },
          channels: {
            feishu: {
              enabled: true,
              appId: 'cli_test_app',
              appSecret: 'sec_test_secret',
              allowedSenderIds: ['ou_owner_1'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockFeishuTransport();
    await host.registerPlugin(FeishuChannelPlugin, { transport });

    const ticket = host.approval.createTicket({
      actionType: 'mail_send',
      summary: '发送回复邮件至 boss@example.com',
      payload: { draftId: 'draft_007' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner_1',
    });

    const sent = await host.channels.send({
      channel: 'feishu',
      chatId: 'oc_dm_owner',
      text: 'Kimino 已拟好邮件草稿，请确认是否发送：',
      approvalPrompt: {
        ticketToken: ticket.token,
        actionType: ticket.actionType,
        title: '外发邮件审批',
        summary: ticket.summary,
        options: ticket.options,
        expiresAt: ticket.expiresAt,
      },
    });

    const sentCard = JSON.parse(transport.sentMessages[0]!.content) as {
      elements: Array<{ tag: string; actions?: Array<{ value?: Record<string, unknown> }> }>;
    };
    const actionElem = sentCard.elements.find((e) => e.tag === 'action');
    const approveButtonValue = actionElem?.actions?.[0]?.value;
    expect(approveButtonValue).toMatchObject({
      ticketToken: ticket.token,
      optionKey: 'approve',
    });

    const callbackResponse = await transport.simulateCardAction({
      operator: { open_id: 'ou_owner_1' },
      context: {
        open_message_id: sent.messageId,
        open_chat_id: 'oc_dm_owner',
      },
      action: {
        tag: 'button',
        value: approveButtonValue,
      },
    });

    expect(callbackResponse?.toast?.content).toContain('✅ 已处理');
    expect(host.approval.getTicket(ticket.token)?.status).toBe('approved');

    // Verify in-place card patch removed action buttons and displays "✅ 已处理"
    expect(transport.patchedCards).toHaveLength(1);
    expect(transport.patchedCards[0]?.messageId).toBe(sent.messageId);
    const patchedStr = JSON.stringify(transport.patchedCards[0]?.card);
    expect(patchedStr).toContain('✅ 已处理');
    expect(patchedStr).not.toContain('"tag":"action"');

    // Physical consumption now succeeds once
    const consumed = host.approval.consumeApprovedTicket<{ draftId: string }>(
      ticket.token,
      'mail_send',
    );
    expect(consumed.payload.draftId).toBe('draft_007');
  });

  it('blocks unauthorized card button clicks in passthrough pairing mode even for unbound group tickets', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir: path.join(tempDir, 'runtime') },
          channels: {
            feishu: {
              enabled: true,
              appId: 'cli_test_app',
              appSecret: 'sec_test_secret',
              allowedSenderIds: ['ou_owner_1'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const transport = new MockFeishuTransport();
    await host.registerPlugin(FeishuChannelPlugin, {
      transport,
      pairingMode: 'passthrough',
    });

    const unboundTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: '合入分支 kimino/wrk_group',
      payload: { taskId: 'wrk_group' },
    });

    // Unauthorized stranger clicking the card button in a group chat MUST be rejected
    const strangerRes = await transport.simulateCardAction({
      operator: { open_id: 'ou_stranger_attacker' },
      action: {
        tag: 'button',
        value: {
          ticketToken: unboundTicket.token,
          optionKey: 'merge',
        },
      },
    });

    expect(strangerRes?.toast?.content).toContain('未授权的审批操作');
    expect(host.approval.getTicket(unboundTicket.token)?.status).toBe('pending');
  });

  it('isolates missing credentials and WS connection failures with exponential backoff and zero leaked timers on dispose', async () => {
    const baselineTimers = countActiveTimers();

    // Case 1: Missing credentials -> degraded without crashing host
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            feishu: {
              enabled: true,
              appId: '',
              appSecret: '',
            },
          },
        },
        env: {},
      },
      approvalOptions: { cleanupIntervalMs: 30_000 },
    });
    await host.start();

    const missingHandle = await host.registerPlugin(FeishuChannelPlugin);
    expect(missingHandle).not.toBeNull();
    expect(host.health.getHealth('channel:feishu')?.state).toBe('degraded');
    expect(host.health.getHealth('channel-feishu')?.state).toBe('degraded');
    await missingHandle?.dispose();

    const disabledHandle = await host.registerPlugin(FeishuChannelPlugin, { enabled: false });
    expect(disabledHandle).not.toBeNull();
    expect(host.health.getHealth('channel:feishu')?.state).toBe('stopped');
    expect(host.health.getHealth('channel-feishu')?.state).toBe('stopped');
    await disabledHandle?.dispose();

    // Case 2: Transport fails on connect -> schedules backoff timer -> unloading clears timer cleanly
    const failingTransport = new MockFeishuTransport();
    failingTransport.failNextStarts = 5;

    const handle = await host.registerPlugin(FeishuChannelPlugin, {
      enabled: true,
      appId: 'cli_1',
      appSecret: 'sec_1',
      transport: failingTransport,
      backoffOptions: { baseDelayMs: 10_000, maxDelayMs: 60_000 },
    });
    expect(handle).not.toBeNull();

    const healthRecord = host.health.getHealth('channel:feishu');
    expect(healthRecord?.state).toBe('degraded');
    expect(healthRecord?.backoffMs).toBe(10_000);

    // Active timers currently include host ApprovalService sweeper (+1) and Feishu reconnect backoff (+1)
    const timersDuringBackoff = countActiveTimers();
    expect(timersDuringBackoff).toBeGreaterThanOrEqual(baselineTimers + 2);

    await handle?.dispose();
    expect(failingTransport.stoppedCount).toBe(1);
    expect(host.channels.getAdapter('feishu')).toBeUndefined();
    expect(countActiveTimers()).toBe(timersDuringBackoff - 1);

    await host.stop();
    host = null;
    expect(countActiveTimers()).toBe(baselineTimers);
  });
});
