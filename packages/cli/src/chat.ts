import readline from 'node:readline';
import {
  CHATTINESS_TIERS,
  KIMINO_SERVICES,
  loadKiminoConfig,
  type ChattinessTier,
  type KiminoConfig,
  type LoadKiminoConfigOptions,
  type SoulEmotionTag,
  type SoulPixelState,
  type TodoTask,
  type WorkerTaskSnapshot,
} from '@kimino/core';
import { KIMINO_BUTLER_SERVICE, KIMINO_PROACTIVE_SERVICE } from '@kimino/soul';
import { createKiminoDaemon, type KiminoDaemon, type KiminoDaemonPluginOverrides } from './daemon.js';
import { DaemonIpcClient } from './ipc.js';
import { type KiminoStatusReport, buildLiveStatusReport } from './status.js';
import { CHATTINESS_LABELS, formatSoulBadge, resolveRuntimeControlPaths } from './utils.js';

export interface ChatTurnDisplayPayload {
  replyText: string;
  pixelStateBadge: SoulPixelState;
  emotionSticker?: SoulEmotionTag;
  resolvedStickerPath?: string;
  toolNames?: string[];
}

interface ChatBackend {
  readonly mode: 'ipc' | 'in_process';
  getStatus(): Promise<KiminoStatusReport>;
  listTodos(): Promise<TodoTask[]>;
  listTasks(): Promise<WorkerTaskSnapshot[]>;
  setChattiness(tier: ChattinessTier): Promise<void>;
  runDream(): Promise<{ summary: string; updatedRelationship: boolean }>;
  clearHistory(): Promise<void>;
  sendTurn(text: string): Promise<ChatTurnDisplayPayload>;
  close(): Promise<void>;
}

function createIpcChatBackend(client: DaemonIpcClient, chatId: string): ChatBackend {
  return {
    mode: 'ipc',
    async getStatus() {
      return await client.call<KiminoStatusReport>('status');
    },
    async listTodos() {
      return await client.call<TodoTask[]>('todos.list', {
        statuses: ['todo', 'doing'],
        limit: 15,
      });
    },
    async listTasks() {
      return await client.call<WorkerTaskSnapshot[]>('tasks.list');
    },
    async setChattiness(tier) {
      await client.call('setChattiness', { tier });
    },
    async runDream() {
      return await client.call<{ summary: string; updatedRelationship: boolean }>('dream', {}, 60_000);
    },
    async clearHistory() {
      await client.call('clearChatHistory', { chatId });
    },
    async sendTurn(text) {
      return await client.call<ChatTurnDisplayPayload>(
        'chatTurn',
        { text, chatId },
        120_000,
      );
    },
    async close() {
      // No-op: daemon remains running
    },
  };
}

async function createInProcessChatBackend(params: {
  config: KiminoConfig;
  homeDir?: string;
  plugins?: KiminoDaemonPluginOverrides;
  chatId: string;
}): Promise<ChatBackend> {
  // Boot an embedded daemon with background crons and external IM polling disabled
  // so standalone `kimino chat` starts instantaneously and cleans up 100% on `/exit`.
  const tempSocketPath = `${resolveRuntimeControlPaths(params.config.paths.runtimeDir).runtimeDir}/chat-${process.pid}.sock`;
  const tempPidPath = `${resolveRuntimeControlPaths(params.config.paths.runtimeDir).runtimeDir}/chat-${process.pid}.pid`;

  const daemon: KiminoDaemon = createKiminoDaemon({
    config: params.config,
    ...(params.homeDir ? { homeDir: params.homeDir } : {}),
    socketPath: tempSocketPath,
    pidPath: tempPidPath,
    plugins: {
      ...params.plugins,
      soul: {
        proactive: { enableSchedules: false },
        ...params.plugins?.soul,
      },
      mail: {
        autoStartIdle: false,
        ...params.plugins?.mail,
      },
      calendar: {
        enableSchedules: false,
        ...params.plugins?.calendar,
      },
      acgRadar: {
        enableSchedules: false,
        ...params.plugins?.acgRadar,
      },
      feeds: {
        enableSchedules: false,
        ...params.plugins?.feeds,
      },
      billing: {
        enableSchedules: false,
        ...params.plugins?.billing,
      },
      feishu: {
        enabled: false,
        ...params.plugins?.feishu,
      },
      telegram: {
        enabled: false,
        ...params.plugins?.telegram,
      },
      weixinOfficial: {
        enabled: false,
        ...params.plugins?.weixinOfficial,
      },
      qqOfficial: {
        enabled: false,
        ...params.plugins?.qqOfficial,
      },
    },
  });

  await daemon.start();
  const startedAt = new Date();

  return {
    mode: 'in_process',
    async getStatus() {
      return await buildLiveStatusReport(daemon.host, { pid: process.pid, startedAt });
    },
    async listTodos() {
      const todo = daemon.host.ctx.get(KIMINO_SERVICES.TODO);
      return todo ? await todo.list({ statuses: ['todo', 'doing'], limit: 15 }) : [];
    },
    async listTasks() {
      const workers = daemon.host.ctx.get(KIMINO_SERVICES.WORKERS);
      return workers ? await workers.listTasks() : [];
    },
    async setChattiness(tier) {
      await daemon.host.ctx.get(KIMINO_SERVICES.ATTENTION)?.setChattiness(tier);
    },
    async runDream() {
      const proactive = daemon.host.ctx.get(KIMINO_PROACTIVE_SERVICE);
      if (proactive) {
        const res = await proactive.triggerNightlyDream();
        if (res) return res;
      }
      const soul = daemon.host.ctx.get(KIMINO_SERVICES.SOUL);
      if (!soul) throw new Error('kimino.soul unavailable');
      return await soul.runNightlyDream();
    },
    async clearHistory() {
      daemon.host.ctx
        .get(KIMINO_BUTLER_SERVICE)
        ?.clearSessionHistory('cli', params.chatId);
    },
    async sendTurn(text) {
      const butler = daemon.host.ctx.get(KIMINO_BUTLER_SERVICE);
      if (!butler) {
        throw new Error('kimino.butler service unavailable');
      }
      const res = await butler.handleTurn({
        channel: 'cli',
        senderId: 'cli-local',
        chatId: params.chatId,
        text,
        deliverToChannel: false,
      });
      return {
        replyText: res.replyText,
        pixelStateBadge: res.pixelStateBadge,
        ...(res.emotionSticker ? { emotionSticker: res.emotionSticker } : {}),
        ...(res.resolvedStickerPath
          ? { resolvedStickerPath: res.resolvedStickerPath }
          : {}),
        toolNames: res.toolCallsExecuted.map((t) => t.name),
      };
    },
    async close() {
      await daemon.stop();
    },
  };
}

export interface RunKiminoChatOptions {
  config?: KiminoConfig;
  configOptions?: LoadKiminoConfigOptions;
  socketPath?: string;
  chatId?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  plugins?: KiminoDaemonPluginOverrides;
}

/**
 * Runs the interactive terminal `kimino chat` REPL with slash commands
 * (`/status`, `/todos`, `/tasks`, `/chattiness <0-3>`, `/dream`, `/clear`, `/exit`),
 * displaying live pixel avatar state badges and emotion sticker cues.
 */
export async function runKiminoChatRepl(options: RunKiminoChatOptions = {}): Promise<void> {
  const config =
    options.config ??
    loadKiminoConfig({
      allowMissingConfigFile: true,
      ...options.configOptions,
    });
  const displayName = config.soul.displayName?.trim() || 'Kimino';
  const controlPaths = resolveRuntimeControlPaths(
    config.paths.runtimeDir,
    options.configOptions?.homeDir,
  );
  const socketPath = options.socketPath ?? controlPaths.socketPath;
  const chatId = options.chatId ?? 'cli-local';
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  const writeLine = (line: string = ''): void => {
    output.write(`${line}\n`);
  };

  const ipcClient = new DaemonIpcClient({ socketPath, timeoutMs: 120_000 });
  const isDaemonOnline = await ipcClient.isOnline();

  const backend = isDaemonOnline
    ? createIpcChatBackend(ipcClient, chatId)
    : await createInProcessChatBackend({
        config,
        homeDir: options.configOptions?.homeDir,
        plugins: options.plugins,
        chatId,
      });

  try {
    const initialStatus = await backend.getStatus();
    writeLine('======================================================================');
    writeLine(
      `  ${initialStatus.soul.pixelBadge} 与 ${initialStatus.soul.displayName} (${initialStatus.soul.name}) 的终端对话 (${backend.mode === 'ipc' ? '已连接在线守护进程' : '本地直连模式'})`,
    );
    writeLine(
      '  快捷指令: /status | /todos | /tasks | /chattiness <0-3> | /dream | /clear | /exit',
    );
    writeLine('======================================================================');

    const rl = readline.createInterface({
      input,
      output,
      terminal: Boolean((output as NodeJS.WriteStream).isTTY && (input as NodeJS.ReadStream).isTTY),
      prompt: '你 > ',
    });

    const linesQueue: string[] = [];
    let rlClosed = false;
    let wakeNextLine: (() => void) | null = null;

    rl.on('line', (line) => {
      linesQueue.push(line);
      const wake = wakeNextLine;
      wakeNextLine = null;
      wake?.();
    });

    rl.on('close', () => {
      rlClosed = true;
      const wake = wakeNextLine;
      wakeNextLine = null;
      wake?.();
    });

    const nextLine = async (): Promise<string | null> => {
      if (linesQueue.length > 0) {
        return linesQueue.shift()!;
      }
      if (rlClosed) {
        return null;
      }
      rl.prompt();
      await new Promise<void>((resolve) => {
        wakeNextLine = resolve;
      });
      if (linesQueue.length > 0) {
        return linesQueue.shift()!;
      }
      return null;
    };

    try {
      while (true) {
        const raw = await nextLine();
        if (raw === null) {
          break;
        }
        const trimmed = raw.trim();
        if (!trimmed) {
          continue;
        }

        if (trimmed === '/exit' || trimmed === '/quit') {
          writeLine(
            `${formatSoulBadge('idle_gaze')} ${displayName}: 那 ${displayName} 先回去安静待命啦，随时叫我哦～✦`,
          );
          break;
        }

        if (trimmed === '/help') {
          writeLine('可用快捷指令：');
          writeLine(`  /status           查看 ${displayName} 实时像素状态、活泼度与待决票据`);
          writeLine('  /todos            查看当前待办清单');
          writeLine('  /tasks            查看外部编码代理 (agy/codex/cc) 任务');
          writeLine(`  /chattiness <0-3> 切换 ${displayName} 主动打扰活泼度档位`);
          writeLine('  /dream            立即执行一次 Nightly Dream 睡梦记忆整合');
          writeLine('  /clear            清空当前终端会话上下文');
          writeLine('  /exit             退出终端聊天');
          continue;
        }

        if (trimmed === '/status') {
          const st = await backend.getStatus();
          writeLine(
            `${st.soul.pixelBadge} 像素形态: ${st.soul.pixelState} | 活泼度: ${st.soul.chattinessLabel} | 待办: ${st.todos.openCount} | 活跃任务: ${st.workers.activeCount} | 待决审批: ${st.pendingApprovals.length}`,
          );
          continue;
        }

        if (trimmed === '/todos') {
          const todos = await backend.listTodos();
          if (todos.length === 0) {
            writeLine('📋 当前没有未完成的待办事项～');
          } else {
            writeLine(`📋 当前未完成待办 (${todos.length})：`);
            for (const item of todos) {
              writeLine(
                `  • [${item.priority}] (${item.status}) ${item.title}${item.dueAt ? ` — 截止 ${item.dueAt}` : ''} [${item.id}]`,
              );
            }
          }
          continue;
        }

        if (trimmed === '/tasks') {
          const tasks = await backend.listTasks();
          if (tasks.length === 0) {
            writeLine('🛠️ 当前没有外部编码代理任务记录。');
          } else {
            writeLine(`🛠️ 编码代理任务 (${tasks.length})：`);
            for (const t of tasks.slice(-10)) {
              writeLine(`  • [${t.id}] (${t.driver}) ${t.state} — ${t.title}`);
            }
          }
          continue;
        }

        if (trimmed.startsWith('/chattiness')) {
          const arg = trimmed.slice('/chattiness'.length).trim();
          const tierNum = Number.parseInt(arg, 10);
          if (!arg || !(CHATTINESS_TIERS as readonly number[]).includes(tierNum)) {
            writeLine('用法: /chattiness <0|1|2|3>');
            continue;
          }
          const tier = tierNum as ChattinessTier;
          await backend.setChattiness(tier);
          writeLine(`✅ ${displayName} 活泼度已切换至：${CHATTINESS_LABELS[tier]}`);
          continue;
        }

        if (trimmed === '/dream') {
          writeLine(`${formatSoulBadge('singing_sunglasses')} 正在执行 Nightly Dream 睡梦记忆整合...`);
          try {
            const dreamRes = await backend.runDream();
            writeLine(`🌙 睡梦小结: ${dreamRes.summary}`);
            writeLine(
              `   RELATIONSHIP.md 更新: ${dreamRes.updatedRelationship ? '已温和更新' : '保持原样'}`,
            );
          } catch (err) {
            writeLine(`❌ Nightly Dream 执行失败: ${err instanceof Error ? err.message : String(err)}`);
          }
          continue;
        }

        if (trimmed === '/clear') {
          await backend.clearHistory();
          writeLine('🧹 已清空当前终端会话短期上下文（长期记忆与 Vault 不受影响）。');
          continue;
        }

        try {
          const turn = await backend.sendTurn(trimmed);
          const badge = formatSoulBadge(turn.pixelStateBadge);
          writeLine(`${badge} ${displayName}: ${turn.replyText}`);
          if (turn.emotionSticker) {
            const pathHint = turn.resolvedStickerPath ? ` -> ${turn.resolvedStickerPath}` : '';
            writeLine(`  ↳ ✨ 触发表情贴纸: [${turn.emotionSticker}]${pathHint}`);
          }
          if (turn.toolNames && turn.toolNames.length > 0) {
            writeLine(`  ↳ 🔧 调用工具: ${turn.toolNames.join(', ')}`);
          }
        } catch (err) {
          writeLine(
            `${formatSoulBadge('protest_alert')} 对话请求失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      rl.close();
    }
  } finally {
    await backend.close();
  }
}
