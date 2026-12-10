import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  type ApprovalTicket,
  type LLMGenerateResponse,
  type LLMMessage,
  type WorkerTaskSnapshot,
} from '@kimino/core';
import type { LLMTransportAdapter, LLMTransportCallContext } from '@kimino/ai';
import type {
  FeishuCardActionTriggerEvent,
  FeishuCardCallbackResponse,
  FeishuInboundMessageEvent,
  FeishuSendMessagePayload,
  FeishuTransport,
  FeishuTransportHandlers,
} from '@kimino/channel-feishu';
import {
  saveWeixinSession,
  type WeixinOfficialTransport,
  type WeixinPersistedSession,
  type WeixinPollUpdatesResult,
  type WeixinQrCodeTicket,
  type WeixinQrPollResult,
  type WeixinRawInboundMessage,
} from '@kimino/channel-weixin-official';
import type { CaldavClientLike } from '@kimino/pim-cal-caldav';
import {
  KIMINO_ACG_RADAR_SERVICE,
  type AcgRadarService,
  type NormalizedAcgFeedItem,
} from '@kimino/sub-acg-radar';
import type { AgyStreamProcessRunner } from '@kimino/worker-driver-agy';
import {
  DaemonIpcClient,
  KIMINO_CORE_PLUGIN_TOPOLOGY,
  createKiminoDaemon,
  type KiminoDaemon,
  type KiminoStatusReport,
} from '../src/index.js';

class MockFeishuE2eTransport implements FeishuTransport {
  handlers: FeishuTransportHandlers | null = null;
  sentMessages: Array<FeishuSendMessagePayload & { messageId: string }> = [];
  patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  private seq = 0;

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    handlers.onReady?.();
  }

  async stop(): Promise<void> {
    this.handlers = null;
  }

  async sendMessage(payload: FeishuSendMessagePayload): Promise<{ messageId: string }> {
    const messageId = `om_fs_${++this.seq}`;
    this.sentMessages.push({ ...payload, messageId });
    return { messageId };
  }

  async updateTextMessage(_messageId: string, _text: string): Promise<void> {}

  async patchCardMessage(messageId: string, card: Record<string, unknown>): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }

  async uploadImage(_buffer: Buffer): Promise<string> {
    return `img_fs_${++this.seq}`;
  }

  async downloadMessageResource(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async simulateInboundText(params: {
    senderId: string;
    chatId: string;
    text: string;
    messageId?: string;
  }): Promise<void> {
    const event: FeishuInboundMessageEvent = {
      sender: { sender_id: { open_id: params.senderId } },
      message: {
        message_id: params.messageId ?? `om_in_${++this.seq}`,
        chat_id: params.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: params.text }),
      },
    };
    await this.handlers?.onMessage(event);
  }

  async simulateCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardCallbackResponse | void> {
    return await this.handlers?.onCardAction(event);
  }
}

/**
 * Deterministic event-driven WeChat Official long-poll transport with zero timers:
 * resolves `pollUpdates` immediately when a test pushes an inbound batch or when aborted.
 */
class MockWeixinE2eTransport implements WeixinOfficialTransport {
  sentTexts: Array<{
    chatId: string;
    text: string;
    contextToken?: string;
    messageId: string;
  }> = [];
  sentImages: Array<{ chatId: string; filePath: string; messageId: string }> = [];

  private readonly pendingBatches: Array<{
    messages: WeixinRawInboundMessage[];
    onProcessed: () => void;
  }> = [];
  private wakePoller: (() => void) | null = null;
  private pendingAck: (() => void) | null = null;
  private cursorSeq = 0;
  private msgSeq = 0;

  async fetchQrCode(): Promise<WeixinQrCodeTicket> {
    return {
      qrcodeId: 'qr_e2e_1',
      qrContent: 'https://weixin.qq.com/x/e2e_qr',
      expiresInSeconds: 300,
    };
  }

  async pollQrStatus(): Promise<WeixinQrPollResult> {
    return {
      status: 'confirmed',
      botToken: 'wx_bot_tok_e2e',
      accountId: 'wx_bot_acc_e2e',
    };
  }

  async pollUpdates(
    _session: WeixinPersistedSession,
    _cursor: string,
    _timeoutMs: number,
    signal: AbortSignal,
  ): Promise<WeixinPollUpdatesResult> {
    // When `pollUpdates` is called AGAIN, the previous batch has finished `handleRawInboundMessage`!
    if (this.pendingAck) {
      const ack = this.pendingAck;
      this.pendingAck = null;
      ack();
    }

    if (this.pendingBatches.length === 0 && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          this.wakePoller = null;
          resolve();
        };
        this.wakePoller = () => {
          signal.removeEventListener('abort', onAbort);
          this.wakePoller = null;
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (signal.aborted) {
      if (this.pendingAck) {
        const ack = this.pendingAck;
        this.pendingAck = null;
        ack();
      }
      return {
        messages: [],
        nextCursor: `cur_${this.cursorSeq}`,
      };
    }

    const next = this.pendingBatches.shift();
    if (!next) {
      return {
        messages: [],
        nextCursor: `cur_${this.cursorSeq}`,
      };
    }

    this.pendingAck = next.onProcessed;
    this.cursorSeq += 1;
    return {
      messages: next.messages,
      nextCursor: `cur_${this.cursorSeq}`,
    };
  }

  async sendText(
    _session: WeixinPersistedSession,
    payload: {
      chatId: string;
      text: string;
      contextToken?: string;
      replyToMessageId?: string;
    },
  ): Promise<{ messageId: string }> {
    const messageId = `wx_out_${++this.msgSeq}`;
    this.sentTexts.push({
      chatId: payload.chatId,
      text: payload.text,
      ...(payload.contextToken ? { contextToken: payload.contextToken } : {}),
      messageId,
    });
    return { messageId };
  }

  async sendImage(
    _session: WeixinPersistedSession,
    payload: {
      chatId: string;
      filePath: string;
      buffer: Buffer;
      mimeType: string;
      contextToken?: string;
    },
  ): Promise<{ messageId: string }> {
    const messageId = `wx_img_${++this.msgSeq}`;
    this.sentImages.push({
      chatId: payload.chatId,
      filePath: payload.filePath,
      messageId,
    });
    return { messageId };
  }

  async simulateInboundText(params: {
    senderId: string;
    chatId: string;
    text: string;
    messageId?: string;
  }): Promise<void> {
    const msg: WeixinRawInboundMessage = {
      messageId: params.messageId ?? `wx_in_${++this.msgSeq}`,
      senderId: params.senderId,
      chatId: params.chatId,
      contextToken: `ctx_${params.chatId}`,
      timestampMs: Date.now(),
      items: [{ type: 'text', text: params.text }],
    };

    await new Promise<void>((resolve) => {
      this.pendingBatches.push({
        messages: [msg],
        onProcessed: resolve,
      });
      this.wakePoller?.();
    });
  }
}

function extractPairingCodeFromText(text: string): string {
  const match = text.match(/\b(\d{6})\b/);
  if (!match?.[1]) {
    throw new Error(`Could not find 6-digit pairing code in message:\n${text}`);
  }
  return match[1];
}

function findLatestUserMessage(messages: readonly LLMMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === 'user') {
      return m.content;
    }
  }
  return '';
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition did not settle within ${timeoutMs}ms`);
}

function countResourceKinds(resources: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of resources) {
    counts[r] = (counts[r] ?? 0) + 1;
  }
  return counts;
}

describe('KiminoDaemon Full-Stack 17-Plugin E2E Integration (Pairing, ACG Radar, Two-Touch Git Worktree, WebUI, Zero Leaks)', () => {
  let sandboxDir: string;
  let daemon: KiminoDaemon | null = null;

  beforeEach(() => {
    // Use short prefix under os.tmpdir() so Unix Domain Socket path stays well under macOS 104-byte limit
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-e2e-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('runs all 17 plugins end-to-end: anti-dup pairing -> IPC approve -> Todo -> ACG codes & concert CalDAV -> Two-Touch worktree merge with dirty base repo -> zero resource leaks on stop()', async () => {
    const vaultDir = path.join(sandboxDir, 'vault');
    const runtimeDir = path.join(sandboxDir, 'rt');
    const demoRepoDir = path.join(sandboxDir, 'demo-repo');
    const wxSessionFile = path.join(runtimeDir, 'sessions', 'weixin-official.json');

    // 1. Initialize a real Git repository (`main`) with an initial commit AND dirty uncommitted files!
    fs.mkdirSync(path.join(demoRepoDir, 'src'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: demoRepoDir });
    execFileSync('git', ['config', 'user.name', 'E2E User'], { cwd: demoRepoDir });
    execFileSync('git', ['config', 'user.email', 'e2e@kimino.local'], { cwd: demoRepoDir });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: demoRepoDir });

    fs.writeFileSync(path.join(demoRepoDir, 'README.md'), '# Demo Project\n', 'utf8');
    fs.writeFileSync(
      path.join(demoRepoDir, 'src', 'index.ts'),
      'export const VERSION = "1.0.0";\n',
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: demoRepoDir });
    execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: demoRepoDir });

    // Create uncommitted dirty modifications & untracked file in base repo (`AGENTS.md` §5 Workspace Safety)
    fs.writeFileSync(
      path.join(demoRepoDir, 'README.md'),
      '# Demo Project\n\nUncommitted local WIP notes that MUST survive worker merge!\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(demoRepoDir, 'dirty-scratch.txt'),
      'user-untracked-dirty-file-do-not-touch\n',
      'utf8',
    );

    // 2. Pre-seed WeChat QR bot session (WITHOUT ownerUserId so incoming senders must pass pairing!)
    await saveWeixinSession(wxSessionFile, {
      botToken: 'wx_bot_token_e2e',
      accountId: 'wx_bot_account_01',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      syncCursor: 'cur_0',
      authenticatedAt: '2026-12-09T09:00:00.000Z',
      updatedAt: '2026-12-09T09:00:00.000Z',
    });

    // 3. Set up deterministic offline mocks for LLM, Feishu, WeChat, CalDAV, and Agy Worker Driver
    const llmCalls: Array<{ slot: string; userPrompt: string; hasToolResult: boolean }> = [];

    const mockLlmTransport: LLMTransportAdapter = {
      async generate(ctx: LLMTransportCallContext): Promise<LLMGenerateResponse> {
        const msgs = ctx.request.messages;
        const lastMsg = msgs[msgs.length - 1];
        const hasToolResult = lastMsg?.role === 'tool';
        const latestUserText = findLatestUserMessage(msgs);
        const rawUserUtterance = latestUserText.replace(
          /^<runtime_context>[\s\S]*?<\/runtime_context>\s*/,
          '',
        );

        llmCalls.push({
          slot: ctx.slot,
          userPrompt: latestUserText,
          hasToolResult,
        });

        // A. ACG Radar Stage-1 (`fast` slot)
        if (ctx.slot === 'fast') {
          if (latestUserText.includes('前瞻') || latestUserText.includes('兑换码')) {
            return {
              text: JSON.stringify({
                relevant: true,
                candidateType: 'livestream',
                reason: '鸣潮前瞻直播 300 星声兑换码',
              }),
              toolCalls: [],
              stopReason: 'stop',
            };
          }
          if (latestUserText.includes('音乐会') || latestUserText.includes('演唱会')) {
            return {
              text: JSON.stringify({
                relevant: true,
                candidateType: 'concert_ticket',
                reason: '鸣潮线下交响音乐会正式开票',
              }),
              toolCalls: [],
              stopReason: 'stop',
            };
          }
          return {
            text: JSON.stringify({ relevant: false, candidateType: 'noise', reason: 'noise' }),
            toolCalls: [],
            stopReason: 'stop',
          };
        }

        // B. ACG Radar Stage-2 structured extraction (`chat` slot without tools)
        if (!ctx.request.tools || ctx.request.tools.length === 0) {
          if (latestUserText.includes('WUWAGIFT2026')) {
            return {
              text: JSON.stringify({
                ignore: false,
                eventType: 'livestream',
                title: '《鸣潮》2.8 前瞻特别通讯 300 星声福利',
                codes: ['WUWAGIFT2026', 'MINGCHAO300', 'ROVERGIFT88'],
                deadlineAt: '2026-12-10T15:59:00+08:00',
                reservationAt: null,
                ticketSaleAt: null,
                location: null,
                prizes: [],
                isHighValueLottery: false,
                summary: '前瞻 300 星声三组限时兑换码',
              }),
              toolCalls: [],
              stopReason: 'stop',
            };
          }
          if (latestUserText.includes('奏鸣交响音乐会')) {
            return {
              text: JSON.stringify({
                ignore: false,
                eventType: 'concert_ticket',
                title: '《鸣潮》奏鸣交响音乐会·上海站',
                codes: [],
                deadlineAt: '2026-12-20T20:00:00+08:00',
                reservationAt: '2026-12-18T12:00:00+08:00',
                ticketSaleAt: '2026-12-20T20:00:00+08:00',
                location: '上海梅赛德斯-奔驰文化中心',
                prizes: [],
                isHighValueLottery: false,
                summary: '鸣潮上海交响音乐会抢票时间公布',
              }),
              toolCalls: [],
              stopReason: 'stop',
            };
          }
        }

        // C. Butler interactive conversation turns (`chat` slot with tools)
        if (hasToolResult) {
          return {
            text: '搞定啦！Kimino 已经帮你稳稳安排妥当啰～✦',
            toolCalls: [],
            stopReason: 'stop',
          };
        }

        if (rawUserUtterance.includes('待办')) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'tc_todo_1',
                name: 'todo_create',
                arguments: {
                  title: '整理《鸣潮》新版本养成材料清单',
                  priority: 'P1',
                  notes: '配对成功后由管家创建的第一条待办',
                },
              },
            ],
            stopReason: 'tool_use',
          };
        }

        if (rawUserUtterance.includes('派发') && rawUserUtterance.includes('health')) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'tc_worker_1',
                name: 'worker_delegate_task',
                arguments: {
                  projectId: 'demo-project',
                  driver: 'agy',
                  title: 'Add healthcheck endpoint module',
                  instruction: 'Create src/health.ts exporting checkHealth()',
                  policy: 'two_touch',
                },
              },
            ],
            stopReason: 'tool_use',
          };
        }

        return {
          text: 'Kimino 已在线收到你的消息啦～✦',
          toolCalls: [],
          stopReason: 'stop',
        };
      },
    };

    const createdCaldavObjects: Array<{ filename: string; iCalString: string }> = [];
    const mockCaldavClient: CaldavClientLike = {
      async login() {},
      async fetchCalendars() {
        return [
          {
            url: 'https://caldav.example.test/calendars/personal/',
            displayName: 'Personal',
            components: ['VEVENT'],
          },
        ];
      },
      async fetchCalendarObjects() {
        return [];
      },
      async createCalendarObject(params) {
        createdCaldavObjects.push({
          filename: params.filename,
          iCalString: params.iCalString,
        });
        return {
          ok: true,
          status: 201,
          headers: {
            get(name: string) {
              return name.toLowerCase() === 'etag' ? `"etag-${createdCaldavObjects.length}"` : null;
            },
          },
        };
      },
      async updateCalendarObject() {
        return { ok: true, status: 200 };
      },
      async deleteCalendarObject() {
        return { ok: true, status: 204 };
      },
    };

    let agyRunSeq = 0;
    const mockAgyProcessRunner: AgyStreamProcessRunner = async (req) => {
      const isPlanMode = req.args.includes('plan');
      if (isPlanMode) {
        req.onStdoutLine(
          JSON.stringify({
            type: 'assistant',
            session_id: `agy_sess_${++agyRunSeq}`,
            message: {
              content:
                '1. 在独立 git worktree 中创建对应 TypeScript 功能模块；\n2. 执行项目自动校验脚本确保零破坏。',
            },
          }),
        );
        return { exitCode: 0, stderr: '' };
      }

      // Execution mode (`accept-edits`) inside the isolated `git worktree` (`req.cwd`)
      const targetFile = req.stdinPayload.includes('feishu-badge')
        ? 'feishu-badge.ts'
        : 'health.ts';
      fs.mkdirSync(path.join(req.cwd, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(req.cwd, 'src', targetFile),
        targetFile === 'feishu-badge.ts'
          ? 'export const FEISHU_BADGE = "Kimino-Feishu-OK";\n'
          : 'export function checkHealth(): string {\n  return "ok";\n}\n',
        'utf8',
      );

      req.onStdoutLine(
        JSON.stringify({
          type: 'assistant',
          session_id: `agy_sess_${agyRunSeq}`,
          message: {
            content: `已在隔离 worktree 完成 src/${targetFile} 编写。`,
          },
        }),
      );
      return { exitCode: 0, stderr: '' };
    };

    const feishuTransport = new MockFeishuE2eTransport();
    const weixinTransport = new MockWeixinE2eTransport();

    // Active daytime timestamp (`14:00` Asia/Shanghai) so `AttentionGate` delivers P0/P1 immediately
    const activeDaytimeNow = () => new Date('2026-12-09T06:00:00.000Z');

    // Warm up one-time Node / V8 lazy native handles before taking resource baseline
    const baselineBeforeStart = countResourceKinds(process.getActiveResourcesInfo());

    daemon = createKiminoDaemon({
      homeDir: sandboxDir,
      now: undefined,
      configOptions: {
        homeDir: sandboxDir,
        env: {},
        configObject: {
          timezone: 'Asia/Shanghai',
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
          attention: {
            defaultChattiness: 2,
            quietHours: {
              enabled: true,
              start: '00:30',
              end: '08:30',
            },
            fallbackChannels: ['weixin-official', 'feishu'],
          },
          channels: {
            feishu: {
              enabled: true,
              appId: 'cli_feishu_e2e',
              appSecret: 'sec_feishu_e2e',
              allowedSenderIds: [],
              streamingCards: true,
            },
            telegram: {
              enabled: false,
            },
            weixinOfficial: {
              enabled: true,
              sessionFile: wxSessionFile,
              allowedSenderIds: [],
            },
            qqOfficial: {
              enabled: false,
            },
          },
          mail: {
            enabled: false,
          },
          calendar: {
            enabled: true,
            providers: [
              {
                id: 'icloud',
                label: 'iCloud Personal',
                enabled: true,
                serverUrl: 'https://caldav.example.test',
                username: 'rover@kimino.local',
                password: 'caldav-app-password',
                defaultCalendarName: 'Personal',
              },
            ],
          },
          acgRadar: {
            enabled: true,
            codeExpiryTodoLeadHours: 2,
            ticketAlertLeadMinutes: 15,
          },
          feeds: {
            enabled: true,
            sources: [],
          },
          billing: {
            enabled: true,
            seedSubscriptions: [],
          },
          workers: {
            defaultDriver: 'agy',
            defaultPolicy: 'two_touch',
            worktreeRoot: path.join(runtimeDir, 'worktrees'),
            scratchRoot: path.join(runtimeDir, 'scratch'),
            projectsRegistryPath: path.join(runtimeDir, 'PROJECTS.yaml'),
            projects: [
              {
                id: 'demo-project',
                name: 'Demo Engineering Repo',
                repoPath: demoRepoDir,
                defaultBranch: 'main',
                preferredDriver: 'agy',
                policy: 'two_touch',
                verifyCommands: ['node -e "process.exit(0)"'],
              },
            ],
          },
        },
      },
      plugins: {
        ai: {
          llm: { transport: mockLlmTransport },
        },
        storageLocal: {
          watch: true,
          now: activeDaytimeNow,
        },
        soul: {
          now: activeDaytimeNow,
          proactive: { enableSchedules: true },
        },
        mail: {
          autoStartIdle: false,
          now: activeDaytimeNow,
        },
        calendar: {
          enableSchedules: false,
          caldavClientFactory: async () => mockCaldavClient,
          now: activeDaytimeNow,
        },
        workerSupervisor: {
          now: activeDaytimeNow,
        },
        driverAgy: {
          binaryChecker: async () => true,
          processRunner: mockAgyProcessRunner,
          now: activeDaytimeNow,
        },
        driverCodex: {
          binaryChecker: async () => false,
        },
        driverCc: {
          binaryChecker: async () => false,
        },
        acgRadar: {
          enableSchedules: false,
          now: activeDaytimeNow,
        },
        feeds: {
          enableSchedules: false,
          now: activeDaytimeNow,
        },
        billing: {
          enableSchedules: false,
          now: activeDaytimeNow,
        },
        feishu: {
          transport: feishuTransport,
          now: activeDaytimeNow,
        },
        weixinOfficial: {
          transport: weixinTransport,
          now: activeDaytimeNow,
        },
        webui: {
          port: 0,
        },
      },
    } as Parameters<typeof createKiminoDaemon>[0]);

    await daemon.start();

    expect(fs.existsSync(daemon.socketPath)).toBe(true);
    expect(fs.existsSync(daemon.pidPath)).toBe(true);
    expect(daemon.getWebUiUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const ipc = new DaemonIpcClient({ socketPath: daemon.socketPath });
    const liveStatus = await ipc.call<KiminoStatusReport>('status');
    expect(liveStatus.online).toBe(true);
    expect(liveStatus.webui.online).toBe(true);
    expect(liveStatus.webui.url).toBe(daemon.getWebUiUrl());
    expect(liveStatus.soul.pixelBadge).toBe('[✦ 安静待命]');

    // Verify all 17 core business plugins are mounted and tracked in `kimino.health`
    const reportedPluginIds = new Set(liveStatus.plugins.map((p) => p.pluginId));
    for (const expectedPluginId of KIMINO_CORE_PLUGIN_TOPOLOGY) {
      expect(reportedPluginIds.has(expectedPluginId)).toBe(true);
    }

    // =========================================================================
    // SCENARIO 1: Stranger IM Pairing Anti-Duplication + IPC Approve + Todo
    // =========================================================================
    await weixinTransport.simulateInboundText({
      senderId: 'wx_user_rover',
      chatId: 'wx_chat_rover',
      text: '你好 Kimino，帮我记个待办',
    });
    await feishuTransport.simulateInboundText({
      senderId: 'ou_feishu_rover',
      chatId: 'oc_feishu_dm_1',
      text: 'Kimino 在吗？',
    });

    await waitForCondition(
      () =>
        weixinTransport.sentTexts.length >= 1 && feishuTransport.sentMessages.length >= 1,
    );
    // Give a brief settle window to verify NO second duplicate pairing message arrives
    await new Promise((r) => setTimeout(r, 40));

    // CRITICAL ASSERTION ①: Each stranger receives STRICTLY 1 pairing prompt & ZERO LLM calls!
    expect(weixinTransport.sentTexts).toHaveLength(1);
    expect(weixinTransport.sentTexts[0]!.text).toContain('kimino approve weixin-official');
    expect(feishuTransport.sentMessages).toHaveLength(1);
    expect(feishuTransport.sentMessages[0]!.content).toContain('kimino approve feishu');
    expect(llmCalls).toHaveLength(0);

    const wxPairingCode = extractPairingCodeFromText(weixinTransport.sentTexts[0]!.text);
    const fsPairingCode = extractPairingCodeFromText(feishuTransport.sentMessages[0]!.content);

    const wxApproveRes = await ipc.call<{ approved: boolean; senderId?: string }>(
      'approvePairingCode',
      { channel: 'weixin', code: wxPairingCode },
    );
    expect(wxApproveRes).toEqual({
      approved: true,
      channel: 'weixin-official',
      senderId: 'wx_user_rover',
    });

    const fsApproveRes = await ipc.call<{ approved: boolean; senderId?: string }>(
      'approvePairingCode',
      { channel: 'feishu', code: fsPairingCode },
    );
    expect(fsApproveRes).toEqual({
      approved: true,
      channel: 'feishu',
      senderId: 'ou_feishu_rover',
    });

    // Verify allowlist persisted on disk with 0600 permissions
    expect(fs.existsSync(daemon.controlPaths.allowlistFilePath)).toBe(true);
    const allowlistMode = fs.statSync(daemon.controlPaths.allowlistFilePath).mode & 0o777;
    expect(allowlistMode).toBe(0o600);

    // Paired WeChat user now asks Kimino to create a Todo -> succeeds & renders `views/TODO.md`!
    await weixinTransport.simulateInboundText({
      senderId: 'wx_user_rover',
      chatId: 'wx_chat_rover',
      text: 'Kimino 帮我创建一条待办：整理《鸣潮》新版本养成材料清单',
    });

    await waitForCondition(() => weixinTransport.sentTexts.length >= 2);
    expect(weixinTransport.sentTexts).toHaveLength(2);
    expect(weixinTransport.sentTexts[1]!.text).toContain('搞定啦');
    expect(llmCalls.length).toBe(2); // Round 1 tool_use + Round 2 persona reply

    const todoViewPath = path.join(vaultDir, 'views', 'TODO.md');
    expect(fs.existsSync(todoViewPath)).toBe(true);
    expect(fs.readFileSync(todoViewPath, 'utf8')).toContain('整理《鸣潮》新版本养成材料清单');

    // =========================================================================
    // SCENARIO 2: ACG Radar (300 Astrite Codes + Concert -> Todo + CalDAV + IM)
    // =========================================================================
    const acgRadar = (
      daemon.host.ctx as unknown as { get(k: string): AcgRadarService }
    ).get(KIMINO_ACG_RADAR_SERVICE);
    expect(acgRadar).toBeDefined();

    const wxSentBeforeAcg = weixinTransport.sentTexts.length;
    const sampleAcgItems: NormalizedAcgFeedItem[] = [
      {
        guid: 'ww_live_2_8_codes',
        game: 'wuthering_waves',
        title: '《鸣潮》2.8 版本前瞻特别通讯 300 星声兑换码汇总',
        content:
          '漂泊者好！本次前瞻特别通讯三组共 300 星声限时兑换码如下：\n兑换码1：WUWAGIFT2026\n兑换码2：MINGCHAO300\n兑换码3：ROVERGIFT88\n请于 2026-12-10 15:59 前进入游戏兑换！',
        sourceUrl: 'https://www.bilibili.com/opus/998877665544',
        dynamicId: '998877665544',
        rawSource: 'acg:wuthering_waves:/bilibili/user/dynamic/1955897084',
      },
      {
        guid: 'ww_concert_2026_shanghai',
        game: 'wuthering_waves',
        title: '《鸣潮》奏鸣交响音乐会·上海站 抢票时间正式公布',
        content:
          '《鸣潮》奏鸣交响音乐会将于上海梅赛德斯-奔驰文化中心举办！预约开启：2026-12-18 12:00，正式开票抢票时间：2026-12-20 20:00！',
        sourceUrl: 'https://www.bilibili.com/opus/998877665599',
        dynamicId: '998877665599',
        rawSource: 'acg:wuthering_waves:/bilibili/user/dynamic/1955897084',
      },
    ];

    const acgResult = await acgRadar.ingestItems(sampleAcgItems, activeDaytimeNow());
    expect(acgResult.recordedEvents).toHaveLength(2);
    expect(acgResult.todosCreated.length).toBeGreaterThanOrEqual(2);
    expect(acgResult.calendarEventsCreated.length).toBeGreaterThanOrEqual(1);

    // Verify CalDAV client received real VCALENDAR `.ics` objects & SQLite `kimino.calendar` stored them
    expect(createdCaldavObjects.length).toBeGreaterThanOrEqual(1);
    expect(
      createdCaldavObjects.some((obj) =>
        obj.iCalString.replace(/\r?\n[ \t]/g, '').includes('奏鸣交响音乐会'),
      ),
    ).toBe(true);
    const calEvents = await daemon.host.ctx
      .get(KIMINO_SERVICES.CALENDAR)!
      .listEvents('2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    expect(calEvents.some((e) => e.title.includes('奏鸣交响音乐会'))).toBe(true);

    // Verify `views/TODO.md` and `views/ACG-RADAR.md` contain the 300-Astrite codes & concert
    const updatedTodoView = fs.readFileSync(todoViewPath, 'utf8');
    expect(updatedTodoView).toContain('WUWAGIFT2026');
    expect(updatedTodoView).toContain('奏鸣交响音乐会');

    const acgViewPath = path.join(vaultDir, 'views', 'ACG-RADAR.md');
    expect(fs.existsSync(acgViewPath)).toBe(true);
    expect(fs.readFileSync(acgViewPath, 'utf8')).toContain('MINGCHAO300');

    // Verify `AttentionGate` routed proactive alerts to the most recently active IM channel (`weixin-official`)!
    expect(weixinTransport.sentTexts.length).toBeGreaterThanOrEqual(wxSentBeforeAcg + 2);
    const acgPushedTexts = weixinTransport.sentTexts
      .slice(wxSentBeforeAcg)
      .map((m) => m.text)
      .join('\n');
    expect(acgPushedTexts).toContain('WUWAGIFT2026');
    expect(acgPushedTexts).toContain('ROVERGIFT88');
    expect(acgPushedTexts).toContain('奏鸣交响音乐会');

    // =========================================================================
    // SCENARIO 3A: Two-Touch External Worker Closed Loop via WeChat Numeric `1`
    // =========================================================================
    const resolvedTicketsLog: ApprovalTicket[] = [];
    daemon.host.ctx.on('kimino/approval-resolved', (ticket) => {
      resolvedTicketsLog.push(ticket);
    });

    const wxCountBeforeDelegate = weixinTransport.sentTexts.length;

    // Delegate Git task via conversational turn on WeChat (`worker_delegate_task`)
    await weixinTransport.simulateInboundText({
      senderId: 'wx_user_rover',
      chatId: 'wx_chat_rover',
      text: 'Kimino 帮我派发 demo-project 任务：新增 health 检查模块',
    });

    await waitForCondition(async () => {
      const list = await ipc.call<WorkerTaskSnapshot[]>('tasks.list');
      return list.length === 1 && weixinTransport.sentTexts.length >= wxCountBeforeDelegate + 2;
    });

    const tasksAfterPlan = await ipc.call<WorkerTaskSnapshot[]>('tasks.list');
    expect(tasksAfterPlan).toHaveLength(1);
    const wxWorkerTask = tasksAfterPlan[0]!;
    expect(wxWorkerTask.state).toBe('awaiting_plan_approval');
    expect(wxWorkerTask.pendingApprovalToken).toBeTruthy();

    // WeChat received the Touch-1 plan prompt with numeric options (`回复 1 批准执行`) + Butler chat reply
    const wxDelegateTexts = weixinTransport.sentTexts
      .slice(wxCountBeforeDelegate)
      .map((m) => m.text)
      .join('\n');
    expect(wxDelegateTexts).toContain('方案就绪待确认');
    expect(wxDelegateTexts).toContain('回复 1 批准执行');

    // CRITICAL ASSERTION ②: User replies `"1"` on WeChat -> STRICTLY 1 ticket resolution & ZERO LLM calls!
    const llmCallCountBeforeNumeric1 = llmCalls.length;
    const resolvedCountBeforeNumeric1 = resolvedTicketsLog.length;
    const wxCountBeforeNumeric1 = weixinTransport.sentTexts.length;

    await weixinTransport.simulateInboundText({
      senderId: 'wx_user_rover',
      chatId: 'wx_chat_rover',
      text: '1',
    });

    await waitForCondition(() => resolvedTicketsLog.length > resolvedCountBeforeNumeric1);
    expect(resolvedTicketsLog.length - resolvedCountBeforeNumeric1).toBe(1);
    expect(resolvedTicketsLog[resolvedTicketsLog.length - 1]!.actionType).toBe('worker_plan');
    expect(llmCalls.length).toBe(llmCallCountBeforeNumeric1); // `"1"` NEVER sent to LLM!

    // Wait for async worktree execution (`RunningInWorktree` -> `AwaitingMergeDecision`) and Touch-2 IM push
    await waitForCondition(async () => {
      const snap = await ipc.call<WorkerTaskSnapshot>('tasks.show', {
        taskId: wxWorkerTask.id,
      });
      return (
        snap.state === 'awaiting_merge' &&
        weixinTransport.sentTexts.length >= wxCountBeforeNumeric1 + 2
      );
    });

    const awaitingMergeSnap = await ipc.call<WorkerTaskSnapshot>('tasks.show', {
      taskId: wxWorkerTask.id,
    });
    expect(awaitingMergeSnap.diffSummary?.filesChanged).toBe(1);
    expect(awaitingMergeSnap.diffSummary?.files[0]?.path).toBe('src/health.ts');
    expect(awaitingMergeSnap.diffSummary?.checksPassed).toBe(true);

    // Base repository does NOT have `src/health.ts` yet before Touch-2 merge approval!
    expect(fs.existsSync(path.join(demoRepoDir, 'src', 'health.ts'))).toBe(false);

    // Verify WeChat received both Butler's confirmation reply AND Touch-2 `worker_merge` prompt
    const afterPlanApproveTexts = weixinTransport.sentTexts
      .slice(wxCountBeforeNumeric1)
      .map((m) => m.text)
      .join('\n');
    expect(afterPlanApproveTexts).toContain('已为你确认【批准执行】');
    expect(afterPlanApproveTexts).toContain('编码完工待合入');
    expect(afterPlanApproveTexts).toContain('回复 1 批准合入主分支');

    // Touch-2: User replies `"1"` on WeChat to approve merging worktree into `main`
    const llmBeforeMerge1 = llmCalls.length;
    const resolvedBeforeMerge1 = resolvedTicketsLog.length;

    await weixinTransport.simulateInboundText({
      senderId: 'wx_user_rover',
      chatId: 'wx_chat_rover',
      text: '1',
    });

    await waitForCondition(() => resolvedTicketsLog.length > resolvedBeforeMerge1);
    expect(resolvedTicketsLog.length - resolvedBeforeMerge1).toBe(1);
    expect(resolvedTicketsLog[resolvedTicketsLog.length - 1]!.actionType).toBe('worker_merge');
    expect(llmCalls.length).toBe(llmBeforeMerge1); // Again ZERO LLM calls for `"1"`!

    await waitForCondition(async () => {
      const snap = await ipc.call<WorkerTaskSnapshot>('tasks.show', {
        taskId: wxWorkerTask.id,
      });
      return snap.state === 'completed';
    });

    // Verify `src/health.ts` is merged cleanly into `main`, worktree is cleaned up, AND dirty files are untouched!
    expect(fs.existsSync(path.join(demoRepoDir, 'src', 'health.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(demoRepoDir, 'src', 'health.ts'), 'utf8')).toContain(
      'checkHealth',
    );
    expect(fs.existsSync(awaitingMergeSnap.worktreePath)).toBe(false);
    expect(fs.readFileSync(path.join(demoRepoDir, 'README.md'), 'utf8')).toContain(
      'Uncommitted local WIP notes that MUST survive worker merge!',
    );
    expect(fs.readFileSync(path.join(demoRepoDir, 'dirty-scratch.txt'), 'utf8')).toBe(
      'user-untracked-dirty-file-do-not-touch\n',
    );

    // =========================================================================
    // SCENARIO 3B: Two-Touch Worker Closed Loop via Feishu Interactive Card Callback
    // =========================================================================
    const fsSentBeforeGreeting = feishuTransport.sentMessages.length;
    // Record active Feishu chat interaction first so `AttentionGate` knows `oc_feishu_dm_1`
    await feishuTransport.simulateInboundText({
      senderId: 'ou_feishu_rover',
      chatId: 'oc_feishu_dm_1',
      text: 'Kimino 我在飞书这边盯下一个任务哦',
    });
    await waitForCondition(
      () => feishuTransport.sentMessages.length > fsSentBeforeGreeting,
    );

    const fsSentBeforeDelegate = feishuTransport.sentMessages.length;
    const fsTask = await ipc.call<WorkerTaskSnapshot>('tasks.delegate', {
      projectId: 'demo-project',
      driver: 'agy',
      title: 'Add Feishu badge helper',
      instruction: 'Create src/feishu-badge.ts',
      policy: 'two_touch',
      requestedByChannel: 'feishu',
      requestedBySenderId: 'ou_feishu_rover',
    });
    expect(fsTask.state).toBe('awaiting_plan_approval');

    await waitForCondition(() =>
      feishuTransport.sentMessages
        .slice(fsSentBeforeDelegate)
        .some((m) => m.msgType === 'interactive' && m.content.includes(fsTask.pendingApprovalToken!)),
    );

    // Locate the interactive Feishu Touch-1 approval card and click `[✅ 批准执行]`
    const fsPlanCardMsg = feishuTransport.sentMessages
      .slice(fsSentBeforeDelegate)
      .find((m) => m.msgType === 'interactive' && m.content.includes(fsTask.pendingApprovalToken!));
    expect(fsPlanCardMsg).toBeDefined();

    const parsedPlanCard = JSON.parse(fsPlanCardMsg!.content) as {
      elements: Array<{ tag: string; actions?: Array<{ value?: Record<string, unknown> }> }>;
    };
    const planApproveBtnValue = parsedPlanCard.elements.find((e) => e.tag === 'action')?.actions?.[0]
      ?.value;
    expect(planApproveBtnValue).toMatchObject({
      ticketToken: fsTask.pendingApprovalToken,
      optionKey: 'approve',
    });

    const resolvedBeforeFsClick = resolvedTicketsLog.length;
    // Unpaired stranger clicking the Feishu card button MUST be blocked by passthrough allowlist gate!
    const strangerCardRes = await feishuTransport.simulateCardAction({
      operator: { open_id: 'ou_feishu_unpaired_stranger' },
      context: {
        open_message_id: fsPlanCardMsg!.messageId,
        open_chat_id: 'oc_feishu_dm_1',
      },
      action: {
        tag: 'button',
        value: planApproveBtnValue,
      },
    });
    expect(strangerCardRes?.toast?.content).toContain('未授权的审批操作');
    expect(resolvedTicketsLog.length).toBe(resolvedBeforeFsClick);

    const cardCbRes = await feishuTransport.simulateCardAction({
      operator: { open_id: 'ou_feishu_rover' },
      context: {
        open_message_id: fsPlanCardMsg!.messageId,
        open_chat_id: 'oc_feishu_dm_1',
      },
      action: {
        tag: 'button',
        value: planApproveBtnValue,
      },
    });
    expect(cardCbRes?.toast?.content).toContain('✅ 已处理');
    expect(resolvedTicketsLog.length - resolvedBeforeFsClick).toBe(1);

    await waitForCondition(async () => {
      const snap = await ipc.call<WorkerTaskSnapshot>('tasks.show', { taskId: fsTask.id });
      return snap.state === 'awaiting_merge';
    });

    // Complete Touch-2 merge via IPC `tasks.merge` (exercising CLI `kimino tasks merge` flow)
    const mergedFsTask = await ipc.call<WorkerTaskSnapshot>('tasks.merge', {
      taskId: fsTask.id,
    });
    expect(mergedFsTask.state).toBe('completed');
    expect(fs.existsSync(path.join(demoRepoDir, 'src', 'feishu-badge.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(demoRepoDir, 'dirty-scratch.txt'), 'utf8')).toBe(
      'user-untracked-dirty-file-do-not-touch\n',
    );

    // =========================================================================
    // SCENARIO 4: `daemon.stop()` Cleans Up Socket/PID & Leaves ZERO Leaked Handles
    // =========================================================================
    const socketPathToVerify = daemon.socketPath;
    const pidPathToVerify = daemon.pidPath;

    await daemon.stop();
    daemon = null;

    // Allow microtasks / close callbacks a brief tick to settle
    await new Promise((r) => setTimeout(r, 60));

    expect(fs.existsSync(socketPathToVerify)).toBe(false);
    expect(fs.existsSync(pidPathToVerify)).toBe(false);

    const afterStopCounts = countResourceKinds(process.getActiveResourcesInfo());
    for (const criticalKind of [
      'Timeout',
      'Immediate',
      'FSReqCallback',
      'FSEventWrap',
      'StatWatcher',
      'PipeServerWrap',
      'TCPServerWrap',
      'ChildProcess',
    ]) {
      expect(afterStopCounts[criticalKind] ?? 0).toBeLessThanOrEqual(
        baselineBeforeStart[criticalKind] ?? 0,
      );
    }
  });
});
