import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  type ChannelAdapter,
  type LLMRouterService,
  type LLMStreamChunk,
  type OutboundChannelMessage,
  type TodoService,
  type TodoTask,
} from '@kimino/core';
import { KIMINO_PROACTIVE_SERVICE, ProactiveEngine, SoulPlugin } from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

describe('ProactiveEngine & Cordis Plugin Lifecycle (zero leaked croner / timer handles)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweeps due Todo reminders with deduplication, flushes Morning/Evening DigestQueue briefings, and triggers Nightly Dream', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-proactive-test-'));
    tempDirs.push(tempDir);
    const vaultDir = path.join(tempDir, 'vault');
    const runtimeDir = path.join(tempDir, 'runtime');
    const sentMessages: OutboundChannelMessage[] = [];

    const activeDaytime = new Date('2026-12-09T01:00:00.000Z'); // 09:00 Asia/Shanghai

    const host = new KiminoHost({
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
          channels: {
            feishu: {
              enabled: true,
              allowedSenderIds: ['ou_owner'],
            },
          },
        },
      },
    });
    await host.start();

    const adapter: ChannelAdapter = {
      channelId: 'feishu',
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
          messageId: `msg_${sentMessages.length}`,
          channel: 'feishu',
          deliveredAt: activeDaytime.toISOString(),
        };
      },
    };
    host.channels.registerAdapter(adapter);

    const dueTask: TodoTask = {
      id: 'due_todo_1',
      title: '绝区零版本前瞻菲林兑换',
      notes: '记得在今晚 23:59 前进游戏邮箱领取',
      status: 'todo',
      priority: 'P1',
      dueAt: '2026-12-09T15:59:00.000Z',
      remindAt: '2026-12-09T00:55:00.000Z',
      sourceType: 'acg',
      createdAt: '2026-12-08T12:00:00.000Z',
      updatedAt: '2026-12-08T12:00:00.000Z',
    };

    const mockTodo: TodoService = {
      async create() {
        throw new Error('unused');
      },
      async getById() {
        return dueTask;
      },
      async list() {
        return [dueTask];
      },
      async update() {
        throw new Error('unused');
      },
      async complete() {
        throw new Error('unused');
      },
      async snooze() {
        throw new Error('unused');
      },
      async cancel() {
        throw new Error('unused');
      },
      async listDueReminders() {
        return [dueTask];
      },
      async exportMarkdownView() {
        return '';
      },
    };

    const mockLlm: LLMRouterService = {
      async generate(req) {
        return {
          slot: req.slot,
          provider: 'mock',
          model: 'mock-dream',
          text: '今天提醒了绝区零前瞻兑换码，早报也准时送达啦～',
          toolCalls: [],
          finishReason: 'stop',
        };
      },
      async *stream(): AsyncIterable<LLMStreamChunk> {},
      getSlotModelInfo(slot) {
        return { provider: 'mock', model: slot };
      },
    };

    host.ctx.provide(KIMINO_SERVICES.TODO, mockTodo);
    host.ctx.provide(KIMINO_SERVICES.LLM, mockLlm);

    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      now: () => activeDaytime,
      proactive: { enableSchedules: false },
    });

    const proactive = host.ctx.get(KIMINO_PROACTIVE_SERVICE)!;
    const attention = host.ctx.get(KIMINO_SERVICES.ATTENTION)!;

    // 1. Due Todo sweep delivers once and deduplicates repeated checks at the same watermark
    const emittedFirst = await proactive.checkDueTodos(activeDaytime);
    expect(emittedFirst).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toContain('绝区零版本前瞻菲林兑换');

    const emittedDuplicate = await proactive.checkDueTodos(activeDaytime);
    expect(emittedDuplicate).toHaveLength(0);
    expect(sentMessages).toHaveLength(1);

    // 2. Morning DigestQueue briefing flush drains queued nocturnal items and delivers consolidated briefing
    await attention.enqueueDigest({
      id: 'digest_rss_1',
      priority: 'P2',
      category: 'feeds',
      title: 'Node.js 24 性能优化博文',
      body: '介绍了 Apple Silicon 下 SQLite 与 V8 的最新改进',
      createdAt: '2026-12-08T19:00:00.000Z',
    });
    await attention.enqueueDigest({
      id: 'digest_acg_2',
      priority: 'P2',
      category: 'acg',
      title: '星铁官方周边抽奖',
      body: '转发抽演唱会纪念礼盒',
      deeplinkUrl: 'bilibili://opus/123456',
      createdAt: '2026-12-08T20:00:00.000Z',
    });

    const briefing = await proactive.flushDigestBriefing('morning', activeDaytime);
    expect(briefing).not.toBeNull();
    expect(await attention.peekDigest()).toHaveLength(0);
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1]!.text).toContain('Kimino 的早间汇总简报');
    expect(sentMessages[1]!.text).toContain('Node.js 24 性能优化博文');
    expect(sentMessages[1]!.text).toContain('bilibili://opus/123456');
    expect(sentMessages[1]!.emotionSticker).toBe('animated_cheer');

    // 3. Nightly Dream trigger updates RELATIONSHIP.md and appends daily dream note
    const dreamRes = await proactive.triggerNightlyDream('2026-12-09');
    expect(dreamRes).not.toBeNull();
    expect(dreamRes?.updatedRelationship).toBe(true);

    const relContent = await host.ctx.get(KIMINO_SERVICES.SOUL)!.readRelationshipMarkdown();
    expect(relContent).toContain('2026-12-09 睡梦记忆');

    const dailyFile = path.join(vaultDir, 'daily', '2026-12-09.md');
    expect(fs.existsSync(dailyFile)).toBe(true);
    expect(fs.readFileSync(dailyFile, 'utf8')).toContain('Kimino 的睡前梦境小结');

    await host.stop();
  });

  it('registers active croner jobs and leaves ZERO leaked Timeout handles upon SoulPlugin unload and KiminoHost stop', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-lifecycle-test-'));
    tempDirs.push(tempDir);
    const vaultDir = path.join(tempDir, 'vault');
    const runtimeDir = path.join(tempDir, 'runtime');

    const baselineBeforeHost = countActiveTimers();

    const host = new KiminoHost({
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
          soul: {
            nightlyDreamCron: '0 3 * * *',
          },
        },
      },
      approvalOptions: { cleanupIntervalMs: 30_000 },
    });

    await host.start();
    const timersAfterHostStart = countActiveTimers();

    const handle = await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      proactive: {
        enableSchedules: true,
        nightlyDreamCron: '0 3 * * *',
      },
    });
    expect(handle).not.toBeNull();

    const proactive = host.ctx.get(KIMINO_PROACTIVE_SERVICE)!;
    expect(proactive.getActiveJobCount()).toBe(4);
    expect(countActiveTimers()).toBeGreaterThanOrEqual(timersAfterHostStart + 4);

    // Unload SoulPlugin alone -> all 4 croner timers MUST be stopped & released immediately
    await handle!.dispose();
    expect(proactive.getActiveJobCount()).toBe(0);
    expect(host.ctx.get(KIMINO_SERVICES.SOUL)).toBeUndefined();
    expect(host.ctx.get(KIMINO_SERVICES.ATTENTION)).toBeUndefined();
    expect(countActiveTimers()).toBe(timersAfterHostStart);

    // Stop host -> 100% of timers return to exact baseline
    await host.stop();
    expect(countActiveTimers()).toBe(baselineBeforeHost);
  });

  it('rolls back Nightly Dream target date to the previous calendar day when triggered post-midnight (e.g. 03:30 local time) and declares explicit Cordis inject (P1-5, P2-6)', async () => {
    expect(ProactiveEngine.inject).toContain(KIMINO_SERVICES.CONFIG);
    expect(ProactiveEngine.inject).toContain(KIMINO_SERVICES.HEALTH);
    expect(ProactiveEngine.inject).toContain(KIMINO_SERVICES.SOUL);
    expect(ProactiveEngine.inject).toContain(KIMINO_SERVICES.ATTENTION);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-dream-rollback-test-'));
    tempDirs.push(tempDir);
    const vaultDir = path.join(tempDir, 'vault');
    const runtimeDir = path.join(tempDir, 'runtime');

    // 2026-12-09T19:30:00.000Z == 2026-12-10 03:30:00 in Asia/Shanghai (post-midnight early morning!)
    const postMidnight0330 = new Date('2026-12-09T19:30:00.000Z');

    // Pre-seed yesterday's daily log (2026-12-09.md) that must be consolidated at 03:30 on 2026-12-10
    const dailyDir = path.join(vaultDir, 'daily');
    fs.mkdirSync(dailyDir, { recursive: true });
    const yesterdayLogPath = path.join(dailyDir, '2026-12-09.md');
    fs.writeFileSync(
      yesterdayLogPath,
      '# 2026-12-09 日常情景记录\n\n- [22:15] 晚上一起校对了 Stage 2B 的缓存前缀与存储锁方案。\n',
      'utf8',
    );

    const capturedPrompts: string[] = [];
    const mockLlm: LLMRouterService = {
      async generate(req) {
        const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
        capturedPrompts.push(userMsg);
        return {
          slot: req.slot,
          provider: 'mock',
          model: 'mock-dream',
          text: JSON.stringify({
            summary: '凌晨三点半替你把昨天（12-09）的夜晚记忆妥善收好啦，晚安好梦～',
          }),
          toolCalls: [],
          finishReason: 'stop',
        };
      },
      async *stream(): AsyncIterable<LLMStreamChunk> {},
      getSlotModelInfo(slot) {
        return { provider: 'mock', model: slot };
      },
    };

    const host = new KiminoHost({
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
        },
      },
    });
    await host.start();
    host.ctx.provide(KIMINO_SERVICES.LLM, mockLlm);

    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      now: () => postMidnight0330,
      proactive: { enableSchedules: false },
    });

    const proactive = host.ctx.get(KIMINO_PROACTIVE_SERVICE)!;

    // Invoke without targetDate (exact code path of the 03:00 / 03:30 Cron job)
    const dreamResult = await proactive.triggerNightlyDream();
    expect(dreamResult).not.toBeNull();
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain('目标日期：2026-12-09');
    expect(capturedPrompts[0]).toContain('晚上一起校对了 Stage 2B 的缓存前缀与存储锁方案');

    // Dream reflection appended to 2026-12-09.md, NOT creating a premature 2026-12-10.md dream file
    expect(fs.readFileSync(yesterdayLogPath, 'utf8')).toContain('12-09');
    expect(fs.existsSync(path.join(dailyDir, '2026-12-10.md'))).toBe(false);

    await host.stop();
  });
});
