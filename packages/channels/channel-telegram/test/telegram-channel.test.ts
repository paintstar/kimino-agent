import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Transformer } from 'grammy';
import type { BotFullInfo, Update } from 'grammy/types';
import {
  KiminoHost,
  type InboundChannelMessage,
} from '@kimino/core';
import {
  GrammyTelegramTransport,
  TELEGRAM_MAX_CALLBACK_DATA_BYTES,
  TelegramCallbackCodec,
  TelegramChannelPlugin,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

const TEST_BOT_INFO: BotFullInfo = {
  id: 9001,
  is_bot: true,
  first_name: 'KiminoBot',
  username: 'kimino_butler_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
};

interface RecordedApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function createOfflineGrammyTransformer(calls: RecordedApiCall[]): Transformer {
  let msgSeq = 100;
  return async (_prev, method, payload, signal) => {
    const body = (payload ?? {}) as Record<string, unknown>;
    calls.push({ method, payload: body });

    if (method === 'getMe') {
      return { ok: true, result: TEST_BOT_INFO } as never;
    }

    if (method === 'getUpdates') {
      if (signal && !signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return { ok: true, result: [] } as never;
    }

    if (method === 'sendMessage' || method === 'sendPhoto') {
      const id = ++msgSeq;
      return {
        ok: true,
        result: {
          message_id: id,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(body.chat_id ?? 1), type: 'private' },
          text: typeof body.text === 'string' ? body.text : '',
        },
      } as never;
    }

    if (method === 'editMessageText') {
      return {
        ok: true,
        result: {
          message_id: Number(body.message_id ?? 1),
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(body.chat_id ?? 1), type: 'private' },
          text: typeof body.text === 'string' ? body.text : '',
        },
      } as never;
    }

    if (method === 'answerCallbackQuery') {
      return { ok: true, result: true } as never;
    }

    return { ok: true, result: true } as never;
  };
}

describe('@kimino/channel-telegram (TelegramChannelPlugin)', () => {
  let tempDir: string;
  let host: KiminoHost | null = null;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-tg-test-'));
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('encodes callback_data strictly within 64 bytes for standard and oversized option keys', () => {
    const codec = new TelegramCallbackCodec();

    const standardToken = 'apr_abcdefghijklmnopqrstuvwxyz012345';
    const encoded = codec.encode(standardToken, 'keep_branch');
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(
      TELEGRAM_MAX_CALLBACK_DATA_BYTES,
    );
    expect(codec.decode(encoded)).toEqual({
      ticketToken: standardToken,
      optionKey: 'keep_branch',
    });

    const longOption = 'approve_and_run_full_verification_pipeline_now';
    const overflowEncoded = codec.encode(standardToken, longOption);
    expect(Buffer.byteLength(overflowEncoded, 'utf8')).toBeLessThanOrEqual(
      TELEGRAM_MAX_CALLBACK_DATA_BYTES,
    );
    expect(codec.decode(overflowEncoded)).toEqual({
      ticketToken: standardToken,
      optionKey: longOption,
    });
  });

  it('registers grammY long-polling bot, sends Markdown/InputFile sticker/deeplinks, edits messages, and calls bot.stop() cleanly', async () => {
    const portraitDir = path.join(tempDir, 'portraits');
    await fs.promises.mkdir(portraitDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(portraitDir, 'happy_clap.webp'),
      Buffer.from('fake-soul-sticker'),
    );

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir: path.join(tempDir, 'runtime') },
          soul: { assets: { portraitDir } },
          channels: {
            telegram: {
              enabled: true,
              botToken: '123456:ABC-DEF-TEST',
              allowedSenderIds: ['778899'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const apiCalls: RecordedApiCall[] = [];
    const transport = new GrammyTelegramTransport({
      botToken: '123456:ABC-DEF-TEST',
      botInfo: TEST_BOT_INFO,
      apiTransformers: [createOfflineGrammyTransformer(apiCalls)],
    });

    const handle = await host.registerPlugin(TelegramChannelPlugin, { transport });
    expect(handle).not.toBeNull();
    expect(transport.bot.isRunning()).toBe(true);

    const adapter = host.channels.getAdapter('telegram');
    expect(adapter).toBeDefined();

    const sent = await host.channels.send({
      channel: 'telegram',
      chatId: '778899',
      text: '*绝区零* 新角色 PV 已发布！',
      markdown: true,
      emotionSticker: 'happy_clap',
      pixelStateBadge: 'singing_sunglasses',
      deeplinkUrl: 'https://www.bilibili.com/video/BV1test',
      deeplinkLabel: '观看 PV',
    });

    const photoCall = apiCalls.find((c) => c.method === 'sendPhoto');
    expect(photoCall).toBeDefined();

    const msgCall = apiCalls.find((c) => c.method === 'sendMessage');
    expect(msgCall).toBeDefined();
    expect(String(msgCall?.payload.text)).toContain('墨镜哼歌巡航');
    expect(msgCall?.payload.parse_mode).toBe('Markdown');
    expect(JSON.stringify(msgCall?.payload.reply_markup)).toContain(
      'https://www.bilibili.com/video/BV1test',
    );

    await adapter?.editMessage?.(sent.messageId, '778899', '流式更新后的 PV 摘要');
    const editCall = apiCalls.find((c) => c.method === 'editMessageText');
    expect(editCall?.payload.text).toBe('流式更新后的 PV 摘要');

    await handle?.dispose();
    expect(transport.bot.isRunning()).toBe(false);
    expect(host.channels.getAdapter('telegram')).toBeUndefined();
  });

  it('normalizes inbound text, voice, photo, and document updates via grammY and enforces Pairing Gate', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          paths: { runtimeDir: path.join(tempDir, 'runtime') },
          channels: {
            telegram: {
              enabled: true,
              botToken: '123456:ABC-DEF-TEST',
              allowedSenderIds: ['778899'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const apiCalls: RecordedApiCall[] = [];
    const transport = new GrammyTelegramTransport({
      botToken: '123456:ABC-DEF-TEST',
      botInfo: TEST_BOT_INFO,
      enablePolling: false,
      apiTransformers: [createOfflineGrammyTransformer(apiCalls)],
    });

    const inboundMessages: InboundChannelMessage[] = [];
    host.ctx.on('kimino/inbound-message', (m) => inboundMessages.push(m));

    await host.registerPlugin(TelegramChannelPlugin, { transport });

    // Stranger blocked by Pairing Gate
    const strangerUpdate: Update = {
      update_id: 1,
      message: {
        message_id: 10,
        date: 1_765_274_400,
        chat: { id: 404, type: 'private', first_name: 'Stranger' },
        from: { id: 404, is_bot: false, first_name: 'Stranger' },
        text: 'open vault',
      },
    };
    await transport.handleUpdate(strangerUpdate);
    expect(inboundMessages).toHaveLength(0);
    expect(
      apiCalls.some(
        (c) =>
          c.method === 'sendMessage' &&
          String(c.payload.text).includes('kimino approve telegram'),
      ),
    ).toBe(true);

    // Allowed owner sends text, voice, photo, and document
    await transport.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: 1_765_274_401,
        chat: { id: 778899, type: 'private', first_name: 'Owner' },
        from: { id: 778899, is_bot: false, first_name: 'Owner' },
        text: '今晚提醒我打深渊',
      },
    });

    await transport.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        date: 1_765_274_402,
        chat: { id: 778899, type: 'private', first_name: 'Owner' },
        from: { id: 778899, is_bot: false, first_name: 'Owner' },
        voice: {
          file_id: 'voice_fid_1',
          file_unique_id: 'v_u_1',
          duration: 4,
          mime_type: 'audio/ogg',
          file_size: 2048,
        },
      },
    });

    await transport.handleUpdate({
      update_id: 4,
      message: {
        message_id: 13,
        date: 1_765_274_403,
        chat: { id: 778899, type: 'private', first_name: 'Owner' },
        from: { id: 778899, is_bot: false, first_name: 'Owner' },
        caption: '看看这张截图',
        photo: [
          { file_id: 'p_small', file_unique_id: 'ps', width: 90, height: 90 },
          {
            file_id: 'p_large',
            file_unique_id: 'pl',
            width: 1280,
            height: 720,
            file_size: 81920,
          },
        ],
      },
    });

    await transport.handleUpdate({
      update_id: 5,
      message: {
        message_id: 14,
        date: 1_765_274_404,
        chat: { id: 778899, type: 'private', first_name: 'Owner' },
        from: { id: 778899, is_bot: false, first_name: 'Owner' },
        document: {
          file_id: 'doc_fid_1',
          file_unique_id: 'du1',
          file_name: 'notes.pdf',
          mime_type: 'application/pdf',
          file_size: 4096,
        },
      },
    });

    expect(inboundMessages).toHaveLength(4);
    expect(inboundMessages[0]?.text).toBe('今晚提醒我打深渊');
    expect(inboundMessages[1]?.attachments?.[0]).toMatchObject({
      type: 'audio',
      mimeType: 'audio/ogg',
      sizeBytes: 2048,
    });
    expect(inboundMessages[2]?.text).toBe('看看这张截图');
    expect(inboundMessages[2]?.attachments?.[0]).toMatchObject({
      type: 'image',
      sizeBytes: 81920,
    });
    expect(inboundMessages[3]?.attachments?.[0]).toMatchObject({
      type: 'file',
      name: 'notes.pdf',
      mimeType: 'application/pdf',
    });
  });

  it('resolves ApprovalService via InlineKeyboard callback_query and edits message in-place removing buttons', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            telegram: {
              enabled: true,
              botToken: '123456:ABC-DEF-TEST',
              allowedSenderIds: ['778899'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const apiCalls: RecordedApiCall[] = [];
    const transport = new GrammyTelegramTransport({
      botToken: '123456:ABC-DEF-TEST',
      botInfo: TEST_BOT_INFO,
      enablePolling: false,
      apiTransformers: [createOfflineGrammyTransformer(apiCalls)],
    });

    await host.registerPlugin(TelegramChannelPlugin, { transport });

    const ticket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: '合入 codex 分支 fix/caldav-tz',
      payload: { taskId: 'wk_12' },
      boundChannel: 'telegram',
      boundSenderId: '778899',
    });

    const sent = await host.channels.send({
      channel: 'telegram',
      chatId: '778899',
      text: 'Codex 已完成修复并通过全部单测：',
      approvalPrompt: {
        ticketToken: ticket.token,
        actionType: ticket.actionType,
        title: '代码分支合入确认',
        summary: ticket.summary,
        options: ticket.options,
        expiresAt: ticket.expiresAt,
      },
    });

    const sendCall = apiCalls.find((c) => c.method === 'sendMessage');
    const inlineKeyboard = (
      sendCall?.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;

    const keepBranchBtn = inlineKeyboard[0]?.find((b) => b.text.includes('保留分支自查'));
    expect(keepBranchBtn).toBeDefined();
    expect(Buffer.byteLength(keepBranchBtn!.callback_data, 'utf8')).toBeLessThanOrEqual(64);

    // Simulate Telegram user tapping [保留分支自查]
    await transport.handleUpdate({
      update_id: 20,
      callback_query: {
        id: 'cbq_1',
        from: { id: 778899, is_bot: false, first_name: 'Owner' },
        chat_instance: 'ci_1',
        data: keepBranchBtn!.callback_data,
        message: {
          message_id: Number(sent.messageId),
          date: 1_765_274_500,
          chat: { id: 778899, type: 'private', first_name: 'Owner' },
          text: 'pending',
        },
      },
    });

    const updatedTicket = host.approval.getTicket(ticket.token);
    expect(updatedTicket?.status).toBe('approved');
    expect(updatedTicket?.selectedOptionKey).toBe('keep_branch');

    const answerCall = apiCalls.find((c) => c.method === 'answerCallbackQuery');
    expect(answerCall).toBeDefined();

    const editCall = apiCalls.find((c) => c.method === 'editMessageText');
    expect(editCall).toBeDefined();
    expect(String(editCall?.payload.text)).toContain('已处理：保留分支自查');
    expect(editCall?.payload.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('blocks unauthorized inline button callback_query in passthrough pairing mode even for unbound tickets', async () => {
    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            telegram: {
              enabled: true,
              botToken: '123456:ABC-DEF-TEST',
              allowedSenderIds: ['778899'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    const apiCalls: RecordedApiCall[] = [];
    const transport = new GrammyTelegramTransport({
      botToken: '123456:ABC-DEF-TEST',
      botInfo: TEST_BOT_INFO,
      enablePolling: false,
      apiTransformers: [createOfflineGrammyTransformer(apiCalls)],
    });

    await host.registerPlugin(TelegramChannelPlugin, {
      transport,
      pairingMode: 'passthrough',
    });

    const unboundTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: '合入分支 kimino/wrk_tg_group',
      payload: { taskId: 'wrk_tg_group' },
    });

    const sent = await host.channels.send({
      channel: 'telegram',
      chatId: '-100998877',
      text: '请确认是否合入分支：',
      approvalPrompt: {
        ticketToken: unboundTicket.token,
        actionType: unboundTicket.actionType,
        title: '代码分支合入确认',
        summary: unboundTicket.summary,
        options: unboundTicket.options,
        expiresAt: unboundTicket.expiresAt,
      },
    });

    const sendCall = apiCalls.find((c) => c.method === 'sendMessage');
    const inlineKeyboard = (
      sendCall?.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    const mergeBtn = inlineKeyboard[0]?.[0];
    expect(mergeBtn).toBeDefined();

    // Unallowlisted stranger (id: 666666) clicks the inline button -> blocked!
    await transport.handleUpdate({
      update_id: 99,
      callback_query: {
        id: 'cbq_stranger',
        from: { id: 666666, is_bot: false, first_name: 'Attacker' },
        chat_instance: 'ci_grp',
        data: mergeBtn!.callback_data,
        message: {
          message_id: Number(sent.messageId),
          date: 1_765_274_600,
          chat: { id: -100998877, type: 'supergroup', title: 'Test Group' },
          text: 'pending',
        },
      },
    });

    expect(host.approval.getTicket(unboundTicket.token)?.status).toBe('pending');
    const alertAnswer = apiCalls.find((c) => c.method === 'answerCallbackQuery');
    expect(alertAnswer?.payload.text).toBe('未授权的审批操作');
    expect(alertAnswer?.payload.show_alert).toBe(true);
  });

  it('isolates missing botToken and network init failures without crashing host or leaking timers', async () => {
    const baselineTimers = countActiveTimers();

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        configObject: {
          channels: {
            telegram: {
              enabled: true,
              botToken: '',
            },
          },
        },
        env: {},
      },
      approvalOptions: { cleanupIntervalMs: 30_000 },
    });
    await host.start();

    const missingHandle = await host.registerPlugin(TelegramChannelPlugin);
    expect(missingHandle).not.toBeNull();
    expect(host.health.getHealth('channel:telegram')?.state).toBe('degraded');
    await missingHandle?.dispose();

    // Failing getMe network error triggers degraded state + backoff timer, cleaned on dispose
    const failingTransport = new GrammyTelegramTransport({
      botToken: '123456:FAILING_TOKEN',
      apiTransformers: [
        async () => {
          throw new Error('Telegram API ETIMEDOUT');
        },
      ],
    });

    const handle = await host.registerPlugin(TelegramChannelPlugin, {
      enabled: true,
      botToken: '123456:FAILING_TOKEN',
      transport: failingTransport,
      backoffOptions: { baseDelayMs: 15_000, maxDelayMs: 60_000 },
    });
    expect(handle).not.toBeNull();
    expect(host.health.getHealth('channel:telegram')?.state).toBe('degraded');
    expect(host.health.getHealth('channel:telegram')?.backoffMs).toBe(15_000);

    await handle?.dispose();
    await host.stop();
    host = null;
    expect(countActiveTimers()).toBe(baselineTimers);
  });
});
