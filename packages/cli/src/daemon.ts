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
  ApprovalRequiredError,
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
  KIMINO_WEBUI_SERVICE,
  WebUiPlugin,
  type WebUiPluginOptions,
  type WebUiService,
} from '@kimino/plugin-webui';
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
import {
  defaultBinaryProbeRunner,
  runKiminoDoctor,
  type BinaryProbeRunner,
} from './doctor.js';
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
  webui?: WebUiPluginOptions;
}

export type ReloadableImChannelId =
  | 'feishu'
  | 'telegram'
  | 'weixin-official'
  | 'qq-official';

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
  /** Optional custom binary probe runner forwarded to WebUI's live `kimino doctor` diagnostics endpoint. */
  doctorBinaryRunner?: BinaryProbeRunner;
  /** Optional plugin-specific configuration/mock transport overrides for all 17 core plugins. */
  plugins?: KiminoDaemonPluginOverrides;
}

/**
 * Canonical mounting order for all 17 core `kimino-agent` business plugins.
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
  'plugin-webui',
] as const;

const RELOADABLE_IM_CHANNELS: readonly ReloadableImChannelId[] = [
  'feishu',
  'telegram',
  'weixin-official',
  'qq-official',
];

const CHANNEL_PLUGIN_IDS: Readonly<Record<ReloadableImChannelId, string>> = {
  feishu: 'channel-feishu',
  telegram: 'channel-telegram',
  'weixin-official': 'channel-weixin-official',
  'qq-official': 'channel-qq-official',
};

/**
 * `KiminoDaemon` — Full-system runtime assembler mounting all 17 `Cordis` business plugins
 * onto `KiminoHost`, managing structured log persistence, PID lifecycle, local Web Console,
 * and the local IPC (`daemon.sock` / Named Pipe) control plane.
 */
export class KiminoDaemon {
  readonly host: KiminoHost;
  readonly controlPaths: RuntimeControlPaths;
  readonly socketPath: string;
  readonly pidPath: string;
  readonly logger: KiminoLogger;

  private readonly options: CreateKiminoDaemonOptions;
  private readonly resolvedConfigFilePath?: string;
  private readonly resolvedEnvFilePath?: string;
  private ipcServer: DaemonIpcServer | null = null;
  private startedAt: Date | null = null;
  private running = false;
  private stoppingPromise: Promise<void> | null = null;
  private stopWaiters: Array<() => void> = [];
  private signalHandlers: {
    onSigInt: () => void;
    onSigTerm: () => void;
  } | null = null;
  private eventDisposers: Array<() => void> = [];
  private readonly channelConfigSignatures = new Map<ReloadableImChannelId, string>();
  private channelReloadChain: Promise<string[]> = Promise.resolve([]);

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
      const defaultCfgPath = path.resolve(expandHomePath('~/.kimino/config.yaml', homeDir));
      const targetCfgPath = explicitConfigPath
        ? path.resolve(expandHomePath(explicitConfigPath, homeDir))
        : defaultCfgPath;
      const isCustomCfgLocation = Boolean(explicitConfigPath) && targetCfgPath !== defaultCfgPath;
      const inferredRuntimeDir = isCustomCfgLocation
        ? path.dirname(targetCfgPath)
        : path.resolve(expandHomePath('~/.kimino', homeDir));
      const targetEnvPath = explicitEnvPath
        ? path.resolve(expandHomePath(explicitEnvPath, homeDir))
        : path.join(inferredRuntimeDir, '.env');

      if (!fs.existsSync(targetCfgPath) || !fs.existsSync(targetEnvPath)) {
        initializeKiminoEnvironment({
          homeDir,
          ...(isCustomCfgLocation ? { runtimeDir: inferredRuntimeDir } : {}),
          configPath: targetCfgPath,
          envPath: targetEnvPath,
          ...(options.soulTemplatesDir ? { soulTemplatesDir: options.soulTemplatesDir } : {}),
        });
      }
      this.resolvedConfigFilePath = targetCfgPath;
      this.resolvedEnvFilePath = targetEnvPath;
    } else {
      if (explicitConfigPath) {
        this.resolvedConfigFilePath = path.resolve(expandHomePath(explicitConfigPath, homeDir));
      }
      if (explicitEnvPath) {
        this.resolvedEnvFilePath = path.resolve(expandHomePath(explicitEnvPath, homeDir));
      }
    }

    const effectiveLoadOptions: LoadKiminoConfigOptions = {
      allowMissingConfigFile: true,
      homeDir,
      ...options.configOptions,
      ...(this.resolvedConfigFilePath
        ? { configPath: this.resolvedConfigFilePath }
        : explicitConfigPath
          ? { configPath: explicitConfigPath }
          : {}),
      ...(this.resolvedEnvFilePath
        ? { envPath: this.resolvedEnvFilePath }
        : explicitEnvPath
          ? { envPath: explicitEnvPath }
          : {}),
    };

    this.host = new KiminoHost({
      ...(options.config ? { config: options.config } : {}),
      configOptions: effectiveLoadOptions,
      ...options.hostOptions,
    });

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
      const envCandidate =
        this.resolvedEnvFilePath ??
        (explicitEnvPath
          ? path.resolve(expandHomePath(explicitEnvPath, homeDir))
          : path.join(this.controlPaths.runtimeDir, '.env'));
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
  }

  get config(): KiminoConfig {
    return this.host.config;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Returns the live local HTTP URL of the mounted `@kimino/plugin-webui` console
   * (e.g. `"http://127.0.0.1:3210"`), or `null` when WebUI is disabled or stopped.
   */
  getWebUiUrl(): string | null {
    const webui = (
      this.host.ctx as unknown as { get(k: string): WebUiService | undefined }
    ).get(KIMINO_WEBUI_SERVICE);
    if (!webui || !webui.isRunning()) {
      return null;
    }
    return webui.getBaseUrl();
  }

  /**
   * Resolves cleanly as soon as the daemon finishes stopping (with zero polling timers).
   */
  waitForStop(): Promise<void> {
    if (!this.running && !this.stoppingPromise) {
      return Promise.resolve();
    }
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve);
    });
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
      this.installPersistedAllowlistProvider();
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

      const webUiUrl = this.getWebUiUrl();
      this.logger.info('daemon', 'KiminoDaemon ready with all 17 core plugins mounted', {
        pid: process.pid,
        socketPath: this.socketPath,
        pluginsMounted: KIMINO_CORE_PLUGIN_TOPOLOGY.length,
        ...(webUiUrl ? { webUiUrl } : {}),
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

  /**
   * Gracefully hot-reloads IM channel plugins (`channel-feishu`, `channel-telegram`,
   * `channel-weixin-official`, `channel-qq-official`) without restarting `KiminoDaemon`.
   * When `targetChannels` is omitted, only channels whose connection configuration changed
   * since last mount are unloaded and re-mounted.
   */
  reloadChannels(targetChannels?: readonly ReloadableImChannelId[]): Promise<string[]> {
    const run = this.channelReloadChain.then(async () => {
      if (!this.running || this.stoppingPromise) {
        return [];
      }

      const cfg = this.host.config;
      const candidates: ReloadableImChannelId[] = targetChannels
        ? [...targetChannels]
        : RELOADABLE_IM_CHANNELS.filter(
            (ch) =>
              this.computeChannelSignature(ch, cfg) !== this.channelConfigSignatures.get(ch),
          );

      if (candidates.length === 0) {
        return [];
      }

      const reloadedPluginIds: string[] = [];
      for (const ch of candidates) {
        if (!this.running || this.stoppingPromise) {
          break;
        }
        const pluginId = CHANNEL_PLUGIN_IDS[ch];
        await this.host.unloadPlugin(pluginId);
        await this.mountSingleChannelPlugin(ch);
        reloadedPluginIds.push(pluginId);
        this.logger.info('channels', `Hot-reloaded IM channel plugin: ${pluginId}`, {
          channelId: ch,
          pluginId,
        });
      }

      this.hydratePersistedAllowlist();
      return reloadedPluginIds;
    });

    this.channelReloadChain = run.catch(() => []);
    return run;
  }

  private computeChannelSignature(
    channelId: ReloadableImChannelId,
    cfg: KiminoConfig,
  ): string {
    switch (channelId) {
      case 'feishu':
        return JSON.stringify({
          enabled: cfg.channels.feishu.enabled,
          appId: cfg.channels.feishu.appId,
          appSecret: cfg.channels.feishu.appSecret,
          streamingCards: cfg.channels.feishu.streamingCards,
        });
      case 'telegram':
        return JSON.stringify({
          enabled: cfg.channels.telegram.enabled,
          botToken: cfg.channels.telegram.botToken,
          proxyUrl: cfg.channels.telegram.proxyUrl,
        });
      case 'weixin-official':
        return JSON.stringify({
          enabled: cfg.channels.weixinOfficial.enabled,
          sessionFile: cfg.channels.weixinOfficial.sessionFile,
          pollTimeoutMs: cfg.channels.weixinOfficial.pollTimeoutMs,
        });
      case 'qq-official':
        return JSON.stringify({
          enabled: cfg.channels.qqOfficial.enabled,
          appId: cfg.channels.qqOfficial.appId,
          clientSecret: cfg.channels.qqOfficial.clientSecret,
          sandbox: cfg.channels.qqOfficial.sandbox,
        });
    }
  }

  private async mountSingleChannelPlugin(channelId: ReloadableImChannelId): Promise<void> {
    const p = this.options.plugins ?? {};
    switch (channelId) {
      case 'feishu':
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
        break;
      case 'telegram':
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
        break;
      case 'weixin-official':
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
        break;
      case 'qq-official':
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
        break;
    }
    this.channelConfigSignatures.set(
      channelId,
      this.computeChannelSignature(channelId, this.host.config),
    );
  }

  private async mountAllCorePlugins(): Promise<void> {
    const p = this.options.plugins ?? {};
    const homeDir = this.options.homeDir ?? this.options.configOptions?.homeDir;
    const sharedEnv = this.options.configOptions?.env;

    // 1. AI Provider Router, Embedding & Speech (`@kimino/ai`)
    await this.host.registerPlugin(
      AiPlugin,
      {
        ...(sharedEnv ? { env: sharedEnv } : {}),
        ...p.ai,
      },
      {
        pluginId: 'ai',
        isolateErrors: false,
      },
    );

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
    for (const ch of RELOADABLE_IM_CHANNELS) {
      await this.mountSingleChannelPlugin(ch);
    }

    // 17. Local Visual Web Console (`@kimino/plugin-webui`)
    const baseBinaryRunner = this.options.doctorBinaryRunner ?? defaultBinaryProbeRunner;
    const binaryProbeCache = new Map<
      string,
      { expiresAt: number; result: Awaited<ReturnType<BinaryProbeRunner>> }
    >();
    const cachedBinaryRunner: BinaryProbeRunner = async (command, args) => {
      const key = `${command}\0${args.join('\0')}`;
      const cached = binaryProbeCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
      }
      const result = await baseBinaryRunner(command, args);
      binaryProbeCache.set(key, {
        expiresAt: Date.now() + 60_000,
        result,
      });
      return result;
    };

    await this.host.registerPlugin(
      WebUiPlugin,
      {
        allowlistFilePath: this.controlPaths.allowlistFilePath,
        diagnosticsProvider: async () =>
          (await runKiminoDoctor({
            config: this.host.config,
            binaryRunner: cachedBinaryRunner,
          })) as unknown as Record<string, unknown>,
        ...(sharedEnv ? { liveEnv: sharedEnv as NodeJS.ProcessEnv } : {}),
        ...(p.weixinOfficial?.transport ? { weixinTransport: p.weixinOfficial.transport } : {}),
        ...p.webui,
      },
      {
        pluginId: 'plugin-webui',
      },
    );
  }

  private installPersistedAllowlistProvider(): void {
    this.host.channels.setExtraAllowlistProvider?.((channel) => {
      const persisted = loadPersistedAllowlist(this.controlPaths.allowlistFilePath);
      const out: string[] = [];
      for (const [rawChannel, senderIds] of Object.entries(persisted)) {
        if (senderIds && normalizeChannelId(rawChannel) === channel) {
          out.push(...senderIds);
        }
      }
      return out;
    });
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

    this.eventDisposers.push(
      this.host.ctx.on('kimino/config-reloaded', () => {
        if (!this.running || this.stoppingPromise) {
          return;
        }
        void this.reloadChannels().catch((err) => {
          this.logger.warn('channels', 'Failed to hot-reload IM channels on config change', {
            error: err instanceof Error ? err.message : String(err),
          });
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
        const resolved = this.host.approval.resolveByCallback({
          token,
          ...(decision ? { decision } : {}),
          ...(selectedOptionKey ? { selectedOptionKey } : {}),
          channel: 'cli',
          senderId: 'cli-local',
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
        const feedback = typeof params.feedback === 'string' ? params.feedback : undefined;
        const explicitToken =
          typeof params.approvalToken === 'string' && params.approvalToken.trim()
            ? params.approvalToken.trim()
            : undefined;
        const currentSnap = await workers.getTask(taskId);
        let effectiveToken = explicitToken;

        if (
          !explicitToken ||
          (currentSnap && explicitToken === currentSnap.pendingApprovalToken)
        ) {
          const candidateToken = explicitToken ?? currentSnap?.pendingApprovalToken ?? undefined;
          const existing = candidateToken
            ? this.host.approval.getTicket(candidateToken)
            : undefined;
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: existing.token,
              selectedOptionKey: decision,
              decision: decision === 'approve' ? 'approve' : 'reject',
              channel: 'cli',
              senderId: 'cli-local',
              ...(feedback ? { note: feedback } : {}),
            });
            effectiveToken = existing.token;
          } else if (existing && existing.status === 'approved') {
            effectiveToken = existing.token;
          } else if (
            currentSnap &&
            currentSnap.state === 'awaiting_plan_approval' &&
            (!existing || existing.status === 'expired')
          ) {
            if (decision === 'approve') {
              const minted = this.host.approval.createTicket({
                actionType: 'worker_plan',
                summary: `CLI plan approval for task ${taskId} (${currentSnap.title})`,
                payload: { taskId },
                boundChannel: 'cli',
                boundSenderId: 'cli-local',
              });
              this.host.approval.resolveByCallback({
                token: minted.token,
                selectedOptionKey: 'approve',
                decision: 'approve',
                channel: 'cli',
                senderId: 'cli-local',
                ...(feedback ? { note: feedback } : {}),
              });
              effectiveToken = minted.token;
            } else {
              effectiveToken = undefined;
            }
          }
        }

        const snap = await workers.submitPlanDecision({
          taskId,
          decision,
          ...(feedback ? { feedback } : {}),
          ...(effectiveToken ? { approvalToken: effectiveToken } : {}),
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
        const explicitToken =
          typeof params.approvalToken === 'string' && params.approvalToken.trim()
            ? params.approvalToken.trim()
            : undefined;
        let approvalToken = explicitToken ?? snap.pendingApprovalToken ?? undefined;

        if (approvalToken && (!explicitToken || explicitToken === snap.pendingApprovalToken)) {
          const existing = this.host.approval.getTicket(approvalToken);
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: approvalToken,
              selectedOptionKey: 'merge',
              decision: 'approve',
              channel: 'cli',
              senderId: 'cli-local',
            });
          } else if (
            (!existing || existing.status === 'expired') &&
            snap.state === 'awaiting_merge'
          ) {
            approvalToken = undefined;
          }
        } else if (explicitToken) {
          const existing = this.host.approval.getTicket(explicitToken);
          if (existing && existing.status === 'pending') {
            this.host.approval.resolveByCallback({
              token: explicitToken,
              selectedOptionKey: 'merge',
              decision: 'approve',
              channel: 'cli',
              senderId: 'cli-local',
            });
          }
        }

        if (!approvalToken) {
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
          try {
            const existing = this.host.approval.getTicket(snap.pendingApprovalToken);
            if (existing && existing.status === 'pending') {
              this.host.approval.resolveByCallback({
                token: existing.token,
                selectedOptionKey: 'keep_branch',
                decision: 'approve',
                channel: 'cli',
                senderId: 'cli-local',
              });
            }
            const latest = this.host.approval.getTicket(snap.pendingApprovalToken);
            if (latest && latest.status === 'approved' && latest.actionType === 'worker_merge') {
              this.host.approval.consumeApprovedTicket(latest.token, 'worker_merge');
            }
          } catch (err) {
            if (!(err instanceof ApprovalRequiredError)) {
              throw err;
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
          try {
            const existing = this.host.approval.getTicket(snap.pendingApprovalToken);
            if (existing && existing.status === 'pending') {
              this.host.approval.resolveByCallback({
                token: existing.token,
                selectedOptionKey: 'cancel',
                decision: 'reject',
                channel: 'cli',
                senderId: 'cli-local',
              });
            }
          } catch (err) {
            if (!(err instanceof ApprovalRequiredError)) {
              throw err;
            }
          }
        }
        const discarded = await workers.discardWorktree(taskId);
        return JSON.parse(JSON.stringify(discarded)) as JsonValue;
      }

      case 'syncAllowlist': {
        const rawChannel = typeof params.channel === 'string' ? params.channel.trim() : '';
        const senderId = typeof params.senderId === 'string' ? params.senderId.trim() : '';
        const cfgSvc = this.host.ctx.get(KIMINO_SERVICES.CONFIG);
        const cfgPath = cfgSvc?.getConfigPath();
        if (cfgSvc && cfgPath && fs.existsSync(cfgPath)) {
          cfgSvc.reload();
        }
        if (rawChannel && senderId) {
          const channel = normalizeChannelId(rawChannel);
          savePersistedAllowlistEntry(
            this.controlPaths.allowlistFilePath,
            channel,
            senderId,
          );
          this.host.channels.allowSender(channel, senderId);
        } else {
          this.hydratePersistedAllowlist();
        }
        return {
          synced: true,
          ...(rawChannel ? { channel: normalizeChannelId(rawChannel) } : {}),
          ...(senderId ? { senderId } : {}),
        };
      }

      case 'reloadChannels': {
        const rawList = Array.isArray(params.channels) ? params.channels : undefined;
        const channels = rawList?.filter((c): c is ReloadableImChannelId =>
          (RELOADABLE_IM_CHANNELS as readonly string[]).includes(String(c)),
        );
        const reloaded = await this.reloadChannels(
          channels && channels.length > 0 ? channels : undefined,
        );
        return { reloaded };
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

    await this.channelReloadChain.catch(() => undefined);
    this.channelConfigSignatures.clear();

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

    const waiters = this.stopWaiters.splice(0, this.stopWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }
}

/**
 * Creates (and optionally starts) a full-system `KiminoDaemon` instance.
 */
export function createKiminoDaemon(options: CreateKiminoDaemonOptions = {}): KiminoDaemon {
  return new KiminoDaemon(options);
}
