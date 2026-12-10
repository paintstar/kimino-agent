import fs from 'node:fs';
import {
  CHATTINESS_TIERS,
  KIMINO_SERVICES,
  SOUL_PIXEL_BADGES,
  SOUL_PIXEL_STATES,
  loadKiminoConfig,
  type ApprovalTicket,
  type ChattinessTier,
  type KiminoConfig,
  type LoadKiminoConfigOptions,
  type PluginHealthRecord,
  type PluginHealthState,
  type SoulPixelState,
  type TodoTask,
  type WorkerTaskSnapshot,
  type WorkerTaskState,
} from '@kimino/core';
import {
  loadWeixinSession,
  resolveWeixinSessionFilePath,
} from '@kimino/channel-weixin-official';
import {
  KIMINO_WEBUI_SERVICE,
  type WebUiService,
} from '@kimino/plugin-webui';
import { KIMINO_ACG_RADAR_SERVICE, type AcgRadarService } from '@kimino/sub-acg-radar';
import { KIMINO_BILLING_SERVICE, type BillingSubscriptionService } from '@kimino/sub-billing';
import {
  SqliteStore,
  type AcgEventRow,
  type BillingSubscriptionRow,
  type TaskRow,
  type WorkerTaskRow,
} from '@kimino/storage-local';
import type { KiminoHost } from '@kimino/core';
import { DaemonIpcClient } from './ipc.js';
import {
  CHATTINESS_LABELS,
  formatSoulBadge,
  readPidFile,
  resolveRuntimeControlPaths,
} from './utils.js';

export interface ChannelStatusSummary {
  channelId: 'feishu' | 'telegram' | 'weixin-official' | 'qq-official';
  enabled: boolean;
  registered: boolean;
  healthState: PluginHealthState;
  detail: string;
}

export interface WebUiStatusSummary {
  enabled: boolean;
  online: boolean;
  host: string;
  port: number;
  url: string | null;
}

export interface KiminoStatusReport {
  online: boolean;
  source: 'ipc' | 'offline_snapshot';
  pid: number | null;
  startedAt: string | null;
  uptimeMs: number | null;
  runtimeDir: string;
  vaultDir: string;
  webui: WebUiStatusSummary;
  soul: {
    name: string;
    displayName: string;
    pixelState: SoulPixelState;
    pixelBadge: string;
    chattiness: ChattinessTier;
    chattinessLabel: string;
    lastActiveChannel?: string;
    lastUserInteractionAt?: string;
  };
  plugins: PluginHealthRecord[];
  channels: ChannelStatusSummary[];
  workers: {
    activeCount: number;
    awaitingApprovalCount: number;
    totalCount: number;
    recentTasks: Array<{
      id: string;
      driver: string;
      state: WorkerTaskState;
      title: string;
      projectId: string | null;
    }>;
  };
  pendingApprovals: Array<{
    token: string;
    actionType: string;
    summary: string;
    expiresAt: string;
    boundChannel?: string;
  }>;
  todos: {
    openCount: number;
    recentOpen: Array<{
      id: string;
      priority: string;
      status: string;
      title: string;
      dueAt?: string;
    }>;
  };
  subscriptions: {
    acgEventsCount: number;
    activeBillingCount: number;
    monthlyBurnEstimate?: number;
    baseCurrency: string;
  };
}

const ACTIVE_WORKER_STATES = new Set<WorkerTaskState>([
  'planning',
  'awaiting_plan_approval',
  'running',
  'awaiting_user_input',
  'awaiting_merge',
]);

const AWAITING_WORKER_STATES = new Set<WorkerTaskState>([
  'awaiting_plan_approval',
  'awaiting_user_input',
  'awaiting_merge',
]);

/**
 * Builds a live `KiminoStatusReport` directly from a running `KiminoHost`.
 */
export async function buildLiveStatusReport(
  host: KiminoHost,
  meta: { pid: number; startedAt: Date },
): Promise<KiminoStatusReport> {
  const cfg = host.config;
  const soulSvc = host.ctx.get(KIMINO_SERVICES.SOUL);
  const runtimeState = soulSvc
    ? await soulSvc.getRuntimeState()
    : {
        chattiness: cfg.attention.defaultChattiness,
        pixelState: 'idle_gaze' as SoulPixelState,
        unansweredCasualCount: 0,
        updatedAt: new Date().toISOString(),
      };

  const plugins = host.health.listHealth();
  const healthMap = new Map(plugins.map((p) => [p.pluginId, p]));
  const registeredChannelIds = new Set(
    host.channels.listAdapters().map((a) => a.channelId),
  );

  const webuiSvc = (
    host.ctx as unknown as { get(k: string): WebUiService | undefined }
  ).get(KIMINO_WEBUI_SERVICE);
  const webuiOnline = Boolean(webuiSvc?.isRunning());
  const webuiUrl = webuiOnline && webuiSvc ? webuiSvc.getBaseUrl() : null;
  const webuiPort =
    webuiOnline && webuiSvc && webuiSvc.getPort() > 0
      ? webuiSvc.getPort()
      : cfg.webui.port;
  let webuiHost = cfg.webui.host;
  if (webuiUrl) {
    try {
      webuiHost = new URL(webuiUrl).hostname.replace(/^\[|\]$/g, '');
    } catch {
      webuiHost = cfg.webui.host;
    }
  }
  const webuiHealth = healthMap.get('plugin-webui');
  const webuiDisabledByOverride =
    !webuiOnline &&
    webuiHealth?.state === 'stopped' &&
    Boolean(webuiHealth.message?.toLowerCase().includes('disabled'));
  const webui: WebUiStatusSummary = {
    enabled: webuiDisabledByOverride ? false : webuiOnline || cfg.webui.enabled,
    online: webuiOnline,
    host: webuiHost,
    port: webuiPort,
    url: webuiUrl,
  };

  const wxSession = await loadWeixinSession(resolveWeixinSessionFilePath(cfg));

  const buildChannelSummary = (
    channelId: ChannelStatusSummary['channelId'],
    enabled: boolean,
    pluginName: string,
    extraNote?: string,
  ): ChannelStatusSummary => {
    const rec =
      healthMap.get(`channel:${channelId}`) ??
      healthMap.get(pluginName);
    const registered = registeredChannelIds.has(channelId);
    const healthState: PluginHealthState = rec?.state ?? (enabled ? 'stopped' : 'stopped');
    const detail =
      extraNote ??
      rec?.message ??
      rec?.lastError ??
      (enabled ? (registered ? 'Active' : 'Initializing') : 'Disabled in config.yaml');
    return {
      channelId,
      enabled,
      registered,
      healthState,
      detail,
    };
  };

  const channels: ChannelStatusSummary[] = [
    buildChannelSummary('feishu', cfg.channels.feishu.enabled, 'channel-feishu'),
    buildChannelSummary('telegram', cfg.channels.telegram.enabled, 'channel-telegram'),
    buildChannelSummary(
      'weixin-official',
      cfg.channels.weixinOfficial.enabled,
      'channel-weixin-official',
      cfg.channels.weixinOfficial.enabled
        ? wxSession
          ? `QR session active (${wxSession.accountId})`
          : 'Not paired yet (`kimino login weixin`)'
        : undefined,
    ),
    buildChannelSummary('qq-official', cfg.channels.qqOfficial.enabled, 'channel-qq-official'),
  ];

  const workersSvc = host.ctx.get(KIMINO_SERVICES.WORKERS);
  const allWorkerTasks: WorkerTaskSnapshot[] = workersSvc
    ? await workersSvc.listTasks()
    : [];

  const pendingTickets: ApprovalTicket[] = host.approval.listPendingTickets();

  const todoSvc = host.ctx.get(KIMINO_SERVICES.TODO);
  const allOpenTodos: TodoTask[] = todoSvc
    ? await todoSvc.list({ statuses: ['todo', 'doing'] })
    : [];
  const openTodos = allOpenTodos.slice(0, 10);
  const allOpenTodosCount = allOpenTodos.length;

  const acgSvc = (
    host.ctx as unknown as { get(k: string): AcgRadarService | undefined }
  ).get(KIMINO_ACG_RADAR_SERVICE);
  const acgEventsCount = acgSvc ? acgSvc.listEvents().length : 0;

  const billingSvc = (
    host.ctx as unknown as { get(k: string): BillingSubscriptionService | undefined }
  ).get(KIMINO_BILLING_SERVICE);
  const burnRate = billingSvc?.analyzeBurnRate({ baseCurrency: cfg.billing.defaultCurrency });

  const nowMs = Date.now();

  return {
    online: true,
    source: 'ipc',
    pid: meta.pid,
    startedAt: meta.startedAt.toISOString(),
    uptimeMs: Math.max(0, nowMs - meta.startedAt.getTime()),
    runtimeDir: cfg.paths.runtimeDir,
    vaultDir: cfg.paths.vaultDir,
    webui,
    soul: {
      name: cfg.soul.name?.trim() || 'Kimino',
      displayName: cfg.soul.displayName?.trim() || 'Kimino',
      pixelState: runtimeState.pixelState,
      pixelBadge: formatSoulBadge(runtimeState.pixelState),
      chattiness: runtimeState.chattiness,
      chattinessLabel: CHATTINESS_LABELS[runtimeState.chattiness],
      ...(runtimeState.lastActiveChannel
        ? { lastActiveChannel: runtimeState.lastActiveChannel }
        : {}),
      ...(runtimeState.lastUserInteractionAt
        ? { lastUserInteractionAt: runtimeState.lastUserInteractionAt }
        : {}),
    },
    plugins,
    channels,
    workers: {
      activeCount: allWorkerTasks.filter((t) => ACTIVE_WORKER_STATES.has(t.state)).length,
      awaitingApprovalCount: allWorkerTasks.filter((t) =>
        AWAITING_WORKER_STATES.has(t.state),
      ).length,
      totalCount: allWorkerTasks.length,
      recentTasks: allWorkerTasks
        .slice(-5)
        .reverse()
        .map((t) => ({
          id: t.id,
          driver: t.driver,
          state: t.state,
          title: t.title,
          projectId: t.projectId,
        })),
    },
    pendingApprovals: pendingTickets.map((t) => ({
      token: t.token,
      actionType: t.actionType,
      summary: t.summary,
      expiresAt: t.expiresAt,
      ...(t.boundChannel ? { boundChannel: t.boundChannel } : {}),
    })),
    todos: {
      openCount: allOpenTodosCount,
      recentOpen: openTodos.slice(0, 5).map((t) => ({
        id: t.id,
        priority: t.priority,
        status: t.status,
        title: t.title,
        ...(t.dueAt ? { dueAt: t.dueAt } : {}),
      })),
    },
    subscriptions: {
      acgEventsCount,
      activeBillingCount: burnRate?.activeCount ?? 0,
      ...(burnRate ? { monthlyBurnEstimate: burnRate.monthlyTotal } : {}),
      baseCurrency: burnRate?.baseCurrency ?? cfg.billing.defaultCurrency,
    },
  };
}

function readOfflineStateJson(
  config: KiminoConfig,
): {
  pixelState: SoulPixelState;
  chattiness: ChattinessTier;
  lastActiveChannel?: string;
  lastUserInteractionAt?: string;
} {
  const fallback = {
    pixelState: 'idle_gaze' as SoulPixelState,
    chattiness: config.attention.defaultChattiness,
  };

  try {
    if (!fs.existsSync(config.paths.statePath)) {
      return fallback;
    }
    const parsed = JSON.parse(
      fs.readFileSync(config.paths.statePath, 'utf8'),
    ) as Record<string, unknown>;
    const pixelState = (SOUL_PIXEL_STATES as readonly string[]).includes(
      String(parsed.pixelState),
    )
      ? (parsed.pixelState as SoulPixelState)
      : 'idle_gaze';
    const chattiness = (CHATTINESS_TIERS as readonly number[]).includes(
      Number(parsed.chattiness),
    )
      ? (Number(parsed.chattiness) as ChattinessTier)
      : config.attention.defaultChattiness;

    return {
      pixelState,
      chattiness,
      ...(typeof parsed.lastActiveChannel === 'string'
        ? { lastActiveChannel: parsed.lastActiveChannel }
        : {}),
      ...(typeof parsed.lastUserInteractionAt === 'string'
        ? { lastUserInteractionAt: parsed.lastUserInteractionAt }
        : {}),
    };
  } catch {
    return fallback;
  }
}

/**
 * Collects `KiminoStatusReport`: queries `daemon.sock` in real time when the daemon is
 * online, or falls back to an offline read-only snapshot from `state.json` and `kimino.db`.
 */
export async function collectKiminoStatus(options: {
  config?: KiminoConfig;
  configOptions?: LoadKiminoConfigOptions;
  socketPath?: string;
}): Promise<KiminoStatusReport> {
  const config =
    options.config ??
    loadKiminoConfig({
      allowMissingConfigFile: true,
      ...options.configOptions,
    });
  const controlPaths = resolveRuntimeControlPaths(config.paths.runtimeDir);
  const socketPath = options.socketPath ?? controlPaths.socketPath;

  const client = new DaemonIpcClient({ socketPath, timeoutMs: 3_000 });
  if (await client.isOnline()) {
    try {
      return await client.call<KiminoStatusReport>('status');
    } catch {
      // Fall through to offline snapshot if daemon stopped mid-query
    }
  }

  const stateSnap = readOfflineStateJson(config);
  const wxSession = await loadWeixinSession(resolveWeixinSessionFilePath(config));
  const recordedPid = readPidFile(controlPaths.pidPath);

  const channels: ChannelStatusSummary[] = [
    {
      channelId: 'feishu',
      enabled: config.channels.feishu.enabled,
      registered: false,
      healthState: 'stopped',
      detail: config.channels.feishu.enabled ? 'Daemon offline' : 'Disabled in config.yaml',
    },
    {
      channelId: 'telegram',
      enabled: config.channels.telegram.enabled,
      registered: false,
      healthState: 'stopped',
      detail: config.channels.telegram.enabled ? 'Daemon offline' : 'Disabled in config.yaml',
    },
    {
      channelId: 'weixin-official',
      enabled: config.channels.weixinOfficial.enabled,
      registered: false,
      healthState: 'stopped',
      detail: wxSession
        ? `Saved QR session (${wxSession.accountId}) — Daemon offline`
        : config.channels.weixinOfficial.enabled
          ? 'No QR session (`kimino login weixin`)'
          : 'Disabled in config.yaml',
    },
    {
      channelId: 'qq-official',
      enabled: config.channels.qqOfficial.enabled,
      registered: false,
      healthState: 'stopped',
      detail: config.channels.qqOfficial.enabled ? 'Daemon offline' : 'Disabled in config.yaml',
    },
  ];

  let openTodosCount = 0;
  let recentOpenTodos: KiminoStatusReport['todos']['recentOpen'] = [];
  let workerActiveCount = 0;
  let workerAwaitingCount = 0;
  let workerTotalCount = 0;
  let recentWorkers: KiminoStatusReport['workers']['recentTasks'] = [];
  let acgEventsCount = 0;
  let activeBillingCount = 0;

  if (config.paths.dbPath !== ':memory:' && fs.existsSync(config.paths.dbPath)) {
    let store: SqliteStore | null = null;
    try {
      store = new SqliteStore({
        dbPath: config.paths.dbPath,
        embeddingDimensions: config.embedding.dimensions,
        readonly: true,
      });

      const existingTables = new Set(store.listTables());

      if (existingTables.has('tasks')) {
        const todoCountRow = store.db
          .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status IN ('todo', 'doing')")
          .get() as { cnt: number } | undefined;
        openTodosCount = todoCountRow?.cnt ?? 0;

        const todoRows = store.db
          .prepare(
            "SELECT * FROM tasks WHERE status IN ('todo', 'doing') ORDER BY priority ASC, created_at DESC LIMIT 5",
          )
          .all() as TaskRow[];
        recentOpenTodos = todoRows.map((r) => ({
          id: r.id,
          priority: r.priority,
          status: r.status,
          title: r.title,
          ...(r.due_at ? { dueAt: r.due_at } : {}),
        }));
      }

      if (existingTables.has('worker_tasks')) {
        const workerRows = store.db
          .prepare('SELECT * FROM worker_tasks ORDER BY created_at DESC')
          .all() as WorkerTaskRow[];
        workerTotalCount = workerRows.length;
        workerActiveCount = workerRows.filter((r) => ACTIVE_WORKER_STATES.has(r.state)).length;
        workerAwaitingCount = workerRows.filter((r) =>
          AWAITING_WORKER_STATES.has(r.state),
        ).length;
        recentWorkers = workerRows.slice(0, 5).map((r) => ({
          id: r.id,
          driver: r.driver,
          state: r.state,
          title: r.title,
          projectId: r.project_id,
        }));
      }

      if (existingTables.has('acg_events')) {
        const acgRows = store.db
          .prepare('SELECT COUNT(*) AS cnt FROM acg_events')
          .get() as ({ cnt: number } & Partial<AcgEventRow>) | undefined;
        acgEventsCount = acgRows?.cnt ?? 0;
      }

      if (existingTables.has('billing_subscriptions')) {
        const billRows = store.db
          .prepare("SELECT COUNT(*) AS cnt FROM billing_subscriptions WHERE status = 'active'")
          .get() as ({ cnt: number } & Partial<BillingSubscriptionRow>) | undefined;
        activeBillingCount = billRows?.cnt ?? 0;
      }
    } catch {
      // Ignore unreadable or uninitialized offline DB snapshot
    } finally {
      store?.close();
    }
  }

  return {
    online: false,
    source: 'offline_snapshot',
    pid: recordedPid,
    startedAt: null,
    uptimeMs: null,
    runtimeDir: config.paths.runtimeDir,
    vaultDir: config.paths.vaultDir,
    webui: {
      enabled: config.webui.enabled,
      online: false,
      host: config.webui.host,
      port: config.webui.port,
      url: null,
    },
    soul: {
      name: config.soul.name?.trim() || 'Kimino',
      displayName: config.soul.displayName?.trim() || 'Kimino',
      pixelState: stateSnap.pixelState,
      pixelBadge: formatSoulBadge(stateSnap.pixelState),
      chattiness: stateSnap.chattiness,
      chattinessLabel: CHATTINESS_LABELS[stateSnap.chattiness],
      ...(stateSnap.lastActiveChannel
        ? { lastActiveChannel: stateSnap.lastActiveChannel }
        : {}),
      ...(stateSnap.lastUserInteractionAt
        ? { lastUserInteractionAt: stateSnap.lastUserInteractionAt }
        : {}),
    },
    plugins: [],
    channels,
    workers: {
      activeCount: workerActiveCount,
      awaitingApprovalCount: workerAwaitingCount,
      totalCount: workerTotalCount,
      recentTasks: recentWorkers,
    },
    pendingApprovals: [],
    todos: {
      openCount: openTodosCount,
      recentOpen: recentOpenTodos,
    },
    subscriptions: {
      acgEventsCount,
      activeBillingCount,
      baseCurrency: config.billing.defaultCurrency,
    },
  };
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '-';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function renderKiminoStatusText(report: KiminoStatusReport): string {
  const badgeInfo = SOUL_PIXEL_BADGES[report.soul.pixelState];
  const daemonLine = report.online
    ? `🟢 ONLINE  (PID ${report.pid}, uptime ${formatDuration(report.uptimeMs)})`
    : '⚪ OFFLINE (只读快照 / daemon 未运行)';
  const webuiLine =
    report.webui.online && report.webui.url
      ? `🟢 ${report.webui.url}`
      : !report.webui.enabled
        ? '⚪ 未启用 (webui.enabled=false)'
        : report.online
          ? `🔴 未就绪 (${report.webui.host}:${report.webui.port})`
          : `⚪ 未运行 (配置 http://${report.webui.host}:${report.webui.port}，可执行 "kimino web --open" 启动)`;

  const lines: string[] = [
    '======================================================================',
    `  ${report.soul.pixelBadge}  ${report.soul.displayName} (${report.soul.name}) — kimino-agent 状态总览`,
    '======================================================================',
    `守护进程 : ${daemonLine}`,
    `Web 面板 : ${webuiLine}`,
    `像素形态 : ${report.soul.pixelBadge} (${report.soul.pixelState} — ${badgeInfo?.labelZh ?? ''})`,
    `活泼度档 : ${report.soul.chattinessLabel}`,
    `活跃渠道 : ${report.soul.lastActiveChannel ?? '暂无'}${report.soul.lastUserInteractionAt ? ` (${report.soul.lastUserInteractionAt})` : ''}`,
    `Vault    : ${report.vaultDir}`,
    `Runtime  : ${report.runtimeDir}`,
    '',
    '--- [四大官方 IM 通道] ---',
  ];

  for (const ch of report.channels) {
    const icon =
      ch.healthState === 'healthy'
        ? '🟢'
        : ch.healthState === 'reconnecting'
          ? '🟡'
          : ch.healthState === 'degraded'
            ? '🔴'
            : '⚪';
    lines.push(
      `  ${icon} ${ch.channelId.padEnd(16, ' ')} | enabled=${String(ch.enabled).padEnd(5, ' ')} | ${ch.healthState.padEnd(12, ' ')} | ${ch.detail}`,
    );
  }

  if (report.plugins.length > 0) {
    lines.push('');
    lines.push(`--- [Cordis 插件健康表 (${report.plugins.length})] ---`);
    for (const p of report.plugins) {
      const icon =
        p.state === 'healthy'
          ? '🟢'
          : p.state === 'reconnecting'
            ? '🟡'
            : p.state === 'degraded'
              ? '🔴'
              : '⚪';
      const detail = p.lastError ?? p.message ?? '';
      lines.push(
        `  ${icon} ${p.pluginId.padEnd(26, ' ')} | ${p.state.padEnd(12, ' ')}${detail ? ` | ${detail}` : ''}`,
      );
    }
  }

  lines.push('');
  lines.push(
    `--- [外部编码代理 agy/codex/cc] 活跃: ${report.workers.activeCount} | 待拍板: ${report.workers.awaitingApprovalCount} | 总计: ${report.workers.totalCount} ---`,
  );
  if (report.workers.recentTasks.length === 0) {
    lines.push('  (暂无编码代理任务记录)');
  } else {
    for (const t of report.workers.recentTasks) {
      lines.push(
        `  • [${t.id}] (${t.driver}) ${t.state} — ${t.title}${t.projectId ? ` @${t.projectId}` : ''}`,
      );
    }
  }

  lines.push('');
  lines.push(`--- [待决安全审批票据 (${report.pendingApprovals.length})] ---`);
  if (report.pendingApprovals.length === 0) {
    lines.push('  (当前无待决审批票据)');
  } else {
    for (const tk of report.pendingApprovals) {
      lines.push(`  • ${tk.token} [${tk.actionType}] ${tk.summary} (expires ${tk.expiresAt})`);
    }
  }

  lines.push('');
  lines.push(
    `--- [待办 & 订阅概览] 待办: ${report.todos.openCount} | ACG 情报: ${report.subscriptions.acgEventsCount} | 活跃账单订阅: ${report.subscriptions.activeBillingCount}${report.subscriptions.monthlyBurnEstimate !== undefined ? ` (~${report.subscriptions.monthlyBurnEstimate} ${report.subscriptions.baseCurrency}/月)` : ''} ---`,
  );
  for (const todo of report.todos.recentOpen) {
    lines.push(
      `  • [${todo.priority}] ${todo.title}${todo.dueAt ? ` (截止: ${todo.dueAt})` : ''}`,
    );
  }

  return lines.join('\n');
}
