import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApprovalRequiredError,
  CHATTINESS_TIERS,
  Context,
  KIMINO_SERVICES,
  LLM_SLOTS,
  PRIORITY_TIERS,
  SOUL_EMOTION_TAGS,
  SOUL_PIXEL_BADGES,
  SOUL_PIXEL_STATES,
  Service,
  WORKER_DRIVER_IDS,
  WORKER_SUPERVISION_POLICIES,
  WORKER_TASK_STATES,
  expandHomePath,
  redactUrlCredentials,
  type AcgGameId,
  type ApprovalDecision,
  type ApprovalServiceContract,
  type BillingCycle,
  type ChattinessTier,
  type CreateTodoInput,
  type KiminoConfig,
  type KiminoConfigService,
  type LLMSlot,
  type ListTodosFilter,
  type PriorityTier,
  type SoulEmotionTag,
  type SoulPixelState,
  type TaskStatus,
  type WorkerBridgeService,
  type WorkerDelegateRequest,
  type WorkerDriverId,
  type WorkerProgressEvent,
  type WorkerSupervisionPolicy,
  type WorkerTaskState,
  type WorkerUserReplyPayload,
} from '@kimino/core';
import { KIMINO_BUTLER_SERVICE } from '@kimino/soul';
import { KIMINO_ACG_RADAR_SERVICE } from '@kimino/sub-acg-radar';
import { KIMINO_BILLING_SERVICE } from '@kimino/sub-billing';
import { KIMINO_FEEDS_SERVICE } from '@kimino/sub-feeds';
import {
  applySecretsUpdate,
  buildGroupedSecretsResponse,
} from './secrets-helper.js';
import {
  isPathStrictlyInsideDir,
  isWriteMethod,
  preserveExistingYamlArraySecrets,
  sanitizeConfigForClient,
  stripMaskedPlaceholdersFromPatch,
  validateHostHeader,
  validateWriteCsrfAndOrigin,
} from './security.js';
import {
  KIMINO_WEBUI_SERVICE,
  type PixelAvatarMetaResponse,
  type WebChatMessageItem,
  type WebUiPluginOptions,
} from './types.js';
import { WebUiWeixinQrManager } from './weixin-controller.js';

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const ALLOWED_CONFIG_PATCH_SECTIONS = new Set([
  'timezone',
  'locale',
  'logLevel',
  'llm',
  'embedding',
  'speech',
  'soul',
  'attention',
  'approval',
  'channels',
  'mail',
  'calendar',
  'acgRadar',
  'feeds',
  'billing',
  'workers',
]);

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

const ALLOWED_SOUL_IMAGE_EXTENSIONS = new Set([
  '.webp',
  '.png',
  '.gif',
  '.jpg',
  '.jpeg',
  '.svg',
  '.ico',
  '.avif',
]);

const SANDBOXED_ASSET_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";

const CHANNEL_YAML_KEYS = {
  feishu: 'feishu',
  telegram: 'telegram',
  'weixin-official': 'weixinOfficial',
  'qq-official': 'qqOfficial',
} as const;

type ManagedImChannelId = keyof typeof CHANNEL_YAML_KEYS;
type ManagedChannelYamlKey = (typeof CHANNEL_YAML_KEYS)[ManagedImChannelId];

const YAML_KEY_TO_CHANNEL: ReadonlyArray<
  readonly [ManagedChannelYamlKey, ManagedImChannelId]
> = [
  ['feishu', 'feishu'],
  ['telegram', 'telegram'],
  ['weixinOfficial', 'weixin-official'],
  ['qqOfficial', 'qq-official'],
];

const PERSISTED_CHANNEL_ALIASES: Readonly<Record<string, ManagedImChannelId>> = {
  feishu: 'feishu',
  lark: 'feishu',
  fs: 'feishu',
  telegram: 'telegram',
  tg: 'telegram',
  weixin: 'weixin-official',
  wechat: 'weixin-official',
  wx: 'weixin-official',
  'weixin-official': 'weixin-official',
  qq: 'qq-official',
  'qq-official': 'qq-official',
};

type PersistedAllowlistMap = Partial<Record<string, string[]>>;

function loadPersistedAllowlistFile(allowlistFilePath: string): PersistedAllowlistMap {
  try {
    if (!fs.existsSync(allowlistFilePath)) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(allowlistFilePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: PersistedAllowlistMap = {};
    for (const [channel, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        out[channel] = Array.from(
          new Set(
            list.filter(
              (item): item is string => typeof item === 'string' && item.trim().length > 0,
            ),
          ),
        );
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePersistedAllowlistAtomic(
  allowlistFilePath: string,
  data: PersistedAllowlistMap,
): void {
  fs.mkdirSync(path.dirname(allowlistFilePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${allowlistFilePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, allowlistFilePath);
}

function appendPersistedAllowlistEntry(
  allowlistFilePath: string,
  channel: ManagedImChannelId,
  senderId: string,
): void {
  const trimmed = senderId.trim();
  if (!trimmed) {
    return;
  }
  const current = loadPersistedAllowlistFile(allowlistFilePath);
  const existing = new Set(current[channel] ?? []);
  existing.add(trimmed);
  current[channel] = Array.from(existing);
  writePersistedAllowlistAtomic(allowlistFilePath, current);
}

function prunePersistedAllowlistForChannelFile(
  allowlistFilePath: string,
  channel: ManagedImChannelId,
  retainedSenderIds: readonly string[],
): void {
  if (!fs.existsSync(allowlistFilePath)) {
    return;
  }
  const retainedSet = new Set(
    retainedSenderIds.map((id) => id.trim()).filter((id) => id.length > 0),
  );
  const current = loadPersistedAllowlistFile(allowlistFilePath);
  let mutated = false;

  for (const [rawKey, list] of Object.entries(current)) {
    const normalizedKey = PERSISTED_CHANNEL_ALIASES[rawKey.trim().toLowerCase()];
    if (normalizedKey !== channel || !Array.isArray(list)) {
      continue;
    }
    const filtered = list.filter((id) => retainedSet.has(id));
    if (filtered.length !== list.length || rawKey !== channel) {
      mutated = true;
      delete current[rawKey];
      if (filtered.length > 0) {
        const merged = new Set([...(current[channel] ?? []), ...filtered]);
        current[channel] = Array.from(merged);
      }
    }
  }

  if (mutated) {
    writePersistedAllowlistAtomic(allowlistFilePath, current);
  }
}

interface AsyncWorkerBridgeMethods {
  delegateTaskAsync(request: WorkerDelegateRequest): Promise<unknown>;
  submitPlanDecisionAsync(input: {
    taskId: string;
    decision: 'approve' | 'revise' | 'cancel';
    feedback?: string;
    approvalToken?: string;
  }): Promise<unknown>;
  replyToWorkerAsync(payload: WorkerUserReplyPayload): Promise<unknown>;
}

function hasDelegateTaskAsync(
  svc: WorkerBridgeService,
): svc is WorkerBridgeService & Pick<AsyncWorkerBridgeMethods, 'delegateTaskAsync'> {
  return (
    'delegateTaskAsync' in svc &&
    typeof (svc as Partial<AsyncWorkerBridgeMethods>).delegateTaskAsync === 'function'
  );
}

function hasSubmitPlanDecisionAsync(
  svc: WorkerBridgeService,
): svc is WorkerBridgeService & Pick<AsyncWorkerBridgeMethods, 'submitPlanDecisionAsync'> {
  return (
    'submitPlanDecisionAsync' in svc &&
    typeof (svc as Partial<AsyncWorkerBridgeMethods>).submitPlanDecisionAsync === 'function'
  );
}

function hasReplyToWorkerAsync(
  svc: WorkerBridgeService,
): svc is WorkerBridgeService & Pick<AsyncWorkerBridgeMethods, 'replyToWorkerAsync'> {
  return (
    'replyToWorkerAsync' in svc &&
    typeof (svc as Partial<AsyncWorkerBridgeMethods>).replyToWorkerAsync === 'function'
  );
}

function isAsyncWorkerRequested(url: URL, body: Record<string, unknown>): boolean {
  if (body.async === true) {
    return true;
  }
  const queryVal = url.searchParams.get('async')?.trim().toLowerCase();
  return queryVal === '1' || queryVal === 'true';
}

class HttpStatusError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
    this.statusCode = statusCode;
  }
}

function resolveDefaultStaticDirs(overrideDir?: string): string[] {
  if (overrideDir) {
    return [path.resolve(overrideDir)];
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Supports both compiled `dist/server/webui-service.js` and Vitest `src/server/webui-service.ts`
  const pkgRoot = path.resolve(currentDir, '..', '..');
  const distPublic = path.join(pkgRoot, 'dist', 'public');
  const srcPublic = path.join(pkgRoot, 'public');
  return [distPublic, srcPublic];
}

function inferImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
}

function slugifyNoteName(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || `note-${Date.now()}`;
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpStatusError(400, 'Malformed URI component');
  }
}

/**
 * `WebUiService` (`kimino.webui`) — Local-only HTTP + SSE server providing:
 * - Four-layer security boundary (DNS Rebinding `Host` check, CSRF + `Origin` guard,
 *   zero-plaintext `.env` secret vault with `0o600` atomic updates, Soul asset traversal block)
 * - Real-time SSE event stream (`GET /api/events`)
 * - Full REST API across Overview, Secrets/Models, WebChat, IM Channels + Local QR SVG,
 *   Approvals/Workers, and PIM/Knowledge/Subscriptions/Soul
 * - Deterministic `Cordis` socket & SSE teardown with zero leaked handles
 */
export class WebUiService extends Service {
  private readonly options: WebUiPluginOptions;
  private readonly configuredHost: string;
  private readonly requestedPort: number;
  private readonly staticDirs: string[];
  private readonly liveEnv: NodeJS.ProcessEnv;
  private readonly weixinQrManager: WebUiWeixinQrManager;

  private server: http.Server | null = null;
  private boundPort = 0;
  private running = false;
  private disposed = false;

  private readonly sockets = new Set<Socket>();
  private readonly sseClients = new Set<ServerResponse>();
  private sseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly disposers: Array<() => void> = [];
  private readonly recentWorkerEventFingerprints = new Set<string>();
  private readonly chatTranscripts = new Map<string, WebChatMessageItem[]>();

  constructor(
    ctx: Context,
    params: {
      host: string;
      port: number;
      options: WebUiPluginOptions;
    },
  ) {
    super(ctx, KIMINO_WEBUI_SERVICE);
    this.configuredHost = params.host;
    this.requestedPort = params.port;
    this.options = params.options;
    this.staticDirs = resolveDefaultStaticDirs(params.options.publicDir);
    this.liveEnv = params.options.liveEnv ?? process.env;
    this.weixinQrManager = new WebUiWeixinQrManager({
      ctx,
      ...(params.options.weixinQrHandler
        ? { customHandler: params.options.weixinQrHandler }
        : {}),
      ...(params.options.weixinTransport
        ? { customTransport: params.options.weixinTransport }
        : {}),
      onOwnerAuthenticated: (ownerUserId) => {
        const allowlistFile = this.resolveAllowlistFilePath();
        if (allowlistFile) {
          try {
            appendPersistedAllowlistEntry(allowlistFile, 'weixin-official', ownerUserId);
          } catch {
            // Non-fatal if runtime sessions dir is read-only
          }
        }
      },
    });
  }

  getPort(): number {
    return this.boundPort;
  }

  isRunning(): boolean {
    return this.running && !this.disposed;
  }

  getBaseUrl(): string {
    const displayHost =
      this.configuredHost.includes(':') && !this.configuredHost.startsWith('[')
        ? `[${this.configuredHost}]`
        : this.configuredHost;
    const port = this.boundPort || this.requestedPort;
    return `http://${displayHost}:${port}`;
  }

  /**
   * Pushes a real-time Server-Sent Event (`event: <eventType>`) to all active `/api/events` clients.
   */
  broadcastEvent(eventType: string, payload: unknown): void {
    if (this.disposed || this.sseClients.size === 0) {
      return;
    }
    const safeType = eventType.replace(/[\r\n]/g, '');
    let serialized: string;
    try {
      serialized = JSON.stringify(payload ?? {});
    } catch {
      serialized = JSON.stringify({ error: 'Unserializable payload' });
    }
    const frame = `event: ${safeType}\ndata: ${serialized}\n\n`;
    for (const res of Array.from(this.sseClients)) {
      if (res.writableEnded || res.destroyed) {
        this.removeSseClient(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.removeSseClient(res);
      }
    }
  }

  async startServer(): Promise<void> {
    if (this.running || this.disposed) {
      return;
    }

    this.bindCordisEventForwarders();

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on('connection', (socket: Socket) => {
      if (this.disposed) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, this.configuredHost);
    });

    const addr = server.address() as AddressInfo | string | null;
    this.boundPort =
      addr && typeof addr === 'object' ? addr.port : this.requestedPort;
    this.server = server;
    this.running = true;
  }

  async stopServer(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.running = false;

    for (const disposeListener of this.disposers.splice(0, this.disposers.length)) {
      try {
        disposeListener();
      } catch {
        // Ignore teardown listener error
      }
    }

    this.weixinQrManager.dispose();
    this.stopSseHeartbeatIfIdle(true);

    // Immediately terminate all active SSE streams
    for (const res of Array.from(this.sseClients)) {
      this.sseClients.delete(res);
      try {
        res.end();
      } catch {
        // Ignore
      }
      try {
        res.destroy();
      } catch {
        // Ignore
      }
    }

    const activeServer = this.server;
    this.server = null;

    if (activeServer) {
      activeServer.closeIdleConnections?.();
      activeServer.closeAllConnections?.();

      for (const socket of Array.from(this.sockets)) {
        this.sockets.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore
        }
      }

      await new Promise<void>((resolve) => {
        activeServer.close(() => resolve());
      });
    } else {
      for (const socket of Array.from(this.sockets)) {
        this.sockets.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore
        }
      }
    }

    this.recentWorkerEventFingerprints.clear();
    this.chatTranscripts.clear();
  }

  private bindCordisEventForwarders(): void {
    this.disposers.push(
      this.ctx.on('kimino/health-changed', (record) => {
        this.broadcastEvent('health', record);
      }),
    );

    this.disposers.push(
      this.ctx.on('kimino/approval-created', (ticket) => {
        this.broadcastEvent('approval-created', ticket);
      }),
    );

    this.disposers.push(
      this.ctx.on('kimino/approval-resolved', (ticket) => {
        this.broadcastEvent('approval-resolved', ticket);
      }),
    );

    this.disposers.push(
      this.ctx.on('kimino/approval-consumed', (ticket) => {
        this.broadcastEvent('approval-consumed', ticket);
      }),
    );

    this.disposers.push(
      this.ctx.on('kimino/worker-progress', (event) => {
        this.forwardWorkerProgressDeduplicated(event);
      }),
    );

    const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (workersSvc) {
      this.disposers.push(
        workersSvc.subscribeEvents((event) => {
          this.forwardWorkerProgressDeduplicated(event);
        }),
      );
    }

    this.disposers.push(
      this.ctx.on('kimino/proactive-candidate', (candidate) => {
        this.broadcastEvent('proactive', candidate);
      }),
    );

    this.disposers.push(
      this.ctx.on('kimino/config-reloaded', (cfg) => {
        this.broadcastEvent('config-reloaded', {
          displayName: cfg.soul.displayName?.trim() || 'Kimino',
          timestamp: new Date().toISOString(),
        });
      }),
    );
  }

  private forwardWorkerProgressDeduplicated(event: WorkerProgressEvent): void {
    const fingerprint = `${event.taskId}:${event.type}:${event.timestamp}`;
    if (this.recentWorkerEventFingerprints.has(fingerprint)) {
      return;
    }
    if (this.recentWorkerEventFingerprints.size > 500) {
      this.recentWorkerEventFingerprints.clear();
    }
    this.recentWorkerEventFingerprints.add(fingerprint);
    this.broadcastEvent('worker-progress', event);
  }

  private ensureSseHeartbeatRunning(): void {
    if (this.sseHeartbeatTimer || this.disposed || this.sseClients.size === 0) {
      return;
    }
    this.sseHeartbeatTimer = setInterval(() => {
      if (this.disposed || this.sseClients.size === 0) {
        this.stopSseHeartbeatIfIdle(true);
        return;
      }
      for (const res of Array.from(this.sseClients)) {
        if (res.writableEnded || res.destroyed) {
          this.removeSseClient(res);
          continue;
        }
        try {
          res.write(': heartbeat\n\n');
        } catch {
          this.removeSseClient(res);
        }
      }
    }, 25_000);
  }

  private stopSseHeartbeatIfIdle(force: boolean = false): void {
    if ((force || this.sseClients.size === 0) && this.sseHeartbeatTimer) {
      clearInterval(this.sseHeartbeatTimer);
      this.sseHeartbeatTimer = null;
    }
  }

  private removeSseClient(res: ServerResponse): void {
    this.sseClients.delete(res);
    this.stopSseHeartbeatIfIdle(false);
  }

  private requireConfigService(): KiminoConfigService {
    const svc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!svc) {
      throw new HttpStatusError(503, 'kimino.config 服务未挂载');
    }
    return svc;
  }

  private getConfig(): KiminoConfig {
    return this.requireConfigService().get();
  }

  private getDisplayName(): string {
    return this.getConfig().soul.displayName?.trim() || 'Kimino';
  }

  /**
   * Resolves the runtime `sessions/paired-allowlist.json` path while strictly protecting
   * the host's real `~/.kimino` directory when running isolated tests whose `configPath`
   * lives outside `~/.kimino` (or pure in-memory tests with no `configPath`).
   */
  private resolveAllowlistFilePath(): string | undefined {
    if (this.options.allowlistFilePath) {
      return path.resolve(this.options.allowlistFilePath);
    }
    const cfgSvc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    const configPath = cfgSvc?.getConfigPath();
    if (!cfgSvc || !configPath) {
      return undefined;
    }
    const cfg = cfgSvc.get();
    const hostDefaultRuntimeDir = path.resolve(os.homedir(), '.kimino');
    const configuredRuntimeDir = path.resolve(expandHomePath(cfg.paths.runtimeDir));
    const configDir = path.resolve(path.dirname(configPath));
    const effectiveRuntimeDir =
      configuredRuntimeDir === hostDefaultRuntimeDir && configDir !== hostDefaultRuntimeDir
        ? configDir
        : configuredRuntimeDir;
    return path.join(effectiveRuntimeDir, 'sessions', 'paired-allowlist.json');
  }

  private setCommonSecurityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }

  private sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    if (res.writableEnded || res.destroyed) {
      return;
    }
    this.setCommonSecurityHeaders(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = statusCode;
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        throw new HttpStatusError(413, 'Payload Too Large');
      }
      chunks.push(buf);
    }

    if (totalBytes === 0) {
      return {};
    }

    const rawText = Buffer.concat(chunks).toString('utf8').trim();
    if (!rawText) {
      return {};
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new HttpStatusError(400, 'Invalid JSON request body');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpStatusError(400, 'JSON body must be an object');
    }
    return parsed as Record<string, unknown>;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.setCommonSecurityHeaders(res);

    // Security Gate 1: Strict Host header check (DNS Rebinding protection)
    if (!validateHostHeader(req.headers.host, this.configuredHost)) {
      this.sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: invalid Host header (DNS rebinding protection)',
      });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = parsedUrl.pathname;

    // Security Gate 2: CSRF & Origin verification on all write requests
    if (isWriteMethod(method)) {
      const csrfCheck = validateWriteCsrfAndOrigin(req, this.configuredHost);
      if (!csrfCheck.ok) {
        this.sendJson(res, 403, {
          ok: false,
          error: csrfCheck.error,
        });
        return;
      }
    }

    try {
      if (pathname === '/api/events' && method === 'GET') {
        this.handleSseStream(req, res);
        return;
      }

      if (pathname.startsWith('/api/')) {
        await this.routeApiRequest(method, pathname, parsedUrl, req, res);
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        this.sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }

      await this.serveStaticAsset(pathname, method === 'HEAD', res);
    } catch (error) {
      if (error instanceof HttpStatusError) {
        this.sendJson(res, error.statusCode, {
          ok: false,
          error: error.message,
        });
        return;
      }
      if (error instanceof ApprovalRequiredError) {
        this.sendJson(res, 403, {
          ok: false,
          code: error.code,
          error: error.message,
        });
        return;
      }
      this.sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleSseStream(req: IncomingMessage, res: ServerResponse): void {
    if (this.disposed) {
      res.statusCode = 503;
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });

    this.sseClients.add(res);
    this.ensureSseHeartbeatRunning();

    const cleanup = (): void => {
      this.removeSseClient(res);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);

    const welcomePayload = JSON.stringify({
      ok: true,
      displayName: this.getDisplayName(),
      timestamp: new Date().toISOString(),
    });
    res.write(`event: connected\ndata: ${welcomePayload}\n\n`);
  }

  private async serveStaticAsset(
    rawPathname: string,
    headOnly: boolean,
    res: ServerResponse,
  ): Promise<void> {
    // Reject raw encoded traversal before URL normalization ambiguity
    if (rawPathname.includes('\0') || /%2e%2e|%2f|%5c/i.test(rawPathname)) {
      throw new HttpStatusError(403, 'Forbidden static asset path');
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPathname);
    } catch {
      throw new HttpStatusError(400, 'Malformed static asset path');
    }

    const relativeTarget =
      decodedPath === '/' || decodedPath === '' ? 'index.html' : decodedPath.replace(/^\/+/, '');

    if (
      relativeTarget.includes('\0') ||
      relativeTarget.includes('\\') ||
      relativeTarget.includes(':') ||
      relativeTarget.startsWith('..') ||
      relativeTarget.split('/').includes('..') ||
      path.isAbsolute(relativeTarget) ||
      path.win32.isAbsolute(relativeTarget)
    ) {
      throw new HttpStatusError(403, 'Forbidden static asset path');
    }

    for (const baseDir of this.staticDirs) {
      const candidate = path.resolve(baseDir, relativeTarget);
      if (!isPathStrictlyInsideDir(candidate, baseDir)) {
        throw new HttpStatusError(403, 'Forbidden static asset path');
      }
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const ext = path.extname(candidate).toLowerCase();
          const mime = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
          res.setHeader('Content-Type', mime);
          res.setHeader('Cache-Control', 'no-cache');
          if (ext === '.html') {
            res.setHeader(
              'Content-Security-Policy',
              "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
            );
          } else if (ext === '.svg') {
            res.setHeader('Content-Security-Policy', SANDBOXED_ASSET_CSP);
          }
          res.statusCode = 200;
          if (headOnly) {
            res.end();
            return;
          }
          const content = await fs.promises.readFile(candidate);
          res.end(content);
          return;
        }
      } catch (err) {
        if (err instanceof HttpStatusError) {
          throw err;
        }
      }
    }

    // SPA route fallback for clean non-file frontend routes
    if (!path.extname(relativeTarget)) {
      for (const baseDir of this.staticDirs) {
        const indexFile = path.resolve(baseDir, 'index.html');
        if (
          isPathStrictlyInsideDir(indexFile, baseDir) &&
          fs.existsSync(indexFile) &&
          fs.statSync(indexFile).isFile()
        ) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
          );
          res.statusCode = 200;
          if (headOnly) {
            res.end();
            return;
          }
          res.end(await fs.promises.readFile(indexFile));
          return;
        }
      }
    }

    throw new HttpStatusError(404, `Static asset not found: ${decodedPath}`);
  }

  private async routeApiRequest(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // 1. Overview
    if (pathname === '/api/overview' && method === 'GET') {
      const overview = await this.buildOverviewPayload();
      this.sendJson(res, 200, overview);
      return;
    }

    // 2. Soul Static Assets (Gate 4: Strict Traversal Containment)
    if (pathname.startsWith('/api/soul/assets/sticker/') && method === 'GET') {
      const rawEmotion = pathname.slice('/api/soul/assets/sticker/'.length);
      await this.handleGetStickerAsset(rawEmotion, res);
      return;
    }

    if (pathname === '/api/soul/assets/pixel-meta' && method === 'GET') {
      const meta = await this.buildPixelAvatarMeta();
      this.sendJson(res, 200, { ok: true, ...meta });
      return;
    }

    if (pathname === '/api/soul/assets/pixel-spritesheet' && method === 'GET') {
      await this.handleGetPixelSpritesheet(res);
      return;
    }

    // 3. Secrets & Config & LLM Test
    if (pathname === '/api/secrets' && method === 'GET') {
      const data = buildGroupedSecretsResponse(this.requireConfigService(), this.liveEnv);
      this.sendJson(res, 200, { ok: true, ...data });
      return;
    }

    if (pathname === '/api/secrets' && method === 'PUT') {
      const body = await this.readJsonBody(req);
      let updated;
      try {
        updated = applySecretsUpdate(this.requireConfigService(), body, this.liveEnv);
      } catch (err) {
        throw new HttpStatusError(400, err instanceof Error ? err.message : String(err));
      }
      this.sendJson(res, 200, { ok: true, ...updated });
      return;
    }

    if (pathname === '/api/config' && method === 'GET') {
      const cfgSvc = this.requireConfigService();
      this.sendJson(res, 200, {
        ok: true,
        editable: Boolean(cfgSvc.getConfigPath()),
        config: sanitizeConfigForClient(cfgSvc.get()),
      });
      return;
    }

    if (pathname === '/api/config' && method === 'PATCH') {
      const body = await this.readJsonBody(req);
      const rawPatch =
        body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
          ? (body.patch as Record<string, unknown>)
          : body;
      const updated = await this.handlePatchConfig(rawPatch);
      this.sendJson(res, 200, {
        ok: true,
        config: sanitizeConfigForClient(updated),
      });
      return;
    }

    if (pathname === '/api/llm/test-slot' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const testRes = await this.handleTestLlmSlot(body);
      this.sendJson(res, 200, testRes);
      return;
    }

    // 4. WebChat
    if (pathname === '/api/chat/send' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const result = await this.handleWebChatSend(body);
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/chat/history' && method === 'GET') {
      const chatId = url.searchParams.get('chatId')?.trim() || 'webui-local';
      const messages = this.getWebChatHistory(chatId);
      this.sendJson(res, 200, { ok: true, chatId, messages });
      return;
    }

    if (pathname === '/api/chat/clear' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const chatId =
        typeof body.chatId === 'string' && body.chatId.trim()
          ? body.chatId.trim()
          : 'webui-local';
      this.ctx.get(KIMINO_BUTLER_SERVICE)?.clearSessionHistory('webui', chatId);
      this.chatTranscripts.delete(chatId);
      this.sendJson(res, 200, { ok: true, chatId });
      return;
    }

    // 5. IM Channels & WeChat QR SVG Login
    if (pathname === '/api/channels/approve-pairing' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const approved = this.handleApproveChannelPairing(body);
      this.sendJson(res, 200, approved);
      return;
    }

    if (pathname === '/api/channels/weixin/qr/start' && method === 'POST') {
      const qr = await this.weixinQrManager.startQrLogin();
      this.sendJson(res, 200, qr);
      return;
    }

    if (pathname === '/api/channels/weixin/qr/status' && method === 'GET') {
      const pollParam = url.searchParams.get('poll');
      const shouldPoll = pollParam !== '0' && pollParam !== 'false';
      const qr = await this.weixinQrManager.getQrStatus({ poll: shouldPoll });
      this.sendJson(res, 200, qr);
      return;
    }

    // 6. Approvals
    if (pathname === '/api/approvals' && method === 'GET') {
      const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
      this.sendJson(res, 200, {
        ok: true,
        pending: approvalSvc ? approvalSvc.listPendingTickets() : [],
      });
      return;
    }

    const approvalResolveMatch = /^\/api\/approvals\/([^/]+)\/resolve$/.exec(pathname);
    if (approvalResolveMatch && method === 'POST') {
      const token = safeDecodeSegment(approvalResolveMatch[1]!);
      const body = await this.readJsonBody(req);
      const resolved = await this.handleResolveApprovalTicket(token, body);
      this.sendJson(res, 200, resolved);
      return;
    }

    // 7. External Coding Agent Workers
    if (pathname === '/api/workers/projects' && method === 'GET') {
      const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
      const projects = workersSvc
        ? await workersSvc.listProjects()
        : this.getConfig().workers.projects;
      this.sendJson(res, 200, {
        ok: true,
        mounted: Boolean(workersSvc),
        projects,
      });
      return;
    }

    if (pathname === '/api/workers/tasks' && method === 'GET') {
      const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
      const projectId = url.searchParams.get('projectId')?.trim() || undefined;
      const statesRaw = url.searchParams.get('states')?.trim();
      const states = statesRaw
        ? statesRaw
            .split(',')
            .map((s) => s.trim())
            .filter((s): s is WorkerTaskState =>
              (WORKER_TASK_STATES as readonly string[]).includes(s),
            )
        : undefined;

      const tasks = workersSvc
        ? await workersSvc.listTasks({
            ...(projectId ? { projectId } : {}),
            ...(states && states.length > 0 ? { states } : {}),
          })
        : [];
      this.sendJson(res, 200, {
        ok: true,
        mounted: Boolean(workersSvc),
        tasks,
      });
      return;
    }

    if (pathname === '/api/workers/delegate' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const asyncRequested = isAsyncWorkerRequested(url, body);
      const { task, executedAsync } = await this.handleWorkerDelegate(body, asyncRequested);
      this.sendJson(res, executedAsync ? 202 : 200, {
        ok: true,
        ...(executedAsync ? { async: true } : {}),
        task,
      });
      return;
    }

    const workerActionMatch =
      /^\/api\/workers\/tasks\/([^/]+)\/(plan-decision|reply|merge|keep|discard)$/.exec(pathname);
    if (workerActionMatch && method === 'POST') {
      const taskId = safeDecodeSegment(workerActionMatch[1]!);
      const action = workerActionMatch[2]!;
      const body = await this.readJsonBody(req);
      const asyncRequested = isAsyncWorkerRequested(url, body);
      const { task, executedAsync } = await this.handleWorkerTaskAction(
        taskId,
        action,
        body,
        asyncRequested,
      );
      this.sendJson(res, executedAsync ? 202 : 200, {
        ok: true,
        ...(executedAsync ? { async: true } : {}),
        task,
      });
      return;
    }

    // 8. Todos
    if (pathname === '/api/todos' && method === 'GET') {
      const todoSvc = this.ctx.get(KIMINO_SERVICES.TODO);
      const filter = this.parseTodoListFilter(url);
      const todos = todoSvc ? await todoSvc.list(filter) : [];
      this.sendJson(res, 200, {
        ok: true,
        mounted: Boolean(todoSvc),
        todos,
      });
      return;
    }

    if (pathname === '/api/todos' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const todo = await this.handleCreateTodo(body);
      this.sendJson(res, 201, { ok: true, todo });
      return;
    }

    const todoActionMatch = /^\/api\/todos\/([^/]+)\/(complete|snooze|cancel)$/.exec(pathname);
    if (todoActionMatch && method === 'POST') {
      const todoId = safeDecodeSegment(todoActionMatch[1]!);
      const action = todoActionMatch[2]!;
      const body = await this.readJsonBody(req);
      const todo = await this.handleTodoAction(todoId, action, body);
      this.sendJson(res, 200, { ok: true, todo });
      return;
    }

    // 9. Knowledge Vault
    if (pathname === '/api/knowledge/search' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
      const limitParam = Number(url.searchParams.get('limit') ?? '10');
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(50, limitParam) : 10;
      const knowledgeSvc = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
      const hits = knowledgeSvc && q ? await knowledgeSvc.search(q, { limit }) : [];
      this.sendJson(res, 200, {
        ok: true,
        mounted: Boolean(knowledgeSvc),
        query: q,
        hits,
      });
      return;
    }

    if (pathname === '/api/knowledge/clip' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const doc = await this.handleKnowledgeClip(body);
      this.sendJson(res, 200, { ok: true, document: doc });
      return;
    }

    if (pathname === '/api/knowledge/note' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const doc = await this.handleKnowledgeNote(body);
      this.sendJson(res, 201, { ok: true, document: doc });
      return;
    }

    // 10. Subscriptions (ACG Radar, Financial Billing, Feeds)
    if (pathname === '/api/subscriptions/summary' && method === 'GET') {
      const summary = this.buildSubscriptionsSummary();
      this.sendJson(res, 200, { ok: true, ...summary });
      return;
    }

    if (pathname === '/api/subscriptions/acg/poll' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const acgSvc = this.ctx.get(KIMINO_ACG_RADAR_SERVICE);
      if (!acgSvc) {
        throw new HttpStatusError(503, 'ACG 情报雷达服务 (kimino.acgRadar) 未挂载');
      }
      const game = typeof body.game === 'string' && body.game.trim() ? body.game.trim() : undefined;
      const result = game
        ? await acgSvc.pollGame(game as AcgGameId)
        : await acgSvc.pollAll();
      this.sendJson(res, 200, { ok: true, result });
      return;
    }

    if (pathname === '/api/subscriptions/billing' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const created = await this.handleUpsertBillingSubscription(body);
      this.sendJson(res, 200, created);
      return;
    }

    // 11. Soul Vault & Nightly Dream
    if (pathname === '/api/soul' && method === 'GET') {
      const soulPayload = await this.handleGetSoul();
      this.sendJson(res, 200, soulPayload);
      return;
    }

    if (pathname === '/api/soul/profile' && method === 'PUT') {
      const body = await this.readJsonBody(req);
      const updated = await this.handleUpdateSoulProfile(body);
      this.sendJson(res, 200, updated);
      return;
    }

    if (pathname === '/api/soul/propose-patch' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const proposal = await this.handleProposeSoulPatch(body);
      this.sendJson(res, 200, { ok: true, proposal });
      return;
    }

    if (pathname === '/api/soul/apply-patch' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const applied = await this.handleApplySoulPatch(body);
      this.sendJson(res, 200, applied);
      return;
    }

    if (pathname === '/api/soul/dream' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
      if (!soulSvc) {
        throw new HttpStatusError(503, 'Soul 服务 (kimino.soul) 未挂载');
      }
      const targetDate =
        typeof body.targetDate === 'string' && body.targetDate.trim()
          ? body.targetDate.trim()
          : undefined;
      const dream = await soulSvc.runNightlyDream(targetDate);
      this.sendJson(res, 200, { ok: true, ...dream });
      return;
    }

    throw new HttpStatusError(404, `API endpoint not found: ${method} ${pathname}`);
  }

  private async buildOverviewPayload(): Promise<Record<string, unknown>> {
    const cfgSvc = this.requireConfigService();
    const cfg = cfgSvc.get();
    const displayName = this.getDisplayName();

    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    const attentionSvc = this.ctx.get(KIMINO_SERVICES.ATTENTION);
    const healthSvc = this.ctx.get(KIMINO_SERVICES.HEALTH);
    const channelsSvc = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
    const todoSvc = this.ctx.get(KIMINO_SERVICES.TODO);
    const acgSvc = this.ctx.get(KIMINO_ACG_RADAR_SERVICE);
    const billingSvc = this.ctx.get(KIMINO_BILLING_SERVICE);
    const feedsSvc = this.ctx.get(KIMINO_FEEDS_SERVICE);

    const runtimeState = soulSvc
      ? await soulSvc.getRuntimeState()
      : {
          chattiness: cfg.attention.defaultChattiness,
          pixelState: 'idle_gaze' as SoulPixelState,
          unansweredCasualCount: 0,
          updatedAt: new Date().toISOString(),
        };

    const pixelState = runtimeState.pixelState;
    const pixelBadge = SOUL_PIXEL_BADGES[pixelState];
    const chattiness = attentionSvc ? attentionSvc.getChattiness() : runtimeState.chattiness;
    const quietHoursActive = attentionSvc ? attentionSvc.isQuietHours() : false;

    const { llmReady } = buildGroupedSecretsResponse(cfgSvc, this.liveEnv);

    let weixinQuickStatus: Record<string, unknown> | undefined;
    try {
      const wxRes = await this.weixinQrManager.getQrStatus({ poll: false });
      weixinQuickStatus = wxRes.status as unknown as Record<string, unknown>;
    } catch {
      weixinQuickStatus = undefined;
    }

    const resolveChannelAllowlist = (
      channelId: ManagedImChannelId,
      configList: readonly string[],
    ): string[] => {
      return channelsSvc ? channelsSvc.listAllowedSenders(channelId) : [...configList];
    };

    const channelsOverview = [
      {
        id: 'feishu',
        configKey: 'feishu',
        label: '飞书 (Feishu)',
        enabled: cfg.channels.feishu.enabled,
        adapterRegistered: Boolean(channelsSvc?.getAdapter('feishu')),
        credentialsConfigured: Boolean(
          cfg.channels.feishu.appId.trim() && cfg.channels.feishu.appSecret.trim(),
        ),
        allowedSenderIds: resolveChannelAllowlist(
          'feishu',
          cfg.channels.feishu.allowedSenderIds,
        ),
      },
      {
        id: 'telegram',
        configKey: 'telegram',
        label: 'Telegram',
        enabled: cfg.channels.telegram.enabled,
        adapterRegistered: Boolean(channelsSvc?.getAdapter('telegram')),
        credentialsConfigured: Boolean(cfg.channels.telegram.botToken.trim()),
        allowedSenderIds: resolveChannelAllowlist(
          'telegram',
          cfg.channels.telegram.allowedSenderIds,
        ),
      },
      {
        id: 'weixin-official',
        configKey: 'weixinOfficial',
        label: '微信官方助手 (Weixin Official)',
        enabled: cfg.channels.weixinOfficial.enabled,
        adapterRegistered: Boolean(channelsSvc?.getAdapter('weixin-official')),
        credentialsConfigured:
          weixinQuickStatus?.state === 'authenticated' ||
          fs.existsSync(expandHomePath(cfg.channels.weixinOfficial.sessionFile)),
        allowedSenderIds: resolveChannelAllowlist(
          'weixin-official',
          cfg.channels.weixinOfficial.allowedSenderIds,
        ),
        ...(weixinQuickStatus ? { loginStatus: weixinQuickStatus } : {}),
      },
      {
        id: 'qq-official',
        configKey: 'qqOfficial',
        label: 'QQ 官方机器人 (QQ Official)',
        enabled: cfg.channels.qqOfficial.enabled,
        adapterRegistered: Boolean(channelsSvc?.getAdapter('qq-official')),
        credentialsConfigured: Boolean(
          cfg.channels.qqOfficial.appId.trim() && cfg.channels.qqOfficial.clientSecret.trim(),
        ),
        allowedSenderIds: resolveChannelAllowlist(
          'qq-official',
          cfg.channels.qqOfficial.allowedSenderIds,
        ),
      },
    ];

    const allWorkerTasks = workersSvc ? await workersSvc.listTasks() : [];
    const activeWorkers = allWorkerTasks.filter(
      (t) => t.state !== 'completed' && t.state !== 'failed' && t.state !== 'cancelled',
    );
    const pendingApprovals = approvalSvc ? approvalSvc.listPendingTickets() : [];

    // P2-4: Decouple full-collection totals from preview slices (`limit: 50` / `limit: 30`)
    const allTodos = todoSvc ? await todoSvc.list() : [];
    const openTodosCount = allTodos.filter(
      (t) => t.status === 'todo' || t.status === 'doing',
    ).length;
    const doneTodosCount = allTodos.filter((t) => t.status === 'done').length;
    const recentTodosPreview = allTodos.slice(0, 50);

    const allAcgEvents = acgSvc ? acgSvc.listEvents() : [];
    const acgCodesCount = allAcgEvents.reduce((acc, ev) => acc + ev.codes.length, 0);
    const recentAcgPreview = allAcgEvents.slice(0, 30);

    const burnRate = billingSvc
      ? billingSvc.analyzeBurnRate()
      : {
          baseCurrency: cfg.billing.defaultCurrency,
          monthlyTotal: 0,
          yearlyTotal: 0,
          activeCount: 0,
          pausedCount: 0,
          cancelledCount: 0,
          byCurrency: [],
          items: [],
        };

    const feedEntries = feedsSvc ? feedsSvc.listEntries() : [];
    const highValueFeeds = feedEntries.filter((f) => f.passedStage1).length;

    let diagnostics: Record<string, unknown> | undefined;
    if (this.options.diagnosticsProvider) {
      try {
        diagnostics = await this.options.diagnosticsProvider();
      } catch (err) {
        diagnostics = {
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return {
      ok: true,
      displayName,
      timezone: cfg.timezone,
      locale: cfg.locale,
      soul: {
        displayName,
        name: cfg.soul.name?.trim() || displayName,
        writeLock: cfg.soul.writeLock,
        pixelState,
        pixelBadge,
        chattiness,
        quietHoursActive,
        quietHours: cfg.attention.quietHours,
        ...(runtimeState.lastActiveChannel
          ? { lastActiveChannel: runtimeState.lastActiveChannel }
          : {}),
        ...(runtimeState.lastUserInteractionAt
          ? { lastUserInteractionAt: runtimeState.lastUserInteractionAt }
          : {}),
        unansweredCasualCount: runtimeState.unansweredCasualCount,
      },
      llmKeyStatus: llmReady,
      llmSlots: {
        chat: {
          ...cfg.llm.slots.chat,
          baseUrl: redactUrlCredentials(cfg.llm.slots.chat.baseUrl),
        },
        fast: {
          ...cfg.llm.slots.fast,
          baseUrl: redactUrlCredentials(cfg.llm.slots.fast.baseUrl),
        },
        dream: {
          ...cfg.llm.slots.dream,
          baseUrl: redactUrlCredentials(cfg.llm.slots.dream.baseUrl),
        },
      },
      health: healthSvc ? healthSvc.listHealth() : [],
      channels: channelsOverview,
      activeWorkers,
      recentWorkers: allWorkerTasks.slice(0, 10),
      recentTodos: recentTodosPreview,
      recentAcgEvents: recentAcgPreview,
      pendingApprovals,
      stats: {
        todos: {
          total: allTodos.length,
          open: openTodosCount,
          done: doneTodosCount,
        },
        acg: {
          totalEvents: allAcgEvents.length,
          codesCount: acgCodesCount,
        },
        billing: {
          activeCount: burnRate.activeCount,
          monthlyTotal: burnRate.monthlyTotal,
          yearlyTotal: burnRate.yearlyTotal,
          baseCurrency: burnRate.baseCurrency,
        },
        feeds: {
          totalEntries: feedEntries.length,
          highValueCount: highValueFeeds,
        },
      },
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    };
  }

  private async handleGetStickerAsset(rawEmotion: string, res: ServerResponse): Promise<void> {
    if (rawEmotion.includes('/') || rawEmotion.includes('\\') || rawEmotion.includes('..')) {
      throw new HttpStatusError(403, 'Forbidden sticker emotion tag');
    }
    const emotion = safeDecodeSegment(rawEmotion);
    if (!(SOUL_EMOTION_TAGS as readonly string[]).includes(emotion)) {
      throw new HttpStatusError(403, `Disallowed sticker emotion tag: "${emotion}"`);
    }

    const typedEmotion = emotion as SoulEmotionTag;
    const cfg = this.getConfig();
    const portraitDir = path.resolve(expandHomePath(cfg.soul.assets.portraitDir));
    const configuredFileName = cfg.soul.assets.stickers[typedEmotion]?.trim();
    if (configuredFileName) {
      if (
        configuredFileName.includes('\0') ||
        (process.platform !== 'win32' && path.win32.isAbsolute(configuredFileName))
      ) {
        throw new HttpStatusError(403, 'Forbidden: sticker path escapes portraitDir');
      }
      const normalizedRel = path.isAbsolute(configuredFileName)
        ? configuredFileName
        : configuredFileName.replace(/\\/g, '/');
      const checkPath = path.resolve(portraitDir, normalizedRel);
      if (!isPathStrictlyInsideDir(checkPath, portraitDir)) {
        throw new HttpStatusError(403, 'Forbidden: sticker path escapes portraitDir');
      }
      if (!ALLOWED_SOUL_IMAGE_EXTENSIONS.has(path.extname(checkPath).toLowerCase())) {
        throw new HttpStatusError(403, 'Forbidden: unsupported sticker image extension');
      }
    }

    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    const stickerPath = soulSvc
      ? soulSvc.resolveStickerPath(typedEmotion)
      : (() => {
          if (!configuredFileName) return undefined;
          const normalizedRel = path.isAbsolute(configuredFileName)
            ? configuredFileName
            : configuredFileName.replace(/\\/g, '/');
          const candidate = path.resolve(portraitDir, normalizedRel);
          if (!isPathStrictlyInsideDir(candidate, portraitDir)) {
            throw new HttpStatusError(403, 'Forbidden: sticker path escapes portraitDir');
          }
          return fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            ? candidate
            : undefined;
        })();

    if (!stickerPath) {
      throw new HttpStatusError(404, `Sticker image not found for "${typedEmotion}"`);
    }

    if (!isPathStrictlyInsideDir(stickerPath, portraitDir)) {
      throw new HttpStatusError(403, 'Forbidden: sticker path escapes portraitDir');
    }
    if (!ALLOWED_SOUL_IMAGE_EXTENSIONS.has(path.extname(stickerPath).toLowerCase())) {
      throw new HttpStatusError(403, 'Forbidden: unsupported sticker image extension');
    }

    const bytes = await fs.promises.readFile(stickerPath);
    res.setHeader('Content-Type', inferImageMimeType(stickerPath));
    res.setHeader('Content-Security-Policy', SANDBOXED_ASSET_CSP);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.statusCode = 200;
    res.end(bytes);
  }

  private resolveValidatedPixelAvatarFiles(): {
    configured: boolean;
    meta?: Record<string, unknown>;
    spritesheetFile?: string;
  } {
    const cfg = this.getConfig();
    const pixelAvatarDir = path.resolve(expandHomePath(cfg.soul.assets.pixelAvatarDir));
    const petJsonPath = path.resolve(pixelAvatarDir, 'pet.json');

    if (!isPathStrictlyInsideDir(petJsonPath, pixelAvatarDir)) {
      throw new HttpStatusError(403, 'Forbidden pixelAvatarDir configuration');
    }

    if (!fs.existsSync(petJsonPath) || !fs.statSync(petJsonPath).isFile()) {
      return { configured: false };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(petJsonPath, 'utf8'));
    } catch {
      throw new HttpStatusError(400, 'Invalid JSON in pet.json');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpStatusError(400, 'pet.json root must be a JSON object');
    }

    const meta = parsed as Record<string, unknown>;
    const declaredSpritesheet =
      typeof meta.spritesheetPath === 'string'
        ? meta.spritesheetPath.trim()
        : typeof meta.spritesheet === 'string'
          ? meta.spritesheet.trim()
          : 'spritesheet.webp';

    if (
      !declaredSpritesheet ||
      declaredSpritesheet.includes('\0') ||
      (process.platform !== 'win32' && path.win32.isAbsolute(declaredSpritesheet))
    ) {
      throw new HttpStatusError(403, 'Forbidden: invalid spritesheetPath in pet.json');
    }

    const normalizedSpriteRef = path.isAbsolute(declaredSpritesheet)
      ? declaredSpritesheet
      : declaredSpritesheet.replace(/\\/g, '/');
    const resolvedSpritesheet = path.resolve(pixelAvatarDir, normalizedSpriteRef);
    if (!isPathStrictlyInsideDir(resolvedSpritesheet, pixelAvatarDir)) {
      throw new HttpStatusError(
        403,
        'Forbidden: spritesheetPath in pet.json escapes pixelAvatarDir',
      );
    }
    if (!ALLOWED_SOUL_IMAGE_EXTENSIONS.has(path.extname(resolvedSpritesheet).toLowerCase())) {
      throw new HttpStatusError(
        403,
        'Forbidden: unsupported pixel avatar spritesheet extension',
      );
    }

    const spriteExists =
      fs.existsSync(resolvedSpritesheet) && fs.statSync(resolvedSpritesheet).isFile();

    // Strip any raw path clues before sending metadata to client
    const sanitizedMeta: Record<string, unknown> = { ...meta };
    delete sanitizedMeta.spritesheetPath;

    return {
      configured: spriteExists,
      meta: sanitizedMeta,
      ...(spriteExists ? { spritesheetFile: resolvedSpritesheet } : {}),
    };
  }

  private async buildPixelAvatarMeta(): Promise<PixelAvatarMetaResponse> {
    const cfg = this.getConfig();
    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    const attentionSvc = this.ctx.get(KIMINO_SERVICES.ATTENTION);
    const runtimeState = soulSvc
      ? await soulSvc.getRuntimeState()
      : {
          pixelState: 'idle_gaze' as SoulPixelState,
          chattiness: cfg.attention.defaultChattiness,
        };

    const pixelState = runtimeState.pixelState;
    const badge = SOUL_PIXEL_BADGES[pixelState];
    const chattiness = attentionSvc ? attentionSvc.getChattiness() : runtimeState.chattiness;
    const validated = this.resolveValidatedPixelAvatarFiles();

    return {
      configured: validated.configured,
      pixelState,
      badge,
      chattiness,
      ...(validated.configured
        ? { spritesheetUrl: '/api/soul/assets/pixel-spritesheet' }
        : {}),
      ...(validated.meta ? { meta: validated.meta } : {}),
    };
  }

  private async handleGetPixelSpritesheet(res: ServerResponse): Promise<void> {
    const validated = this.resolveValidatedPixelAvatarFiles();
    if (!validated.configured || !validated.spritesheetFile) {
      throw new HttpStatusError(404, 'Pixel avatar spritesheet is not configured');
    }
    const bytes = await fs.promises.readFile(validated.spritesheetFile);
    res.setHeader('Content-Type', inferImageMimeType(validated.spritesheetFile));
    res.setHeader('Content-Security-Policy', SANDBOXED_ASSET_CSP);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.statusCode = 200;
    res.end(bytes);
  }

  private assertNoRestrictedFilesystemOrBinaryPatch(patch: Record<string, unknown>): void {
    const asRecord = (val: unknown): Record<string, unknown> | undefined =>
      val && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : undefined;

    const soul = asRecord(patch.soul);
    if (soul && ('assets' in soul || 'writeLock' in soul)) {
      throw new HttpStatusError(
        403,
        'soul.assets and soul.writeLock cannot be modified via WebUI HTTP API',
      );
    }

    const embLocal = asRecord(asRecord(patch.embedding)?.local);
    if (embLocal && 'modelDir' in embLocal) {
      throw new HttpStatusError(
        403,
        'embedding.local.modelDir cannot be modified via WebUI HTTP API',
      );
    }

    const speech = asRecord(patch.speech);
    if (speech && ('ffmpegBin' in speech || 'local' in speech)) {
      throw new HttpStatusError(
        403,
        'speech binary/model paths cannot be modified via WebUI HTTP API',
      );
    }

    const wx = asRecord(asRecord(patch.channels)?.weixinOfficial);
    if (wx && 'sessionFile' in wx) {
      throw new HttpStatusError(
        403,
        'channels.weixinOfficial.sessionFile cannot be modified via WebUI HTTP API',
      );
    }

    const workers = asRecord(patch.workers);
    if (
      workers &&
      ('worktreeRoot' in workers ||
        'scratchRoot' in workers ||
        'projectsRegistryPath' in workers ||
        'drivers' in workers ||
        'projects' in workers)
    ) {
      throw new HttpStatusError(
        403,
        'workers filesystem roots and driver executables cannot be modified via WebUI HTTP API',
      );
    }
  }

  private async handlePatchConfig(rawPatch: Record<string, unknown>): Promise<KiminoConfig> {
    const cfgSvc = this.requireConfigService();
    const filteredPatch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(rawPatch)) {
      if (!ALLOWED_CONFIG_PATCH_SECTIONS.has(key)) {
        throw new HttpStatusError(400, `Config section "${key}" cannot be patched via WebUI`);
      }
      filteredPatch[key] = value;
    }

    this.assertNoRestrictedFilesystemOrBinaryPatch(filteredPatch);

    const strippedPatch = stripMaskedPlaceholdersFromPatch(filteredPatch);
    if (Object.keys(strippedPatch).length === 0) {
      return cfgSvc.get();
    }

    const configPath = cfgSvc.getConfigPath();
    const existingRawYaml =
      configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const cleanedPatch = preserveExistingYamlArraySecrets(existingRawYaml, strippedPatch);

    // P1-7: Track channels whose `allowedSenderIds` was explicitly patched so removed IDs
    // are pruned from `paired-allowlist.json` and immediately revoked in `kimino.channels`.
    const explicitlyPatchedAllowlists: Array<{
      yamlKey: ManagedChannelYamlKey;
      channelId: ManagedImChannelId;
    }> = [];
    if (
      cleanedPatch.channels &&
      typeof cleanedPatch.channels === 'object' &&
      !Array.isArray(cleanedPatch.channels)
    ) {
      const channelsPatchObj = cleanedPatch.channels as Record<string, unknown>;
      for (const [yamlKey, channelId] of YAML_KEY_TO_CHANNEL) {
        const chEntry = channelsPatchObj[yamlKey];
        if (
          chEntry &&
          typeof chEntry === 'object' &&
          !Array.isArray(chEntry) &&
          Array.isArray((chEntry as Record<string, unknown>).allowedSenderIds)
        ) {
          explicitlyPatchedAllowlists.push({ yamlKey, channelId });
        }
      }
    }

    try {
      const updated = cfgSvc.updateYamlPatch(cleanedPatch);

      if (explicitlyPatchedAllowlists.length > 0) {
        const allowlistFilePath = this.resolveAllowlistFilePath();
        const channelsSvc = this.ctx.get(KIMINO_SERVICES.CHANNELS);
        for (const { yamlKey, channelId } of explicitlyPatchedAllowlists) {
          const nextIds = updated.channels[yamlKey].allowedSenderIds;
          if (allowlistFilePath) {
            prunePersistedAllowlistForChannelFile(allowlistFilePath, channelId, nextIds);
          }
          channelsSvc?.replaceAllowlist(channelId, nextIds);
        }
      }

      // Keep live AttentionGate chattiness in sync if `attention.defaultChattiness` was updated
      const attPatch = cleanedPatch.attention as Record<string, unknown> | undefined;
      if (
        attPatch &&
        typeof attPatch.defaultChattiness === 'number' &&
        (CHATTINESS_TIERS as readonly number[]).includes(attPatch.defaultChattiness)
      ) {
        await this.ctx
          .get(KIMINO_SERVICES.ATTENTION)
          ?.setChattiness(attPatch.defaultChattiness as ChattinessTier)
          .catch(() => undefined);
      }
      return updated;
    } catch (err) {
      throw new HttpStatusError(400, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleTestLlmSlot(
    body: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    slot: LLMSlot;
    provider: string;
    model: string;
    latencyMs: number;
    reply?: string;
    error?: string;
  }> {
    const rawSlot = typeof body.slot === 'string' ? body.slot.trim() : '';
    if (!(LLM_SLOTS as readonly string[]).includes(rawSlot)) {
      throw new HttpStatusError(400, `Invalid LLM slot "${rawSlot}" (expected chat | fast | dream)`);
    }
    const slot = rawSlot as LLMSlot;
    const slotCfg = this.getConfig().llm.slots[slot];
    const llm = this.ctx.get(KIMINO_SERVICES.LLM);

    if (!llm) {
      return {
        ok: false,
        slot,
        provider: slotCfg.provider,
        model: slotCfg.model,
        latencyMs: 0,
        error: 'LLM 路由服务 (kimino.llm) 当前未挂载',
      };
    }

    const started = performance.now();
    try {
      const response = await llm.generate({
        slot,
        temperature: 0,
        maxTokens: 64,
        messages: [
          {
            role: 'user',
            content: '连通性自检：请仅回复 OK。',
          },
        ],
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      return {
        ok: true,
        slot,
        provider: response.provider || slotCfg.provider,
        model: response.model || slotCfg.model,
        latencyMs,
        reply: response.text.trim() || 'OK',
      };
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      return {
        ok: false,
        slot,
        provider: slotCfg.provider,
        model: slotCfg.model,
        latencyMs,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private getWebChatHistory(chatId: string): WebChatMessageItem[] {
    const existing = this.chatTranscripts.get(chatId);
    if (existing && existing.length > 0) {
      return existing.map((m) => structuredClone(m));
    }
    const butler = this.ctx.get(KIMINO_BUTLER_SERVICE);
    if (!butler) {
      return [];
    }
    const rawHistory = butler.getSessionHistory('webui', chatId);
    return rawHistory
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m, idx) => ({
        id: `hist_${idx}`,
        role: m.role as 'user' | 'assistant',
        text: m.content,
        timestamp: new Date().toISOString(),
      }));
  }

  private async handleWebChatSend(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      throw new HttpStatusError(400, '消息内容不能为空');
    }
    const chatId =
      typeof body.chatId === 'string' && body.chatId.trim()
        ? body.chatId.trim()
        : 'webui-local';
    const senderId =
      typeof body.senderId === 'string' && body.senderId.trim()
        ? body.senderId.trim()
        : 'webui-local';

    const butler = this.ctx.get(KIMINO_BUTLER_SERVICE);
    if (!butler) {
      throw new HttpStatusError(503, '对话核心服务 (kimino.butler) 未挂载');
    }

    const userMsg: WebChatMessageItem = {
      id: `msg_${randomUUID()}`,
      role: 'user',
      text,
      timestamp: new Date().toISOString(),
    };

    const turn = await butler.handleTurn({
      channel: 'webui',
      chatId,
      senderId,
      text,
      deliverToChannel: false,
    });

    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    const hasStickerAsset = turn.emotionSticker
      ? Boolean(turn.resolvedStickerPath ?? soulSvc?.resolveStickerPath(turn.emotionSticker))
      : false;
    const stickerUrl =
      turn.emotionSticker && hasStickerAsset
        ? `/api/soul/assets/sticker/${encodeURIComponent(turn.emotionSticker)}`
        : undefined;

    const pixelBadge = SOUL_PIXEL_BADGES[turn.pixelStateBadge];

    const assistantMsg: WebChatMessageItem = {
      id: `msg_${randomUUID()}`,
      role: 'assistant',
      text: turn.replyText,
      timestamp: new Date().toISOString(),
      kind: turn.kind,
      pixelStateBadge: turn.pixelStateBadge,
      pixelBadge,
      ...(turn.emotionSticker ? { emotionSticker: turn.emotionSticker } : {}),
      ...(stickerUrl ? { stickerUrl } : {}),
      toolCallsExecuted: turn.toolCallsExecuted,
      ...(turn.outboundMessage.approvalPrompt
        ? { approvalPrompt: turn.outboundMessage.approvalPrompt }
        : {}),
    };

    const transcript = this.chatTranscripts.get(chatId) ?? [];
    transcript.push(userMsg, assistantMsg);
    if (transcript.length > 100) {
      transcript.splice(0, transcript.length - 100);
    }
    this.chatTranscripts.set(chatId, transcript);

    this.broadcastEvent('chat-message', { chatId, userMsg, assistantMsg });

    return {
      ok: true,
      chatId,
      kind: turn.kind,
      replyText: turn.replyText,
      pixelStateBadge: turn.pixelStateBadge,
      pixelBadge,
      ...(turn.emotionSticker ? { emotionSticker: turn.emotionSticker } : {}),
      ...(stickerUrl ? { stickerUrl } : {}),
      toolCallsExecuted: turn.toolCallsExecuted,
      ...(turn.outboundMessage.approvalPrompt
        ? { approvalPrompt: turn.outboundMessage.approvalPrompt }
        : {}),
      ...(turn.resolvedTicket ? { resolvedTicket: turn.resolvedTicket } : {}),
    };
  }

  private handleApproveChannelPairing(body: Record<string, unknown>): Record<string, unknown> {
    const channelRaw = typeof body.channel === 'string' ? body.channel.trim() : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';

    if (!(channelRaw in CHANNEL_YAML_KEYS)) {
      throw new HttpStatusError(
        400,
        `Unsupported IM channel "${channelRaw}" (expected feishu | telegram | weixin-official | qq-official)`,
      );
    }
    if (!/^\d{6}$/.test(code)) {
      throw new HttpStatusError(400, '配对码必须为 6 位数字');
    }

    const channel = channelRaw as ManagedImChannelId;
    const channelsSvc = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (!channelsSvc) {
      throw new HttpStatusError(503, '通道注册中心 (kimino.channels) 未挂载');
    }

    const approved = channelsSvc.approvePairingCode(channel, code);
    if (!approved) {
      throw new HttpStatusError(404, '配对码无效或已过期');
    }

    const allowlistFilePath = this.resolveAllowlistFilePath();
    let persistedToAllowlist = false;
    if (allowlistFilePath) {
      appendPersistedAllowlistEntry(allowlistFilePath, channel, approved.senderId);
      persistedToAllowlist = true;
    }

    const cfgSvc = this.requireConfigService();
    const yamlKey = CHANNEL_YAML_KEYS[channel];
    let persistedToYaml = false;

    if (cfgSvc.getConfigPath()) {
      const currentList = cfgSvc.get().channels[yamlKey].allowedSenderIds;
      const mergedList = Array.from(new Set([...currentList, approved.senderId]));
      cfgSvc.updateYamlPatch({
        channels: {
          [yamlKey]: {
            allowedSenderIds: mergedList,
          },
        },
      });
      channelsSvc.allowSender(channel, approved.senderId);
      persistedToYaml = true;
    }

    return {
      ok: true,
      channel,
      senderId: approved.senderId,
      persistedToYaml,
      persistedToAllowlist,
    };
  }

  private async handleResolveApprovalTicket(
    token: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    if (!approvalSvc) {
      throw new HttpStatusError(503, '安全审批中心 (kimino.approval) 未挂载');
    }

    const decisionRaw = typeof body.decision === 'string' ? body.decision.trim() : undefined;
    const decision: ApprovalDecision | undefined =
      decisionRaw === 'approve' || decisionRaw === 'reject' ? decisionRaw : undefined;
    const selectedOptionKey =
      typeof body.selectedOptionKey === 'string' && body.selectedOptionKey.trim()
        ? body.selectedOptionKey.trim()
        : undefined;
    const note =
      typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined;

    if (!decision && !selectedOptionKey) {
      throw new HttpStatusError(400, '必须提供 decision 或 selectedOptionKey');
    }

    const ticket = approvalSvc.resolveByCallback({
      token,
      ...(decision ? { decision } : {}),
      ...(selectedOptionKey ? { selectedOptionKey } : {}),
      channel: 'webui',
      senderId: 'webui-local',
      ...(note ? { note } : {}),
    });

    // Optional one-step execution when WebUI explicitly asks to apply a staged SOUL.md patch
    let executedSideEffect = false;
    if (
      body.applyIfSoulPatch === true &&
      ticket.actionType === 'soul_edit' &&
      ticket.status === 'approved' &&
      typeof ticket.payload.proposalId === 'string'
    ) {
      const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
      if (soulSvc) {
        await soulSvc.applySoulPatch(ticket.payload.proposalId, ticket.token);
        executedSideEffect = true;
      }
    }

    return {
      ok: true,
      ticket: approvalSvc.getTicket(token) ?? ticket,
      executedSideEffect,
    };
  }

  private mintAndApproveWebUiWorkerTicket(
    approvalSvc: ApprovalServiceContract,
    params: {
      actionType: 'worker_plan' | 'worker_merge';
      taskId: string;
      title: string;
      selectedOptionKey: 'approve' | 'merge';
      feedback?: string;
    },
  ): string {
    const minted = approvalSvc.createTicket({
      actionType: params.actionType,
      summary: `WebUI local ${params.actionType} re-authorization for task ${params.taskId} (${params.title})`,
      payload: { taskId: params.taskId },
      boundChannel: 'webui',
      boundSenderId: 'webui-local',
    });
    approvalSvc.resolveByCallback({
      token: minted.token,
      selectedOptionKey: params.selectedOptionKey,
      decision: 'approve',
      channel: 'webui',
      senderId: 'webui-local',
      ...(params.feedback ? { note: params.feedback } : {}),
    });
    return minted.token;
  }

  /**
   * Safely closes a task's pending approval ticket before `keep` / `discard` mutates the worktree,
   * tolerating expired, missing, or already-resolved/consumed tickets without throwing a 403 error.
   */
  private closeWorkerTicketSafely(
    token: string | null | undefined,
    mode: 'keep' | 'discard',
  ): void {
    if (!token) {
      return;
    }
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    if (!approvalSvc) {
      return;
    }
    try {
      const existingTicket = approvalSvc.getTicket(token);
      if (!existingTicket) {
        return;
      }
      if (existingTicket.status === 'pending') {
        approvalSvc.resolveByCallback({
          token,
          selectedOptionKey: mode === 'keep' ? 'keep_branch' : 'cancel',
          decision: mode === 'keep' ? 'approve' : 'reject',
          channel: 'webui',
          senderId: 'webui-local',
        });
      }
      if (mode === 'keep') {
        const latest = approvalSvc.getTicket(token);
        if (latest && latest.status === 'approved' && latest.actionType === 'worker_merge') {
          approvalSvc.consumeApprovedTicket(token, 'worker_merge');
        }
      }
    } catch (err) {
      if (!(err instanceof ApprovalRequiredError)) {
        throw err;
      }
    }
  }

  private async handleWorkerDelegate(
    body: Record<string, unknown>,
    asyncRequested: boolean = false,
  ): Promise<{ task: unknown; executedAsync: boolean }> {
    const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workersSvc) {
      throw new HttpStatusError(503, '外部编码代理桥接服务 (kimino.workers) 未挂载');
    }

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (!title || !instruction) {
      throw new HttpStatusError(400, '委派任务必须填写标题 (title) 与详细指令 (instruction)');
    }

    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim()
        ? body.projectId.trim()
        : undefined;
    const adHocScratch = body.adHocScratch === true;
    const driverRaw = typeof body.driver === 'string' ? body.driver.trim() : undefined;
    const driver =
      driverRaw && (WORKER_DRIVER_IDS as readonly string[]).includes(driverRaw)
        ? (driverRaw as WorkerDriverId)
        : undefined;
    const policyRaw = typeof body.policy === 'string' ? body.policy.trim() : undefined;
    const policy =
      policyRaw && (WORKER_SUPERVISION_POLICIES as readonly string[]).includes(policyRaw)
        ? (policyRaw as WorkerSupervisionPolicy)
        : undefined;

    const req: WorkerDelegateRequest = {
      title,
      instruction,
      ...(projectId ? { projectId } : {}),
      ...(adHocScratch ? { adHocScratch: true } : {}),
      ...(driver ? { driver } : {}),
      ...(policy ? { policy } : {}),
      requestedByChannel: 'webui',
      requestedBySenderId: 'webui-local',
    };

    if (asyncRequested && hasDelegateTaskAsync(workersSvc)) {
      const task = await workersSvc.delegateTaskAsync(req);
      return { task, executedAsync: true };
    }

    const task = await workersSvc.delegateTask(req);
    return { task, executedAsync: false };
  }

  private async handleWorkerTaskAction(
    taskId: string,
    action: string,
    body: Record<string, unknown>,
    asyncRequested: boolean = false,
  ): Promise<{ task: unknown; executedAsync: boolean }> {
    const workersSvc = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workersSvc) {
      throw new HttpStatusError(503, '外部编码代理桥接服务 (kimino.workers) 未挂载');
    }

    if (action === 'plan-decision') {
      const decision = typeof body.decision === 'string' ? body.decision.trim() : '';
      if (decision !== 'approve' && decision !== 'revise' && decision !== 'cancel') {
        throw new HttpStatusError(400, 'decision 必须为 approve | revise | cancel');
      }
      const feedback =
        typeof body.feedback === 'string' && body.feedback.trim()
          ? body.feedback.trim()
          : undefined;
      const suppliedToken =
        typeof body.approvalToken === 'string' && body.approvalToken.trim()
          ? body.approvalToken.trim()
          : undefined;

      const snap = await workersSvc.getTask(taskId);
      const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
      let effectiveApprovalToken: string | undefined = suppliedToken;

      if (approvalSvc) {
        if (suppliedToken && snap && suppliedToken !== snap.pendingApprovalToken) {
          const suppliedTicket = approvalSvc.getTicket(suppliedToken);
          if (
            suppliedTicket &&
            suppliedTicket.status === 'pending' &&
            suppliedTicket.actionType === 'worker_plan' &&
            (typeof suppliedTicket.payload.taskId !== 'string' ||
              suppliedTicket.payload.taskId === taskId)
          ) {
            approvalSvc.resolveByCallback({
              token: suppliedToken,
              decision: decision === 'approve' ? 'approve' : 'reject',
              selectedOptionKey: decision,
              channel: 'webui',
              senderId: 'webui-local',
              ...(feedback ? { note: feedback } : {}),
            });
          }
        } else {
          const candidateToken = suppliedToken ?? snap?.pendingApprovalToken ?? undefined;
          const existingTicket = candidateToken ? approvalSvc.getTicket(candidateToken) : undefined;

          if (existingTicket && existingTicket.status === 'pending') {
            approvalSvc.resolveByCallback({
              token: existingTicket.token,
              decision: decision === 'approve' ? 'approve' : 'reject',
              selectedOptionKey: decision,
              channel: 'webui',
              senderId: 'webui-local',
              ...(feedback ? { note: feedback } : {}),
            });
            effectiveApprovalToken = existingTicket.token;
          } else if (existingTicket && existingTicket.status === 'approved') {
            effectiveApprovalToken = existingTicket.token;
          } else if (
            snap &&
            snap.state === 'awaiting_plan_approval' &&
            (!existingTicket || existingTicket.status === 'expired')
          ) {
            // P1-6: Re-mint a fresh one-time `worker_plan` ticket bound to `taskId` when the
            // original pending ticket expired or is absent after a daemon restart.
            if (decision === 'approve') {
              effectiveApprovalToken = this.mintAndApproveWebUiWorkerTicket(approvalSvc, {
                actionType: 'worker_plan',
                taskId,
                title: snap.title,
                selectedOptionKey: 'approve',
                ...(feedback ? { feedback } : {}),
              });
            } else {
              effectiveApprovalToken = undefined;
            }
          }
        }
      }

      const planInput: {
        taskId: string;
        decision: 'approve' | 'revise' | 'cancel';
        feedback?: string;
        approvalToken?: string;
      } = {
        taskId,
        decision,
        ...(feedback ? { feedback } : {}),
        ...(effectiveApprovalToken ? { approvalToken: effectiveApprovalToken } : {}),
      };

      if (asyncRequested && hasSubmitPlanDecisionAsync(workersSvc)) {
        const task = await workersSvc.submitPlanDecisionAsync(planInput);
        return { task, executedAsync: true };
      }

      const task = await workersSvc.submitPlanDecision(planInput);
      return { task, executedAsync: false };
    }

    if (action === 'reply') {
      const message =
        typeof body.message === 'string' && body.message.trim()
          ? body.message.trim()
          : undefined;
      const approvalToken =
        typeof body.approvalToken === 'string' && body.approvalToken.trim()
          ? body.approvalToken.trim()
          : undefined;
      const decisionRaw = typeof body.decision === 'string' ? body.decision.trim() : undefined;
      const validDecisions = new Set(['approve', 'revise', 'keep_branch', 'merge', 'cancel']);
      const decision =
        decisionRaw && validDecisions.has(decisionRaw)
          ? (decisionRaw as 'approve' | 'revise' | 'keep_branch' | 'merge' | 'cancel')
          : undefined;

      // P0-3 & P0-5 Fail-Closed: Resolve cross-channel high-risk ticket as `webui`/`webui-local`
      // ONLY when an explicit `decision` (`'approve' | 'revise' | 'cancel'`) was submitted.
      // NEVER pre-approve when `decision` is omitted (`undefined`).
      if (decision === 'approve' || decision === 'revise' || decision === 'cancel') {
        const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
        if (approvalSvc) {
          const snap = await workersSvc.getTask(taskId);
          const targetToken = approvalToken ?? snap?.pendingApprovalToken ?? undefined;
          const existingTicket = targetToken ? approvalSvc.getTicket(targetToken) : undefined;
          if (
            existingTicket &&
            existingTicket.status === 'pending' &&
            existingTicket.actionType === 'worker_high_risk' &&
            typeof existingTicket.payload.taskId === 'string' &&
            existingTicket.payload.taskId.trim() === taskId &&
            (!snap?.pendingApprovalToken || existingTicket.token === snap.pendingApprovalToken)
          ) {
            approvalSvc.resolveByCallback({
              token: existingTicket.token,
              decision: decision === 'approve' ? 'approve' : 'reject',
              selectedOptionKey: decision,
              channel: 'webui',
              senderId: 'webui-local',
              ...(message ? { note: message } : {}),
            });
          }
        }
      }

      const replyPayload: WorkerUserReplyPayload = {
        taskId,
        ...(message ? { message } : {}),
        ...(approvalToken ? { approvalToken } : {}),
        ...(decision ? { decision } : {}),
      };

      if (asyncRequested && hasReplyToWorkerAsync(workersSvc)) {
        const task = await workersSvc.replyToWorkerAsync(replyPayload);
        return { task, executedAsync: true };
      }

      const task = await workersSvc.replyToWorker(replyPayload);
      return { task, executedAsync: false };
    }

    if (action === 'merge') {
      const suppliedToken =
        typeof body.approvalToken === 'string' ? body.approvalToken.trim() : '';
      const snap = await workersSvc.getTask(taskId);
      const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL);

      let effectiveToken = suppliedToken;

      if (suppliedToken && snap && suppliedToken !== snap.pendingApprovalToken) {
        if (body.resolveTicketInWebUi === true && approvalSvc) {
          const suppliedTicket = approvalSvc.getTicket(suppliedToken);
          if (
            suppliedTicket &&
            suppliedTicket.status === 'pending' &&
            suppliedTicket.actionType === 'worker_merge' &&
            typeof suppliedTicket.payload.taskId === 'string' &&
            suppliedTicket.payload.taskId.trim() === taskId
          ) {
            approvalSvc.resolveByCallback({
              token: suppliedToken,
              selectedOptionKey: 'merge',
              decision: 'approve',
              channel: 'webui',
              senderId: 'webui-local',
            });
          }
        }
      } else {
        const candidateToken = suppliedToken || snap?.pendingApprovalToken || '';
        const existingTicket =
          candidateToken && approvalSvc ? approvalSvc.getTicket(candidateToken) : undefined;

        if (existingTicket) {
          if (existingTicket.status === 'pending') {
            if (body.resolveTicketInWebUi === true && approvalSvc) {
              approvalSvc.resolveByCallback({
                token: existingTicket.token,
                selectedOptionKey: 'merge',
                decision: 'approve',
                channel: 'webui',
                senderId: 'webui-local',
              });
              effectiveToken = existingTicket.token;
            } else if (!suppliedToken) {
              throw new HttpStatusError(400, '合入主分支必须提供有效的 approvalToken');
            } else {
              effectiveToken = existingTicket.token;
            }
          } else if (
            existingTicket.status === 'expired' &&
            snap &&
            snap.state === 'awaiting_merge' &&
            approvalSvc
          ) {
            // P1-6: Re-mint a fresh one-time `worker_merge` ticket bound to `taskId`
            effectiveToken = this.mintAndApproveWebUiWorkerTicket(approvalSvc, {
              actionType: 'worker_merge',
              taskId,
              title: snap.title,
              selectedOptionKey: 'merge',
            });
          } else {
            effectiveToken = existingTicket.token;
          }
        } else if (snap && snap.state === 'awaiting_merge' && approvalSvc) {
          // P1-6: Re-mint when `pendingApprovalToken` is missing/evicted on a valid `awaiting_merge` task
          effectiveToken = this.mintAndApproveWebUiWorkerTicket(approvalSvc, {
            actionType: 'worker_merge',
            taskId,
            title: snap.title,
            selectedOptionKey: 'merge',
          });
        } else if (!candidateToken) {
          throw new HttpStatusError(400, '合入主分支必须提供有效的 approvalToken');
        } else {
          effectiveToken = candidateToken;
        }
      }

      const task = await workersSvc.mergeWorktree({ taskId, approvalToken: effectiveToken });
      return { task, executedAsync: false };
    }

    if (action === 'keep') {
      const existingSnap = await workersSvc.getTask(taskId);
      if (existingSnap?.pendingApprovalToken) {
        this.closeWorkerTicketSafely(existingSnap.pendingApprovalToken, 'keep');
      }
      const kept = await workersSvc.keepWorktreeBranch(taskId);
      return { task: kept, executedAsync: false };
    }

    if (action === 'discard') {
      const existingSnap = await workersSvc.getTask(taskId);
      if (existingSnap?.pendingApprovalToken) {
        this.closeWorkerTicketSafely(existingSnap.pendingApprovalToken, 'discard');
      }
      const discarded = await workersSvc.discardWorktree(taskId);
      return { task: discarded, executedAsync: false };
    }

    throw new HttpStatusError(400, `Unknown worker action: ${action}`);
  }

  private parseTodoListFilter(url: URL): ListTodosFilter {
    const filter: ListTodosFilter = {};
    const statusesRaw = url.searchParams.get('statuses')?.trim();
    if (statusesRaw) {
      const valid: TaskStatus[] = ['todo', 'doing', 'done', 'cancelled'];
      const parsed = statusesRaw
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is TaskStatus => (valid as readonly string[]).includes(s));
      if (parsed.length > 0) {
        filter.statuses = parsed;
      }
    }
    const limitNum = Number(url.searchParams.get('limit') ?? '50');
    if (Number.isFinite(limitNum) && limitNum > 0) {
      filter.limit = Math.min(200, limitNum);
    }
    return filter;
  }

  private async handleCreateTodo(body: Record<string, unknown>): Promise<unknown> {
    const todoSvc = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todoSvc) {
      throw new HttpStatusError(503, '待办服务 (kimino.todo) 未挂载');
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      throw new HttpStatusError(400, '待办标题不能为空');
    }
    const priorityRaw = typeof body.priority === 'string' ? body.priority.trim() : 'P2';
    const priority: PriorityTier = (PRIORITY_TIERS as readonly string[]).includes(priorityRaw)
      ? (priorityRaw as PriorityTier)
      : 'P2';

    const input: CreateTodoInput = {
      title,
      priority,
      sourceType: 'manual',
      ...(typeof body.notes === 'string' && body.notes.trim()
        ? { notes: body.notes.trim() }
        : {}),
      ...(typeof body.dueAt === 'string' && body.dueAt.trim()
        ? { dueAt: body.dueAt.trim() }
        : {}),
      ...(typeof body.remindAt === 'string' && body.remindAt.trim()
        ? { remindAt: body.remindAt.trim() }
        : {}),
      ...(typeof body.recurrenceRule === 'string' && body.recurrenceRule.trim()
        ? { recurrenceRule: body.recurrenceRule.trim() }
        : {}),
    };
    return todoSvc.create(input);
  }

  private async handleTodoAction(
    todoId: string,
    action: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const todoSvc = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todoSvc) {
      throw new HttpStatusError(503, '待办服务 (kimino.todo) 未挂载');
    }
    if (action === 'complete') {
      return todoSvc.complete(todoId);
    }
    if (action === 'cancel') {
      return todoSvc.cancel(todoId);
    }
    if (action === 'snooze') {
      const explicitIso =
        typeof body.snoozeUntil === 'string' && body.snoozeUntil.trim()
          ? body.snoozeUntil.trim()
          : undefined;
      const minutes =
        typeof body.minutes === 'number' && Number.isFinite(body.minutes) && body.minutes > 0
          ? body.minutes
          : 60;
      const snoozeUntil =
        explicitIso ?? new Date(Date.now() + minutes * 60_000).toISOString();
      return todoSvc.snooze(todoId, snoozeUntil);
    }
    throw new HttpStatusError(400, `Unsupported todo action: ${action}`);
  }

  private async handleKnowledgeClip(body: Record<string, unknown>): Promise<unknown> {
    const knowledgeSvc = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
    if (!knowledgeSvc) {
      throw new HttpStatusError(503, '本地知识库服务 (kimino.knowledge) 未挂载');
    }
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new HttpStatusError(400, '请输入合法的 http/https 剪藏链接');
    }
    const folder = body.folder === 'inbox' ? 'inbox' : 'knowledge';
    const tags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined;
    const customTitle =
      typeof body.customTitle === 'string' && body.customTitle.trim()
        ? body.customTitle.trim()
        : undefined;

    return knowledgeSvc.clipUrl(url, {
      folder,
      ...(tags ? { tags } : {}),
      ...(customTitle ? { customTitle } : {}),
    });
  }

  private async handleKnowledgeNote(body: Record<string, unknown>): Promise<unknown> {
    const knowledgeSvc = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
    if (!knowledgeSvc) {
      throw new HttpStatusError(503, '本地知识库服务 (kimino.knowledge) 未挂载');
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const markdownBody = typeof body.markdownBody === 'string' ? body.markdownBody : '';
    if (!title || !markdownBody.trim()) {
      throw new HttpStatusError(400, '笔记标题与正文不能为空');
    }

    const datePrefix = new Date().toISOString().slice(0, 10);
    const rawRel =
      typeof body.relativePath === 'string' && body.relativePath.trim()
        ? body.relativePath.trim().replace(/^\/+/, '')
        : `knowledge/notes/${datePrefix}-${slugifyNoteName(title)}.md`;

    if (
      rawRel.includes('..') ||
      rawRel.includes('\\') ||
      rawRel.includes(':') ||
      rawRel.includes('\0') ||
      path.isAbsolute(rawRel) ||
      path.win32.isAbsolute(rawRel)
    ) {
      throw new HttpStatusError(400, '非法笔记相对路径');
    }

    const tags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined;

    return knowledgeSvc.saveNote({
      relativePath: rawRel.endsWith('.md') ? rawRel : `${rawRel}.md`,
      title,
      markdownBody,
      ...(tags ? { tags } : {}),
      ...(typeof body.sourceUrl === 'string' && body.sourceUrl.trim()
        ? { sourceUrl: body.sourceUrl.trim() }
        : {}),
      ...(typeof body.summary === 'string' && body.summary.trim()
        ? { summary: body.summary.trim() }
        : {}),
    });
  }

  private buildSubscriptionsSummary(): Record<string, unknown> {
    const cfg = this.getConfig();
    const acgSvc = this.ctx.get(KIMINO_ACG_RADAR_SERVICE);
    const billingSvc = this.ctx.get(KIMINO_BILLING_SERVICE);
    const feedsSvc = this.ctx.get(KIMINO_FEEDS_SERVICE);

    return {
      mounted: {
        acgRadar: Boolean(acgSvc),
        billing: Boolean(billingSvc),
        feeds: Boolean(feedsSvc),
      },
      acgEvents: acgSvc ? acgSvc.listEvents({ limit: 50 }) : [],
      acgGames: cfg.acgRadar.games,
      billingSubscriptions: billingSvc ? billingSvc.listSubscriptions() : [],
      burnRate: billingSvc
        ? billingSvc.analyzeBurnRate()
        : {
            baseCurrency: cfg.billing.defaultCurrency,
            monthlyTotal: 0,
            yearlyTotal: 0,
            activeCount: 0,
            pausedCount: 0,
            cancelledCount: 0,
            byCurrency: [],
            items: [],
          },
      feedEntries: feedsSvc ? feedsSvc.listEntries({ passedStage1Only: true }).slice(0, 30) : [],
    };
  }

  private async handleUpsertBillingSubscription(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const billingSvc = this.ctx.get(KIMINO_BILLING_SERVICE);
    if (!billingSvc) {
      throw new HttpStatusError(503, '财务账单订阅服务 (kimino.billing) 未挂载');
    }

    // Status update shortcut when `id` and `status` are provided
    if (typeof body.id === 'string' && body.id.trim() && typeof body.status === 'string') {
      const id = body.id.trim();
      const st = body.status.trim();
      if (st === 'paused') {
        const sub = await billingSvc.pauseSubscription(id);
        return { ok: true, subscription: sub, burnRate: billingSvc.analyzeBurnRate() };
      }
      if (st === 'active') {
        const sub = await billingSvc.resumeSubscription(id);
        return { ok: true, subscription: sub, burnRate: billingSvc.analyzeBurnRate() };
      }
      if (st === 'cancelled') {
        const sub = await billingSvc.cancelSubscription(id);
        return { ok: true, subscription: sub, burnRate: billingSvc.analyzeBurnRate() };
      }
    }

    const serviceName = typeof body.serviceName === 'string' ? body.serviceName.trim() : '';
    const amount = Number(body.amount);
    const nextBillingAt =
      typeof body.nextBillingAt === 'string' ? body.nextBillingAt.trim() : '';
    if (!serviceName || !Number.isFinite(amount) || amount < 0 || !nextBillingAt) {
      throw new HttpStatusError(400, '请填写合法的订阅名称、非负金额与下次扣款日 (YYYY-MM-DD)');
    }

    const cycleRaw = typeof body.cycle === 'string' ? body.cycle.trim() : 'monthly';
    const cycle: BillingCycle =
      cycleRaw === 'quarterly' || cycleRaw === 'yearly' ? cycleRaw : 'monthly';
    const currency =
      typeof body.currency === 'string' && body.currency.trim()
        ? body.currency.trim().toUpperCase()
        : this.getConfig().billing.defaultCurrency;
    const alertDaysBefore =
      typeof body.alertDaysBefore === 'number' && Number.isFinite(body.alertDaysBefore)
        ? Math.max(0, Math.floor(body.alertDaysBefore))
        : undefined;

    try {
      const subscription =
        body.upsert === true
          ? await billingSvc.upsertSubscription({
              serviceName,
              amount,
              currency,
              cycle,
              nextBillingAt,
              ...(alertDaysBefore !== undefined ? { alertDaysBefore } : {}),
            })
          : await billingSvc.createSubscription({
              serviceName,
              amount,
              currency,
              cycle,
              nextBillingAt,
              ...(alertDaysBefore !== undefined ? { alertDaysBefore } : {}),
            });

      return {
        ok: true,
        subscription,
        burnRate: billingSvc.analyzeBurnRate(),
      };
    } catch (err) {
      throw new HttpStatusError(400, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleGetSoul(): Promise<Record<string, unknown>> {
    const cfg = this.getConfig();
    const displayName = this.getDisplayName();
    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    const attentionSvc = this.ctx.get(KIMINO_SERVICES.ATTENTION);

    if (!soulSvc) {
      return {
        ok: true,
        mounted: false,
        displayName,
        writeLock: true,
        soulReadOnly: true,
        snapshot: {
          soulMarkdown: '',
          userMarkdown: '',
          relationshipMarkdown: '',
          runtimeState: {
            chattiness: cfg.attention.defaultChattiness,
            pixelState: 'idle_gaze',
            unansweredCasualCount: 0,
            updatedAt: new Date().toISOString(),
          },
        },
        pixelBadge: SOUL_PIXEL_BADGES.idle_gaze,
      };
    }

    const snapshot = await soulSvc.getSnapshot();
    const chattiness = attentionSvc
      ? attentionSvc.getChattiness()
      : snapshot.runtimeState.chattiness;

    return {
      ok: true,
      mounted: true,
      displayName,
      writeLock: true,
      soulReadOnly: true,
      snapshot: {
        ...snapshot,
        runtimeState: {
          ...snapshot.runtimeState,
          chattiness,
        },
      },
      pixelBadge: SOUL_PIXEL_BADGES[snapshot.runtimeState.pixelState],
    };
  }

  private async handleUpdateSoulProfile(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if ('soulMarkdown' in body) {
      throw new HttpStatusError(
        403,
        'SOUL.md 受物理写锁保护，禁止直接覆盖，请通过 /api/soul/propose-patch 发起审批提案',
      );
    }

    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soulSvc) {
      throw new HttpStatusError(503, 'Soul 服务 (kimino.soul) 未挂载');
    }

    if (typeof body.userMarkdown === 'string') {
      await soulSvc.updateUserMarkdown(body.userMarkdown);
    }
    if (typeof body.relationshipMarkdown === 'string') {
      await soulSvc.updateRelationshipMarkdown(body.relationshipMarkdown);
    }

    if (typeof body.chattiness === 'number') {
      if (!(CHATTINESS_TIERS as readonly number[]).includes(body.chattiness)) {
        throw new HttpStatusError(400, '活泼度档位必须为 0..3');
      }
      const tier = body.chattiness as ChattinessTier;
      const attentionSvc = this.ctx.get(KIMINO_SERVICES.ATTENTION);
      if (attentionSvc) {
        await attentionSvc.setChattiness(tier);
      } else {
        await soulSvc.updateRuntimeState({ chattiness: tier });
      }
    }

    if (typeof body.pixelState === 'string') {
      if (!(SOUL_PIXEL_STATES as readonly string[]).includes(body.pixelState)) {
        throw new HttpStatusError(400, `非法像素状态: ${body.pixelState}`);
      }
      await soulSvc.setPixelState(body.pixelState as SoulPixelState);
    }

    return this.handleGetSoul();
  }

  private async handleProposeSoulPatch(body: Record<string, unknown>): Promise<unknown> {
    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soulSvc) {
      throw new HttpStatusError(503, 'Soul 服务 (kimino.soul) 未挂载');
    }
    const rationale = typeof body.rationale === 'string' ? body.rationale.trim() : '';
    const proposedContent =
      typeof body.proposedContent === 'string' ? body.proposedContent : '';

    if (!rationale || !proposedContent.trim()) {
      throw new HttpStatusError(400, '发起 SOUL.md 修改提案必须提供修改理由与完整提议文本');
    }

    return soulSvc.proposeSoulPatch({
      rationale,
      proposedContent,
    });
  }

  private async handleApplySoulPatch(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const soulSvc = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soulSvc) {
      throw new HttpStatusError(503, 'Soul 服务 (kimino.soul) 未挂载');
    }
    const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : '';
    const approvalToken =
      typeof body.approvalToken === 'string' ? body.approvalToken.trim() : '';
    if (!proposalId || !approvalToken) {
      throw new HttpStatusError(400, '必须提供 proposalId 与已批准的 approvalToken');
    }

    await soulSvc.applySoulPatch(proposalId, approvalToken);
    return this.handleGetSoul();
  }
}
