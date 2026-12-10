import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequiredError,
  KIMINO_SERVICES,
  KiminoHost,
  type LLMGenerateRequest,
  type LLMGenerateResponse,
  type LLMRouterService,
  type LLMStreamChunk,
  type MemoryService,
  type TodoService,
  type TodoTask,
} from '@kimino/core';
import { KIMINO_BUTLER_SERVICE, SoulPlugin, type SoulServiceImpl } from '../src/index.js';

function createTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-soul-test-'));
}

describe('SoulService (SOUL.md write lock, dual-form visuals, state.json, Nightly Dream)', () => {
  let tempDir: string;
  let vaultDir: string;
  let runtimeDir: string;
  let portraitDir: string;
  let host: KiminoHost;

  beforeEach(async () => {
    tempDir = createTempWorkspace();
    vaultDir = path.join(tempDir, 'vault');
    runtimeDir = path.join(tempDir, 'runtime');
    portraitDir = path.join(tempDir, 'portraits');
    fs.mkdirSync(portraitDir, { recursive: true });

    host = new KiminoHost({
      configOptions: {
        homeDir: tempDir,
        env: {},
        configObject: {
          paths: {
            vaultDir,
            runtimeDir,
            dbPath: path.join(runtimeDir, 'kimino.db'),
            statePath: path.join(runtimeDir, 'state.json'),
            sessionsDir: path.join(runtimeDir, 'sessions'),
            modelsDir: path.join(runtimeDir, 'models'),
            scratchDir: path.join(runtimeDir, 'scratch'),
            worktreesDir: path.join(runtimeDir, 'worktrees'),
          },
          soul: {
            assets: {
              portraitDir,
              pixelAvatarDir: path.join(tempDir, 'pixel-avatar'),
            },
          },
        },
      },
    });
    await host.start();
  });

  afterEach(async () => {
    await host.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('seeds customizable default soul files, enforces physical SOUL.md write lock, and consumes one-time soul_edit ticket', async () => {
    await host.registerPlugin(SoulPlugin, { homeDir: tempDir });
    const soul = host.ctx.get(KIMINO_SERVICES.SOUL)!;
    expect(soul).toBeDefined();

    const originalSoul = await soul.readSoulMarkdown();
    expect(originalSoul).toContain('Kimino');
    expect(originalSoul).toContain('Dual-Form Avatar Expressions');

    const proposedSoul = `${originalSoul.trimEnd()}\n\n- 新增周末日常约定：周末下午一起听《纸飞机》喝热可可。\n`;
    const proposal = await soul.proposeSoulPatch({
      rationale: '补充周末下午茶音乐约定',
      proposedContent: proposedSoul,
    });

    expect(proposal.id).toMatch(/^soul_prop_/);
    expect(proposal.unifiedDiff).toContain('--- a/soul/SOUL.md');
    expect(proposal.unifiedDiff).toContain('+++ b/soul/SOUL.md');
    expect(proposal.unifiedDiff).toContain('+');
    expect(proposal.unifiedDiff).toContain('纸飞机');

    // Disk SOUL.md MUST NOT have changed before approval
    expect(await soul.readSoulMarkdown()).toBe(originalSoul);

    // 1. Forged approval token -> hard block
    await expect(soul.applySoulPatch(proposal.id, 'apr_forged_token_999')).rejects.toThrowError(
      ApprovalRequiredError,
    );
    expect(await soul.readSoulMarkdown()).toBe(originalSoul);

    // 2. Unapproved (still pending) ticket -> hard block
    await expect(soul.applySoulPatch(proposal.id, proposal.approvalToken)).rejects.toMatchObject({
      name: 'ApprovalRequiredError',
      code: 'TICKET_NOT_APPROVED',
    });
    expect(await soul.readSoulMarkdown()).toBe(originalSoul);

    // 3. Approved ticket for a DIFFERENT actionType ('mail_send') -> hard block
    const mailTicket = host.approval.createTicket({
      actionType: 'mail_send',
      summary: 'Send external email',
      payload: { to: 'someone@example.com' },
    });
    host.approval.resolveByCallback({
      token: mailTicket.token,
      decision: 'approve',
      channel: 'feishu',
      senderId: 'owner_1',
    });
    await expect(soul.applySoulPatch(proposal.id, mailTicket.token)).rejects.toMatchObject({
      name: 'ApprovalRequiredError',
      code: 'ACTION_MISMATCH',
    });
    expect(await soul.readSoulMarkdown()).toBe(originalSoul);

    // 4. Cross-proposal token replay -> hard block
    const otherProposal = await soul.proposeSoulPatch({
      rationale: '另一个无关修改',
      proposedContent: `${originalSoul}\n- 其他修改\n`,
    });
    host.approval.resolveByCallback({
      token: otherProposal.approvalToken,
      decision: 'approve',
      channel: 'feishu',
      senderId: 'owner_1',
    });
    await expect(
      soul.applySoulPatch(proposal.id, otherProposal.approvalToken),
    ).rejects.toMatchObject({
      name: 'ApprovalRequiredError',
      code: 'ACTION_MISMATCH',
    });
    expect(await soul.readSoulMarkdown()).toBe(originalSoul);

    // 5. Explicitly approve the genuine ticket -> applySoulPatch succeeds and atomically writes SOUL.md
    host.approval.resolveByCallback({
      token: proposal.approvalToken,
      decision: 'approve',
      channel: 'feishu',
      senderId: 'owner_1',
    });
    await soul.applySoulPatch(proposal.id, proposal.approvalToken);
    expect(await soul.readSoulMarkdown()).toBe(proposedSoul);

    // 6. Replaying the consumed ticket a second time -> hard block
    await expect(soul.applySoulPatch(proposal.id, proposal.approvalToken)).rejects.toMatchObject({
      name: 'ApprovalRequiredError',
      code: 'TICKET_ALREADY_CONSUMED',
    });
  });

  it('resolves local Soul sticker paths safely, persists pixel states atomically, and recovers from corrupted state.json', async () => {
    // Seed a corrupted state.json prior to plugin startup
    fs.mkdirSync(runtimeDir, { recursive: true });
    const statePath = path.join(runtimeDir, 'state.json');
    fs.writeFileSync(statePath, '{ broken json !!!', 'utf8');

    await host.registerPlugin(SoulPlugin, { homeDir: tempDir });
    const soul = host.ctx.get(KIMINO_SERVICES.SOUL)!;

    const initial = await soul.getRuntimeState();
    expect(initial.pixelState).toBe('idle_gaze');
    expect(initial.chattiness).toBe(2);

    // Missing sticker file gracefully returns undefined
    expect(soul.resolveStickerPath('ack_peace')).toBeUndefined();

    // Create actual sticker file in configured portraitDir
    const stickerFile = path.join(portraitDir, 'ack_peace.webp');
    fs.writeFileSync(stickerFile, 'RIFF-mock-webp', 'utf8');
    expect(soul.resolveStickerPath('ack_peace')).toBe(stickerFile);

    // Transition Soul pixel state and verify atomic disk persistence
    const updated = await soul.setPixelState('singing_sunglasses');
    expect(updated.pixelState).toBe('singing_sunglasses');

    const persistedJson = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      pixelState: string;
    };
    expect(persistedJson.pixelState).toBe('singing_sunglasses');
  });

  it('runs Nightly Dream on the `dream` LLM slot, updates RELATIONSHIP.md, appends daily dream summary, and never mutates SOUL.md', async () => {
    const capturedRequests: LLMGenerateRequest[] = [];
    const mockLlm: LLMRouterService = {
      async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
        capturedRequests.push(req);
        return {
          slot: req.slot,
          provider: 'mock',
          model: 'mock-dream-v1',
          text: JSON.stringify({
            summary:
              '今晚梦到我们一起把 Stage 3A 灵魂引擎搭好啦，看你忙完终于去休息，Kimino 安静替你守夜待命，哼着《小小奇迹》，晚安～',
            updatedRelationshipMarkdown:
              '# RELATIONSHIP.md — 我们的长期默契与共同记忆\n\n## 1. 相处默契备忘\n\n- 2026-12-09 一起推进了 kimino-agent 灵魂引擎，习惯在 23 点前收工互道晚安。\n',
          }),
          toolCalls: [],
          finishReason: 'stop',
        };
      },
      async *stream(): AsyncIterable<LLMStreamChunk> {
        // unused
      },
      getSlotModelInfo(slot) {
        return { provider: 'mock', model: `mock-${slot}` };
      },
    };

    const appendedEpisodes: Array<{ date?: string; category: string; summary: string }> = [];
    const mockMemory: MemoryService = {
      async getCoreSnapshot() {
        return { todayDate: '2026-12-09', activeFocusItems: [] };
      },
      async appendDailyEpisode(entry, date) {
        appendedEpisodes.push({ date, category: entry.category, summary: entry.summary });
      },
      async readDailyLog() {
        return '- [14:20] 讨论了双形态贴纸与五态像素化身设计\n- [21:00] 完成了鸣潮前瞻星声兑换码提醒测试';
      },
      async recallArchival() {
        return [];
      },
    };

    const mockTodo: TodoService = {
      async create() {
        throw new Error('not needed');
      },
      async getById() {
        return null;
      },
      async list(): Promise<TodoTask[]> {
        return [
          {
            id: 'todo_1',
            title: '兑换鸣潮前瞻 300 星声',
            status: 'done',
            priority: 'P0',
            sourceType: 'acg',
            createdAt: '2026-12-09T12:00:00.000Z',
            updatedAt: '2026-12-09T13:00:00.000Z',
          },
        ];
      },
      async update() {
        throw new Error('not needed');
      },
      async complete() {
        throw new Error('not needed');
      },
      async snooze() {
        throw new Error('not needed');
      },
      async cancel() {
        throw new Error('not needed');
      },
      async listDueReminders() {
        return [];
      },
      async exportMarkdownView() {
        return '';
      },
    };

    host.ctx.provide(KIMINO_SERVICES.LLM, mockLlm);
    host.ctx.provide(KIMINO_SERVICES.MEMORY, mockMemory);
    host.ctx.provide(KIMINO_SERVICES.TODO, mockTodo);

    await host.registerPlugin(SoulPlugin, { homeDir: tempDir });
    const soul = host.ctx.get(KIMINO_SERVICES.SOUL)!;
    const soulBefore = await soul.readSoulMarkdown();

    const result = await soul.runNightlyDream('2026-12-09');

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.slot).toBe('dream');
    expect(result.updatedRelationship).toBe(true);
    expect(result.summary).toContain('小小奇迹');

    const updatedRel = await soul.readRelationshipMarkdown();
    expect(updatedRel).toContain('2026-12-09 一起推进了 kimino-agent 灵魂引擎');

    // SOUL.md MUST remain untouched
    expect(await soul.readSoulMarkdown()).toBe(soulBefore);

    // Daily log received dream reflection episode
    expect(appendedEpisodes).toHaveLength(1);
    expect(appendedEpisodes[0]).toMatchObject({
      date: '2026-12-09',
      category: 'dream',
    });
    expect(appendedEpisodes[0]!.summary).toContain('Kimino 的睡前梦境小结');

    // Pixel state returned cleanly to idle_gaze after dream synthesis
    expect((await soul.getRuntimeState()).pixelState).toBe('idle_gaze');
  });

  it('auto-applies SOUL.md proposals when approved via IM callback / numeric reply without double-consumption conflict on explicit WebUI apply, and purges rejected proposals (P0-4)', async () => {
    await host.registerPlugin(SoulPlugin, {
      homeDir: tempDir,
      proactive: { enableSchedules: false },
    });
    const soul = host.ctx.get(KIMINO_SERVICES.SOUL) as SoulServiceImpl;
    const butler = host.ctx.get(KIMINO_BUTLER_SERVICE)!;

    const originalSoul = await soul.readSoulMarkdown();

    // 1. Feishu card callback approval -> auto-applies SOUL.md via microtask without manual applySoulPatch
    const feishuSoul = `${originalSoul.trimEnd()}\n\n- [Feishu Card Approved] 新增飞书卡片一键批准自动落盘约定。\n`;
    const feishuProposal = await soul.proposeSoulPatch({
      rationale: '飞书卡片批准自动落盘测试',
      proposedContent: feishuSoul,
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner_1',
    });
    expect(soul.hasProposal(feishuProposal.id)).toBe(true);

    host.approval.resolveByCallback({
      token: feishuProposal.approvalToken,
      decision: 'approve',
      channel: 'feishu',
      senderId: 'ou_owner_1',
    });

    // Wait for queued microtask + atomic file write to complete
    for (let i = 0; i < 40 && soul.hasProposal(feishuProposal.id); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    expect(soul.hasProposal(feishuProposal.id)).toBe(false);
    expect(await soul.readSoulMarkdown()).toBe(feishuSoul);
    expect(host.approval.getTicket(feishuProposal.approvalToken)?.status).toBe('consumed');

    // 2. WeChat plain-text numeric reply "1" -> auto-applies SOUL.md end-to-end
    host.channels.allowSender('weixin-official', 'wx_owner_1');
    const wechatSoul = `${feishuSoul.trimEnd()}\n- [WeChat Numeric 1] 微信回复 1 自动落盘生效。\n`;
    const wechatProposal = await soul.proposeSoulPatch({
      rationale: '微信数字回复 1 自动落盘测试',
      proposedContent: wechatSoul,
      boundChannel: 'weixin-official',
      boundSenderId: 'wx_owner_1',
    });

    const numTurn = await butler.handleTurn({
      channel: 'weixin-official',
      senderId: 'wx_owner_1',
      chatId: 'wx_owner_1',
      text: '1',
      deliverToChannel: false,
    });
    expect(numTurn.kind).toBe('approval_resolved');

    for (let i = 0; i < 40 && soul.hasProposal(wechatProposal.id); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    expect(soul.hasProposal(wechatProposal.id)).toBe(false);
    expect(await soul.readSoulMarkdown()).toBe(wechatSoul);
    expect(host.approval.getTicket(wechatProposal.approvalToken)?.status).toBe('consumed');

    // 3. Rejecting a soul_edit ticket automatically removes the staged proposal from memory
    const rejectedProposal = await soul.proposeSoulPatch({
      rationale: '将被拒绝的提案',
      proposedContent: `${wechatSoul}\n- 不应写入\n`,
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner_1',
    });
    expect(soul.hasProposal(rejectedProposal.id)).toBe(true);

    host.approval.resolveByCallback({
      token: rejectedProposal.approvalToken,
      decision: 'reject',
      channel: 'feishu',
      senderId: 'ou_owner_1',
    });
    expect(soul.hasProposal(rejectedProposal.id)).toBe(false);
    expect(await soul.readSoulMarkdown()).toBe(wechatSoul);
  });
});
