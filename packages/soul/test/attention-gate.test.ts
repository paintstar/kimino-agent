import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  type ChannelAdapter,
  type OutboundChannelMessage,
  type ProactiveNotificationCandidate,
} from '@kimino/core';
import { SoulPlugin } from '../src/index.js';

describe('AttentionGateService (cross-midnight quiet hours, P0 penetration, unanswered backoff, DigestQueue)', () => {
  let tempDir: string;
  let host: KiminoHost;
  let sentMessages: OutboundChannelMessage[];

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-attn-test-'));
    const vaultDir = path.join(tempDir, 'vault');
    const runtimeDir = path.join(tempDir, 'runtime');
    sentMessages = [];

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        env: {},
        configObject: {
          timezone: 'Asia/Shanghai',
          paths: {
            vaultDir,
            runtimeDir,
            dbPath: path.join(runtimeDir, 'kimino.db'),
            statePath: path.join(runtimeDir, 'state.json'),
          },
          attention: {
            defaultChattiness: 2,
            // Cross-midnight quiet window: 23:00 ~ 08:30 local Asia/Shanghai
            quietHours: {
              enabled: true,
              start: '23:00',
              end: '08:30',
            },
            maxUnansweredCasualCount: 2,
            fallbackChannels: ['feishu', 'weixin-official'],
          },
          channels: {
            feishu: {
              enabled: true,
              allowedSenderIds: ['ou_owner_feishu'],
            },
            telegram: {
              enabled: true,
              allowedSenderIds: ['tg_owner_1'],
            },
          },
        },
      },
    });
    await host.start();

    const makeAdapter = (channelId: 'feishu' | 'telegram'): ChannelAdapter => ({
      channelId,
      capabilities: {
        richApprovalCards: true,
        inlineButtons: true,
        streamingEdits: true,
        stickers: true,
        voiceInput: true,
        fileAttachments: true,
      },
      async sendMessage(msg) {
        sentMessages.push(msg);
        return {
          messageId: `out_${sentMessages.length}`,
          channel: channelId,
          deliveredAt: new Date().toISOString(),
        };
      },
    });

    host.channels.registerAdapter(makeAdapter('feishu'));
    host.channels.registerAdapter(makeAdapter('telegram'));
  });

  afterEach(async () => {
    await host.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('evaluates cross-midnight quiet hours (23:00 ~ 08:30 Asia/Shanghai) and also 00:30 ~ 08:30 accurately', async () => {
    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      proactive: { enableSchedules: false },
    });
    const attention = host.ctx.get(KIMINO_SERVICES.ATTENTION)!;

    // 2026-12-09T14:59:00Z == 22:59 Asia/Shanghai -> active
    expect(attention.isQuietHours(new Date('2026-12-09T14:59:00.000Z'))).toBe(false);
    // 2026-12-09T15:15:00Z == 23:15 Asia/Shanghai -> quiet (before midnight)
    expect(attention.isQuietHours(new Date('2026-12-09T15:15:00.000Z'))).toBe(true);
    // 2026-12-09T18:00:00Z == 02:00+1 Asia/Shanghai -> quiet (after midnight)
    expect(attention.isQuietHours(new Date('2026-12-09T18:00:00.000Z'))).toBe(true);
    // 2026-12-10T00:29:00Z == 08:29 Asia/Shanghai -> quiet
    expect(attention.isQuietHours(new Date('2026-12-10T00:29:00.000Z'))).toBe(true);
    // 2026-12-10T00:30:00Z == 08:30 Asia/Shanghai -> active
    expect(attention.isQuietHours(new Date('2026-12-10T00:30:00.000Z'))).toBe(false);
  });

  it('allows only P0 urgent events to penetrate quiet hours while enqueuing non-P0 events into DigestQueue', async () => {
    // Clock fixed at 02:00 Asia/Shanghai (inside quiet hours)
    const quietNow = new Date('2026-12-09T18:00:00.000Z');
    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      now: () => quietNow,
      proactive: { enableSchedules: false },
    });
    const attention = host.ctx.get(KIMINO_SERVICES.ATTENTION)!;

    const p1BillingCandidate: ProactiveNotificationCandidate = {
      id: 'cand_bill_1',
      priority: 'P1',
      category: 'billing',
      title: 'Apple Music 续费提醒',
      body: '3 天后即将自动扣款 11 元',
      createdAt: quietNow.toISOString(),
    };

    const p0CodeCandidate: ProactiveNotificationCandidate = {
      id: 'cand_acg_p0',
      priority: 'P0',
      category: 'acg',
      title: '鸣潮前瞻 300 星声兑换码即将过期！',
      body: '距离兑换截止不足 2 小时：WUWAGIFT2026',
      emotionSticker: 'animated_cheer',
      pixelStateBadge: 'jumping_celebrate',
      deeplinkUrl: 'bilibili://opus/99887766',
      createdAt: quietNow.toISOString(),
    };

    await host.ctx.parallel('kimino/proactive-candidate', p1BillingCandidate);
    expect(sentMessages).toHaveLength(0);
    expect(await attention.peekDigest()).toHaveLength(1);
    expect((await attention.peekDigest())[0]!.id).toBe('cand_bill_1');

    // P0 penetrates quiet hours and delivers OutboundChannelMessage with sticker, pixel badge, and deeplinkUrl
    await host.ctx.parallel('kimino/proactive-candidate', p0CodeCandidate);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      channel: 'feishu',
      emotionSticker: 'animated_cheer',
      pixelStateBadge: 'jumping_celebrate',
      deeplinkUrl: 'bilibili://opus/99887766',
    });
    expect(sentMessages[0]!.text).toContain('WUWAGIFT2026');
  });

  it('enforces consecutive unanswered casual backoff, resets on user interaction, and routes to lastActiveChannel', async () => {
    // Clock fixed at 14:00 Asia/Shanghai (active daytime)
    const activeNow = new Date('2026-12-09T06:00:00.000Z');
    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      now: () => activeNow,
      proactive: { enableSchedules: false },
    });
    const attention = host.ctx.get(KIMINO_SERVICES.ATTENTION)!;

    const makeCasual = (n: number): ProactiveNotificationCandidate => ({
      id: `casual_${n}`,
      priority: 'P2',
      category: 'casual',
      title: '绝区零新角色 PV',
      body: `Kimino 刚刷到第 ${n} 条有趣动态想和你分享～`,
      emotionSticker: 'happy_clap',
      createdAt: activeNow.toISOString(),
    });

    // Casual #1 & #2 deliver normally (maxUnansweredCasualCount = 2)
    await host.ctx.parallel('kimino/proactive-candidate', makeCasual(1));
    await host.ctx.parallel('kimino/proactive-candidate', makeCasual(2));
    expect(sentMessages).toHaveLength(2);

    // Casual #3 is suppressed due to 2 unanswered casual messages
    const thirdDecision = await attention.evaluate(makeCasual(3), activeNow);
    expect(thirdDecision.action).toBe('suppress');
    expect(thirdDecision.reason).toContain('backoff');

    await host.ctx.parallel('kimino/proactive-candidate', makeCasual(3));
    expect(sentMessages).toHaveLength(2);

    // Operational P1 alert STILL delivers even while casual chatter is backed off
    await host.ctx.parallel('kimino/proactive-candidate', {
      id: 'op_todo_1',
      priority: 'P1',
      category: 'todo',
      title: '提交报销单',
      body: '下午五点前截止哦',
      createdAt: activeNow.toISOString(),
    });
    expect(sentMessages).toHaveLength(3);

    // User interacts on Telegram -> resets unansweredCasualCount to 0 and shifts affinity to Telegram!
    await attention.recordUserInteraction('telegram', activeNow);

    const fourthDecision = await attention.evaluate(makeCasual(4), activeNow);
    expect(fourthDecision).toMatchObject({
      action: 'deliver_now',
      targetChannel: 'telegram',
    });

    await host.ctx.parallel('kimino/proactive-candidate', makeCasual(4));
    expect(sentMessages).toHaveLength(4);
    expect(sentMessages[3]!.channel).toBe('telegram');

    // Tier 0 (DND) suppresses everything
    await attention.setChattiness(0);
    expect(attention.getChattiness()).toBe(0);
    const dndDecision = await attention.evaluate(
      {
        id: 'dnd_test',
        priority: 'P0',
        category: 'calendar',
        title: '会议开始',
        body: '立刻开会',
        createdAt: activeNow.toISOString(),
      },
      activeNow,
    );
    expect(dndDecision.action).toBe('suppress');
  });
});
