import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AiPlugin, type AiPluginOptions } from '@kimino/ai';
import {
  FeishuChannelPlugin,
  type FeishuChannelPluginOptions,
} from '@kimino/channel-feishu';
import {
  QqOfficialChannelPlugin,
  type QqOfficialChannelPluginOptions,
} from '@kimino/channel-qq-official';
import {
  TelegramChannelPlugin,
  type TelegramChannelPluginOptions,
} from '@kimino/channel-telegram';
import {
  WeixinOfficialChannelPlugin,
  type WeixinOfficialChannelPluginOptions,
} from '@kimino/channel-weixin-official';
import {
  CHATTINESS_TIERS,
  KIMINO_SERVICES,
  KiminoHost,
  expandHomePath,
  loadKiminoConfig,
  type ApprovalDecision,
  type ChattinessTier,
  type JsonObject,
  type JsonValue,
  type KiminoConfig,
  type KiminoHostOptions,
  type LoadKiminoConfigOptions,
  type TaskStatus,
  type WorkerDelegateRequest,
  type WorkerTaskState,
} from '@kimino/core';
import {
  CaldavCalendarPlugin,
  type CaldavCalendarPluginOptions,
} from '@kimino/pim-cal-caldav';
import {
  ImapMailPlugin,
  type ImapMailPluginOptions,
} from '@kimino/pim-mail-imap';
import {
  KIMINO_BUTLER_SERVICE,
  KIMINO_PROACTIVE_SERVICE,
  SoulPlugin,
  type SoulPluginOptions,
} from '@kimino/soul';
import {
  LocalStoragePlugin,
  initializeVault,
  type LocalStoragePluginOptions,
} from '@kimino/storage-local';
import {
  AcgRadarPlugin,
  type AcgRadarPluginOptions,
} from '@kimino/sub-acg-radar';
import {
  BillingSubscriptionPlugin,
  type BillingPluginOptions,
} from '@kimino/sub-billing';
import {
  FeedsSubscriptionPlugin,
  type FeedsPluginOptions,
} from '@kimino/sub-feeds';
import {
  AgyWorkerDriverPlugin,
  type AgyWorkerDriverPluginOptions,
} from '@kimino/worker-driver-agy';
import {
  CcWorkerDriverPlugin,
  type CcWorkerDriverPluginOptions,
} from '@kimino/worker-driver-cc';
import {
  CodexWorkerDriverPlugin,
  type CodexWorkerDriverPluginOptions,
} from '@kimino/worker-driver-codex';
import {
  WorkerSupervisorPlugin,
  type WorkerSupervisorPluginOptions,
} from '@kimino/worker-supervisor';
import { initializeKiminoEnvironment } from './init.js';
import { DaemonIpcServer } from './ipc.js';
import { KiminoLogger, type KiminoLoggerOptions } from './logger.js';
import { buildLiveStatusReport } from './status.js';
import {
  loadPersistedAllowlist,
  normalizeChannelId,
  readPidFile,
  resolveRuntimeControlPaths,
  savePersistedAllowlistEntry,
  syncAllowlistToConfigYaml,
  type RuntimeControlPaths,
} from './utils.js';

export interface KiminoDaemonPluginOverrides {
  ai?: AiPluginOptions;
  storageLocal?: LocalStoragePluginOptions;
  soul?: SoulPluginOptions;
  mail?: ImapMailPluginOptions;
  calendar?: CaldavCalendarPluginOptions;
  workerSupervisor?: WorkerSupervisorPluginOptions;
  driverAgy?: AgyWorkerDriverPluginOptions;
  driverCodex?: CodexWorkerDriverPluginOptions;
  driverCc?: CcWorkerDriverPluginOptions;
  acgRadar?: AcgRadarPluginOptions;
  feeds?: FeedsPluginOptions;
  billing?: BillingPluginOptions;
  feishu?: FeishuChannelPluginOptions;
  telegram?: TelegramChannelPluginOptions;
  weixinOfficial?: WeixinOfficialChannelPluginOptions;
  qqOfficial?: QqOfficialChannelPluginOptions;
}

export interface CreateKiminoDaemonOptions {
  /** Direct `KiminoConfig` override (takes precedence over `configPath` / `configOptions`). */
  config?: KiminoConfig;
  /** Path to `config.yaml` (defaults to `~/.kimino/config.yaml`). */
  configPath?: string;
  /** Path to `.env` (defaults to `~/.kimino/.env`). */
  envPath?: string;
  /** Home directory override for `~` path expansion (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Additional options forwarded to `loadKiminoConfig`. */
  configOptions?: LoadKiminoConfigOptions;
  /** Additional options forwarded to `KiminoHost` (`approvalOptions`, `healthOptions`). */
  hostOptions?: Omit<KiminoHostOptions, 'config' | 'configOptions'>;
  /**
   * Automatically ensure runtime directories, `.env` (`0o600`), `config.yaml` (when using default/missing configPath),
   * and customizable Vault soul seeds before starting plugins (default: `true`).
   */
  autoInit?: boolean;
  /** Optional custom `templates/vault/soul` seed directory. */
  soulTemplatesDir?: string;
  /** Override Unix Domain Socket control endpoint path (defaults to `${runtimeDir}/daemon.sock`). */
  socketPath?: string;
  /** Override PID file path (defaults to `${runtimeDir}/daemon.pid`). */
  pidPath?: string;
  /** Logger options override (e.g. `consoleStream`, `maxBytes`). */
  loggerOptions?: Partial<Omit<KiminoLoggerOptions, 'logFilePath'>>;
  /** Install process `SIGINT` / `SIGTERM` graceful shutdown handlers while running (default: `false`, enabled by CLI `start`). */
  installSignalHandlers?: boolean;
  /** Optional plugin-specific configuration/mock transport overrides for all 16 core plugins. */
  plugins?: KiminoDaemonPluginOverrides;
}

/**
 *Canonical mounting order for all 16 core `kimino-agent` business plugins.
 */
export const KIMINO_CORE_PLUGIN_TOPOLOGY = [
  'ai',
  'storage-local',
  'soul',
  'pim-mail-imap',
  'pim-cal-caldav',
  'worker-supervisor',
  'worker-driver-agy',
  'worker-driver-codex',
  'worker-driver-cc',
  'sub-acg-radar',
  'sub-feeds',
  'sub-billing',
  'channel-feishu',
  'channel-telegram',
  'channel-weixin-official',
  'channel-qq-official',
] as const;

/**
 * `KiminoDaemon` — Full-system runtime assembler mounting all 16 `Cordis` business plugins
 * onto `KiminoHost`, managing structured log persistence, PID lifecycle, and the local
 * Unix Domain Socket (`daemon.sock`) control plane.
 */
export class KiminoDaemon {
  readonly host: KiminoHost;
  readonly config: KiminoConfig;
  readonly controlPaths: RuntimeControlPaths;
  readonly socketPath: string;
  readonly pidPath: string;
  readonly logger: KiminoLogger;

  private readonly options: CreateKiminoDaemonOptions;
  private readonly resolvedConfigFilePath?: string;
  private ipcServer: DaemonIpcServer | null = null;
  private startedAt: Date | null = null;
  private running = false;
  private stoppingPromise: Promise<void> | null = null;
  private signalHandlers: {
    onSigInt: () => void;
    onSigTerm: () => void;
  } | null = null;
  private eventDisposers: Array<() => void> = [];

  constructor(options: CreateKiminoDaemonOptions = {}) {
    this.options = options;
    const homeDir = options.homeDir ?? options.configOptions?.homeDir ?? os.homedir();

    const explicitConfigPath = options.configPath ?? options.configOptions?.configPath;
    const explicitEnvPath = options.envPath ?? options.configOptions?.envPath;

    // Auto-bootstrap default config/.env on first run when no in-memory configObject/rawYaml was supplied
    const isInMemoryConfig =
      options.config !== undefined ||
      options.configOptions?.configObject !== undefined ||
      options.configOptions?.rawYaml !== undefined;

    if (options.autoInit !== false && !isInMemoryConfig) {
      const targetCfgPath = explicitConfigPath
        ? path.resolve(expandHomePath(explicitConfigPath, homeDir))
        : path.resolve(expandHomePath('~/.kimino/config.yaml', homeDir));
      const inferredRuntimeDir = explicitConfigPath
        ? path.dirname(targetCfgPath)
        : path.resolve(expandHomePath('~/.kimino', homeDir));
      const targetEnvPath = explicitEnvPath
        ? path.resolve(expandHomePath(explicitEnvPath, homeDir))
        : path.join(inferredRuntimeDir, '.env');

      if (!fs.existsSync(targetCfgPath) || !fs.existsSync(targetEnvPath)) {
        initializeKiminoEnvironment({
          homeDir,
          runtimeDir: inferredRuntimeDir,
          configPath: targetCfgPath,
          envPath: targetEnvPath,
          ...(options.soulTemplatesDir ? { soulTemplatesDir: options.soulTemplatesDir } : {}),
        });
      }
      this.resolvedConfigFilePath = targetCfgPath;
    } else if (explicitConfigPath) {
      this.resolvedConfigFilePath = path.resolve(expandHomePath(explicitConfigPath, homeDir));
    }

    const loadedConfig =
      options.config ??
      loadKiminoConfig({
        allowMissingConfigFile: true,
        homeDir,
        ...(explicitConfigPath ? { configPath: explicitConfigPath } : {}),
        ...(explicitEnvPath ? { envPath: explicitEnvPath } : {}),
        ...options.configOptions,
      });

    this.config = loadedConfig;
    this.controlPaths = resolveRuntimeControlPaths(this.config.paths.runtimeDir, homeDir);
    this.socketPath = options.socketPath
      ? path.resolve(options.socketPath)
      : this.controlPaths.socketPath;
    this.pidPath = options.pidPath
      ? path.resolve(options.pidPath)
      : this.controlPaths.pidPath;

    if (options.autoInit !== false) {
      initializeVault({
        vaultDir: this.config.paths.vaultDir,
        runtimePaths: this.config.paths,
        ...(options.soulTemplatesDir ? { soulTemplatesDir: options.soulTemplatesDir } : {}),
      });
      const envCandidate = explicitEnvPath
        ? path.resolve(expandHomePath(explicitEnvPath, homeDir))
        : path.join(this.controlPaths.runtimeDir, '.env');
      if (!fs.existsSync(envCandidate)) {
        fs.mkdirSync(path.dirname(envCandidate), { recursive: true, mode: 0o700 });
        fs.writeFileSync(envCandidate, '# kimino-agent secrets (.env)\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
        try {
          fs.chmodSync(envCandidate, 0o600);
        } catch {
          // Ignore chmod error on restricted filesystems
        }
      }
    }

    this.logger = new KiminoLogger({
      logFilePath: this.controlPaths.logFilePath,
      level: this.config.logLevel,
      ...options.loggerOptions,
    });

    this.host = new KiminoHost({
      config: this.config,
      ...options.hostOptions,
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    this.logger.info('daemon', 'Starting KiminoDaemon', {
      pid: process.pid,
      runtimeDir: this.config.paths.runtimeDir,
      vaultDir: this.config.paths.vaultDir,
    });

    try {
      await this.host.start();
      this.hydratePersistedAllowlist();
      this.attachHostEventLogging();

      await this.mountAllCorePlugins();

      this.ipcServer = new DaemonIpcServer({
        socketPath: this.socketPath,
        onRequest: (method, params) => this.handleIpcRequest(method, params),
        onError: (err) => {
          this.logger.error('ipc', 'Daemon IPC server error', {
            error: err instanceof Error ? err.message : String(err),
          });
        },
      });
      await this.ipcServer.start();

      this.writePidFile();
      this.startedAt = new Date();
      this.running = true;

      if (this.options.installSignalHandlers) {
        this.installProcessSignals();
      }

      this.logger.info('daemon', 'KiminoDaemon ready with all 16 core plugins mounted', {
        pid: process.pid,
        socketPath: this.socketPath,
        pluginsMounted: KIMINO_CORE_PLUGIN_TOPOLOGY.length,
      });
    } catch (error) {
      this.logger.error('daemon', 'Failed to start KiminoDaemon; rolling back resources', {
        error: error instanceof Error ? error.message : String(error),
      });
      await this.cleanupInternal().catch(() => undefined);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    this.stoppingPromise = this.cleanupInternal().finally(() => {
      this.stoppingPromise = null;
    });
    return this.stoppingPromise;
  }

  /**
   * Approves a 6-digit IM pairing code on the live channel registry and persists
   * the newly paired `senderId` into `sessions/paired-allowlist.json` (and `config.yaml` if present).
   */
  approvePairingCode(
    rawChannel: string,
    code: string,
  ): { approved: boolean; channel: string; senderId?: string } {
    const channel = normalizeChannelId(rawChannel);
    const resolved = this.host.channels.approvePairingCode(channel, code);
    if (!resolved) {
      return { approved: false, channel };
    }

    savePersistedAllowlistEntry(
      this.controlPaths.allowlistFilePath,
      channel,
      resolved.senderId,
    );
    syncAllowlistToConfigYaml(this.resolvedConfigFilePath, channel, resolved.senderId);

    this.logger.info('pairing', 'Approved IM pairing challenge', {
      channel,
      senderId: resolved.senderId,
    });

    return {
      approved: true,
      channel,
      senderId: resolved.senderId,
    };
  }

  private async mountAllCorePlugins(): Promise<void> {
    const p = this.options.plugins ?? {};
    const homeDir = this.options.homeDir ?? this.options.configOptions?.homeDir;

    // 1. AI Provider Router, Embedding & Speech (`@kimino/ai`)
    await this.host.registerPlugin(AiPlugin, p.ai ?? {}, {
      pluginId: 'ai',
      isolateErrors: false,
    });

    // 2. Local Dual-Mode Markdown Vault + SQLite WAL/FTS5/sqlite-vec (`@kimino/storage-local`)
    await this.host.registerPlugin(
      LocalStoragePlugin,
      {
        ...(this.options.soulTemplatesDir
          ? { soulTemplatesDir: this.options.soulTemplatesDir }
          : {}),
        ...p.storageLocal,
      },
      {
        pluginId: 'storage-local',
        isolateErrors: false,
      },
    );

    // 3. Customizable Soul, AttentionGate, ButlerLoop & ProactiveEngine (`@kimino/soul`)
    await this.host.registerPlugin(
      SoulPlugin,
      {
        ...(homeDir ? { homeDir } : {}),
        ...(this.options.soulTemplatesDir
          ? { soulTemplatesDir: this.options.soulTemplatesDir }
          : {}),
        ...p.soul,
      },
      {
        pluginId: 'soul',
        isolateErrors: false,
      },
    );

    // 4 & 5. PIM Sync Plugins (`@kimino/pim-mail-imap` & `@kimino/pim-cal-caldav`)
    await this.host.registerPlugin(ImapMailPlugin, p.mail ?? {}, {
      pluginId: 'pim-mail-imap',
    });
    await this.host.registerPlugin(CaldavCalendarPlugin, p.calendar ?? {}, {
      pluginId: 'pim-cal-caldav',
    });

    // 6..9. External Heavy Coding Agent Plane (`@kimino/worker-supervisor` + `agy` / `codex` / `cc` drivers)
    await this.host.registerPlugin(
      WorkerSupervisorPlugin,
      {
        ...(homeDir ? { homeDir } : {}),
        ...p.workerSupervisor,
      },
      {
        pluginId: 'worker-supervisor',
      },
    );
    await this.host.registerPlugin(AgyWorkerDriverPlugin, p.driverAgy ?? {}, {
      pluginId: 'worker-driver-agy',
    });
    await this.host.registerPlugin(CodexWorkerDriverPlugin, p.driverCodex ?? {}, {
      pluginId: 'worker-driver-codex',
    });
    await this.host.registerPlugin(
      CcWorkerDriverPlugin,
      {
        ...(homeDir ? { homeDir } : {}),
        ...p.driverCc,
      },
      {
        pluginId: 'worker-driver-cc',
      },
    );

    // 10..12. Subscription Intelligence Plugins (`acg-radar`, `feeds`, `billing`)
    await this.host.registerPlugin(AcgRadarPlugin, p.acgRadar ?? {}, {
      pluginId: 'sub-acg-radar',
    });
    await this.host.registerPlugin(FeedsSubscriptionPlugin, p.feeds ?? {}, {
      pluginId: 'sub-feeds',
    });
    await this.host.registerPlugin(BillingSubscriptionPlugin, p.billing ?? {}, {
      pluginId: 'sub-billing',
    });

    // 13..16. Official Omni-Channel IM Gateways (`feishu`, `telegram`, `weixin-official`, `qq-official`)
    // Coordinated pass-through defaults:
    // - `pairingMode: 'passthrough'` lets `ButlerLoopService` uniformly issue single pairing challenges
    //   (`[>< 叉手指抗议]`) on `'kimino/inbound-message'` with zero duplicate prompts, while STILL strictly
    //   enforcing allowlist checks on interactive card / inline-keyboard button callbacks!
    // - `interceptNumericApproval: false` on WeChat/QQ lets `ButlerLoopService` uniformly resolve `1`/`2`/`3`
    //   approvals once, emit the Soul's persona confirmation reply, update `AttentionGate` & daily memory,
    //   and never feed `"1"` as casual chatter to the LLM.
    await this.host.registerPlugin(
      FeishuChannelPlugin,
      {
        pairingMode: 'passthrough',
        ...p.feishu,
      },
      {
        pluginId: 'channel-feishu',
      },
    );
    await this.host.registerPlugin(
      TelegramChannelPlugin,
      {
        pairingMode: 'passthrough',
        ...p.telegram,
      },
      {
        pluginId: 'channel-telegram',
      },
    );
    await this.host.registerPlugin(
      WeixinOfficialChannelPlugin,
      {
        pairingMode: 'passthrough',
        interceptNumericApproval: false,
        ...p.weixinOfficial,
      },
      {
        pluginId: 'channel-weixin-official',
      },
    );
    await this.host.registerPlugin(
      QqOfficialChannelPlugin,
      {
        pairingMode: 'passthrough',
        interceptNumericApproval: false,
        ...p.qqOfficial,
      },
      {
        pluginId: 'channel-qq-official',
      },
    );
  }

  private hydratePersistedAllowlist(): void {
    const persisted = loadPersistedAllowlist(this.controlPaths.allowlistFilePath);
    for (const [rawChannel, senderIds] of Object.entries(persisted)) {
      if (!senderIds) continue;
      const channel = normalizeChannelId(rawChannel);
      for (const senderId of senderIds) {
        this.host.channels.allowSender(channel, senderId);
      }
    }
  }

  private attachHostEventLogging(): void {
    this.disposeEventLogging();

    this.eventDisposers.push(
      this.host.ctx.on('kimino/health-changed', (record) => {
        const level =
          record.state === 'degraded'
            ? 'warn'
            : record.state === 'reconnecting'
              ? 'info'
              : 'debug';
        this.logger.write(level, 'health', `${record.pluginId} -> ${record.state}`, {
          ...(record.message ? { message: record.message } : {}),
          ...(record.lastError ? { lastError: record.lastError } : {}),
        });
      }),
    );

    this.eventDisposers.push(
      this.host.ctx.on('kimino/inbound-message', (msg) => {
        this.logger.info('inbound', `Message on ${msg.channel} from ${msg.senderId}`, {
          messageId: msg.id,
          chatId: msg.chatId,
          length: msg.text.length,
        });
      }),
    );

    this.eventDisposers.push(
      this.host.ctx.on('kimino/approval-created', (ticket) => {
        this.logger.info('approval', `Ticket created: ${ticket.actionType}`, {
          token: ticket.token,
          summary: ticket.summary,
        });
      }),
    );

    this.eventDisposers.push(
      this.host.ctx.on('kimino/approval-resolved', (ticket) => {
        this.logger.info('approval', `Ticket resolved: ${ticket.status}`, {
          token: ticket.token,
          actionType: ticket.actionType,
          option: ticket.selectedOptionKey,
          byChannel: ticket.resolvedByChannel,
        });
      }),
    );

    this.eventDisposers.push(
      this.host.ctx.on('kimino/worker-progress', (ev) => {
        if (ev.type === 'thought_delta') return;
        this.logger.info('worker', `Worker event ${ev.type} for ${ev.taskId}`, {
          driver: ev.driver,
          type: ev.type,
        });
      }),
    );
  }

  private disposeEventLogging(): void {
    const disposers = this.eventDisposers.splice(0, this.eventDisposers.length);
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore
      }
    }
  }

  private async handleIpcRequest(method: string, params: JsonObject): Promise<JsonValue> {
    switch (method) {
      case 'ping': {
        const startedAt = this.startedAt ?? new Date();
        return {
          pid: process.pid,
          startedAt: startedAt.toISOString(),
          uptimeMs: Math.max(0, Date.now() - startedAt.getTime()),
        };
      }

      case 'status': {
        const report = await buildLiveStatusReport(this.host, {
          pid: process.pid,
          startedAt: this.startedAt ?? new Date(),
        });
        return JSON.parse(JSON.stringify(report)) as JsonValue;
      }

      case 'approvePairingCode': {
        const channel = typeof params.channel === 'string' ? params.channel : '';
        const code = typeof params.code === 'string' ? params.code : '';
        if (!channel || !code) {
          throw new Error('approvePairingCode requires "channel" and "code"');
        }
        return this.approvePairingCode(channel, code);
      }

      case 'resolveTicket': {
        const token = typeof params.token === 'string' ? params.token.trim() : '';
        const decisionRaw = typeof params.decision === 'string' ? params.decision : '';
        const selectedOptionKey =
          typeof params.selectedOptionKey === 'string'
            ? params.selectedOptionKey
            : undefined;
        const note = typeof params.note === 'string' ? params.note : undefined;
        if (!token) {
          throw new Error('resolveTicket requires "token"');
        }
        const decision: ApprovalDecision | undefined =
          decisionRaw === 'approve' || decisionRaw === 'reject'
            ? decisionRaw
            : undefined;
        if (!decision && !selectedOptionKey) {
          throw new Error('resolveTicket requires decision ("approve" | "reject") or selectedOptionKey');
        }
        const existingTicket = this.host.approval.getTicket(token);
        const resolved = this.host.approval.resolveByCallback({
          token,
          ...(decision ? { decision } : {}),
          ...(selectedOptionKey ? { selectedOptionKey } : {}),
          channel: 'cli',
          senderId: existingTicket?.boundSenderId ?? 'cli-local',
          ...(note ? { note } : {}),
        });
        return JSON.parse(JSON.stringify(resolved)) as JsonValue;
      }

      case 'dream': {
        const targetDate =
          typeof params.targetDate === 'string' && params.targetDate.trim()
            ? params.targetDate.trim()
            : undefined;
        const proactive = this.host.ctx.get(KIMINO_PROACTIVE_SERVICE);
        if (proactive) {
          const res = await proactive.triggerNightlyDream(targetDate);
          if (!res) {
            throw new Error('Nightly Dream execution failed (check kimino logs)');
          }
          return res;
        }
        const soul = this.host.ctx.get(KIMINO_SERVICES.SOUL);
        if (!soul) {
          throw new Error('kimino.soul service is not available');
        }
        return await soul.runNightlyDream(targetDate);
      }

      case 'chatTurn': {
        const text = typeof params.text === 'string' ? params.text : '';
        const chatId =
          typeof params.chatId === 'string' && params.chatId.trim()
            ? params.chatId.trim()
            : 'cli-local';
        const butler = this.host.ctx.get(KIMINO_BUTLER_SERVICE);
        if (!butler) {
          throw new Error('kimino.butler service is not available');
        }
        const turnResult = await butler.handleTurn({
          channel: 'cli',
          senderId: 'cli-local',
          chatId,
          text,
          deliverToChannel: false,
        });
        return JSON.parse(
          JSON.stringify({
            kind: turnResult.kind,
            replyText: turnResult.replyText,
            pixelStateBadge: turnResult.pixelStateBadge,
            ...(turnResult.emotionSticker
              ? { emotionSticker: turnResult.emotionSticker }
              : {}),
            ...(turnResult.resolvedStickerPath
              ? { resolvedStickerPath: turnResult.resolvedStickerPath }
              : {}),
            toolCallsCount: turnResult.toolCallsExecuted.length,
            toolNames: turnResult.toolCallsExecuted.map((t) => t.name),
          }),
        ) as JsonValue;
      }

      case 'clearChatHistory': {
        const chatId =
          typeof params.chatId === 'string' && params.chatId.trim()
            ? params.chatId.trim()
            : 'cli-local';
        this.host.ctx.get(KIMINO_BUTLER_SERVICE)?.clearSessionHistory('cli', chatId);
        return { cleared: true, chatId };
      }

      case 'setChattiness': {
        const tier = Number(params.tier);
        if (!(CHATTINESS_TIERS as readonly number[]).includes(tier)) {
          throw new Error('Invalid chattiness tier (expected 0, 1, 2, or 3)');
        }
        const attention = this.host.ctx.get(KIMINO_SERVICES.ATTENTION);
        if (!attention) {
          throw new Error('kimino.attention service is not available');
        }
        await attention.setChattiness(tier as ChattinessTier);
        return { chattiness: tier };
      }

      case 'todos.list': {
        const todoSvc = this.host.ctx.get(KIMINO_SERVICES.TODO);
        if (!todoSvc) {
          return [];
        }
        const statuses = Array.isArray(params.statuses)
          ? (params.statuses.filter((s): s is TaskStatus => typeof s === 'string') as TaskStatus[])
          : undefined;
        const limit = typeof params.limit === 'number' ? params.limit : 20;
        const list = await todoSvc.list({
          ...(statuses && statuses.length > 0 ? { statuses } : {}),
          limit,
        });
        return JSON.parse(JSON.stringify(list)) as JsonValue;
      }

      case 'tasks.list': {
        const workers = this.requireWorkers();
        const states = Array.isArray(params.states)
          ? (params.states.filter((s): s is WorkerTaskState => typeof s === 'string') as WorkerTaskState[])
          : undefined;
        const projectId =
          typeof params.projectId === 'string' ? params.projectId : undefined;
        const tasks = await workers.listTasks({
          ...(states && states.length > 0 ? { states } : {}),
          ...(projectId ? { projectId } : {}),
        });
        return JSON.parse(JSON.stringify(tasks)) as JsonValue;
      }

      case 'tasks.show': {
        const workers = this.requireWorkers();
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        if (!taskId) {
          throw new Error('tasks.show requires "taskId"');
        }
        const task = await workers.getTask(taskId);
        return task ? (JSON.parse(JSON.stringify(task)) as JsonValue) : null;
      }

      case 'tasks.delegate': {
        const workers = this.requireWorkers();
        const req = params as unknown as WorkerDelegateRequest;
        const snap = await workers.delegateTask(req);
        return JSON.parse(JSON.stringify(snap)) as JsonValue;
      }

      case 'tasks.planDecision': {
        const workers = this.requireWorkers();
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        const decision = params.decision as 'approve' | 'revise' | 'cancel';
        if (!taskId || !decision) {
          throw new Error('tasks.planDecision requires "taskId" and "decision"');
        }
        const snap = await workers.submitPlanDecision({
          taskId,
          decision,
          ...(typeof params.feedback === 'string' ? { feedback: params.feedback } : {}),
          ...(typeof params.approvalToken === 'string'
            ? { approvalToken: params.approvalToken }
            : {}),
        });
        return JSON.parse(JSON.stringify(snap)) as JsonValue;
      }

      case 'tasks.merge': {
        const workers = this.requireWorkers();
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        if (!taskId) {
          throw new Error('tasks.merge requires "taskId"');
        }
        const snap = await workers.getTask(taskId);
        if (!snap) {
          throw new Error(`Worker task not found: ${taskId}`);
        }

        // Resolve or mint an authenticated local CLI `worker_merge` approval ticket (`AGENTS.md` §6.1)
        let approvalToken =
          typeof params.approvalToken === 'string' && params.approvalToken.trim()
            ? params.approvalToken.trim()
            : snap.pendingApprovalToken ?? undefined;

        if (approvalToken) {
          const existing = this.host.approval.getTicket(approvalToken);
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: approvalToken,
              selectedOptionKey: 'merge',
              decision: 'approve',
              channel: 'cli',
              senderId: existing.boundSenderId ?? 'cli-local',
            });
          }
        } else {
          const cliTicket = this.host.approval.createTicket({
            actionType: 'worker_merge',
            summary: `CLI manual merge for task ${taskId} (${snap.title})`,
            payload: { taskId },
            boundChannel: 'cli',
            boundSenderId: 'cli-local',
          });
          this.host.approval.resolveByCallback({
            token: cliTicket.token,
            selectedOptionKey: 'merge',
            decision: 'approve',
            channel: 'cli',
            senderId: 'cli-local',
          });
          approvalToken = cliTicket.token;
        }

        const merged = await workers.mergeWorktree({
          taskId,
          approvalToken,
        });
        return JSON.parse(JSON.stringify(merged)) as JsonValue;
      }

      case 'tasks.keep': {
        const workers = this.requireWorkers();
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        if (!taskId) {
          throw new Error('tasks.keep requires "taskId"');
        }
        const snap = await workers.getTask(taskId);
        if (!snap) {
          throw new Error(`Worker task not found: ${taskId}`);
        }
        if (snap.pendingApprovalToken) {
          const existing = this.host.approval.getTicket(snap.pendingApprovalToken);
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: existing.token,
              selectedOptionKey: 'keep_branch',
              decision: 'approve',
              channel: 'cli',
              senderId: existing.boundSenderId ?? 'cli-local',
            });
            if (existing.actionType === 'worker_merge') {
              this.host.approval.consumeApprovedTicket(existing.token, 'worker_merge');
            }
          }
        }
        const kept = await workers.keepWorktreeBranch(taskId);
        return JSON.parse(JSON.stringify(kept)) as JsonValue;
      }

      case 'tasks.discard': {
        const workers = this.requireWorkers();
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        if (!taskId) {
          throw new Error('tasks.discard requires "taskId"');
        }
        const snap = await workers.getTask(taskId);
        if (snap?.pendingApprovalToken) {
          const existing = this.host.approval.getTicket(snap.pendingApprovalToken);
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: existing.token,
              selectedOptionKey: 'cancel',
              decision: 'reject',
              channel: 'cli',
              senderId: existing.boundSenderId ?? 'cli-local',
            });
          }
        }
        const discarded = await workers.discardWorktree(taskId);
        return JSON.parse(JSON.stringify(discarded)) as JsonValue;
      }

      case 'stop': {
        this.logger.info('daemon', 'Received graceful stop command over IPC');
        setImmediate(() => {
          void this.stop();
        });
        return { stopping: true, pid: process.pid };
      }

      default:
        throw new Error(`Unknown IPC method: "${method}"`);
    }
  }

  private requireWorkers() {
    const workers = this.host.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workers) {
      throw new Error('kimino.workers service is not currently active');
    }
    return workers;
  }

  private writePidFile(): void {
    fs.mkdirSync(path.dirname(this.pidPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.pidPath, `${process.pid}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  private removePidFileIfOwned(): void {
    try {
      const recorded = readPidFile(this.pidPath);
      if (recorded === process.pid || recorded === null) {
        if (fs.existsSync(this.pidPath)) {
          fs.rmSync(this.pidPath, { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private installProcessSignals(): void {
    if (this.signalHandlers) {
      return;
    }
    const onSigInt = (): void => {
      this.logger.info('daemon', 'Received SIGINT; shutting down gracefully');
      void this.stop();
    };
    const onSigTerm = (): void => {
      this.logger.info('daemon', 'Received SIGTERM; shutting down gracefully');
      void this.stop();
    };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    this.signalHandlers = { onSigInt, onSigTerm };
  }

  private removeProcessSignals(): void {
    if (!this.signalHandlers) {
      return;
    }
    process.off('SIGINT', this.signalHandlers.onSigInt);
    process.off('SIGTERM', this.signalHandlers.onSigTerm);
    this.signalHandlers = null;
  }

  private async cleanupInternal(): Promise<void> {
    this.running = false;
    this.removeProcessSignals();
    this.disposeEventLogging();

    if (this.ipcServer) {
      const srv = this.ipcServer;
      this.ipcServer = null;
      await srv.close();
    } else if (fs.existsSync(this.socketPath)) {
      try {
        fs.rmSync(this.socketPath, { force: true });
      } catch {
        // Ignore
      }
    }

    await this.host.stop();
    this.removePidFileIfOwned();

    this.logger.info('daemon', 'KiminoDaemon stopped cleanly');
    this.logger.close();
    this.startedAt = null;
  }
}

/**
 * Creates (and optionally starts) a full-system `KiminoDaemon` instance.
 */
export function createKiminoDaemon(options: CreateKiminoDaemonOptions = {}): KiminoDaemon {
  return new KiminoDaemon(options);
}
