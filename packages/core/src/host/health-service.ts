import { Context, Service } from 'cordis';
import type {
  BackoffOptions,
  IsolatedExecutionResult,
  PluginHealthRecord,
  PluginHealthService,
} from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';

const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 60_000;

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

export interface PluginHealthServiceOptions {
  now?: () => Date;
}

/**
 * Cordis `Service` implementing `kimino.health` — tracks plugin health state
 * (`healthy | degraded | reconnecting | stopped`), computes exponential backoff,
 * and isolates transient plugin errors so a failing adapter never crashes the host.
 */
export class PluginHealthServiceImpl extends Service implements PluginHealthService {
  private readonly records = new Map<string, PluginHealthRecord>();
  private readonly listeners = new Set<(record: PluginHealthRecord) => void>();
  private readonly nowFn: () => Date;

  constructor(ctx: Context, options: PluginHealthServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.HEALTH);
    this.nowFn = options.now ?? (() => new Date());

    ctx.effect(() => {
      return () => {
        this.listeners.clear();
        this.records.clear();
      };
    }, 'kimino.health:cleanup');
  }

  reportHealthy(pluginId: string, message?: string): PluginHealthRecord {
    const record: PluginHealthRecord = {
      pluginId,
      state: 'healthy',
      ...(message !== undefined ? { message } : {}),
      consecutiveFailures: 0,
      backoffMs: 0,
      updatedAt: this.nowFn().toISOString(),
    };
    this.records.set(pluginId, record);
    this.notify(record);
    return structuredClone(record);
  }

  reportDegraded(
    pluginId: string,
    error: unknown,
    options?: BackoffOptions,
  ): PluginHealthRecord {
    const prev = this.records.get(pluginId);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const backoffMs = this.computeBackoffMs(consecutiveFailures, options);
    const lastError = formatErrorMessage(error);

    const record: PluginHealthRecord = {
      pluginId,
      state: 'degraded',
      message: `Degraded after ${consecutiveFailures} failure(s): ${lastError}`,
      lastError,
      consecutiveFailures,
      backoffMs,
      updatedAt: this.nowFn().toISOString(),
    };
    this.records.set(pluginId, record);
    this.notify(record);
    return structuredClone(record);
  }

  reportReconnecting(
    pluginId: string,
    message?: string,
    options?: BackoffOptions,
  ): PluginHealthRecord {
    const prev = this.records.get(pluginId);
    const consecutiveFailures = Math.max(1, prev?.consecutiveFailures ?? 1);
    const backoffMs = this.computeBackoffMs(consecutiveFailures, options);

    const record: PluginHealthRecord = {
      pluginId,
      state: 'reconnecting',
      ...(message !== undefined ? { message } : {}),
      ...(prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
      consecutiveFailures,
      backoffMs,
      updatedAt: this.nowFn().toISOString(),
    };
    this.records.set(pluginId, record);
    this.notify(record);
    return structuredClone(record);
  }

  reportStopped(pluginId: string, message?: string): PluginHealthRecord {
    const prev = this.records.get(pluginId);
    const record: PluginHealthRecord = {
      pluginId,
      state: 'stopped',
      ...(message !== undefined ? { message } : {}),
      ...(prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
      consecutiveFailures: prev?.consecutiveFailures ?? 0,
      backoffMs: 0,
      updatedAt: this.nowFn().toISOString(),
    };
    this.records.set(pluginId, record);
    this.notify(record);
    return structuredClone(record);
  }

  getHealth(pluginId: string): PluginHealthRecord | undefined {
    const record = this.records.get(pluginId);
    return record ? structuredClone(record) : undefined;
  }

  listHealth(): PluginHealthRecord[] {
    return Array.from(this.records.values(), (r) => structuredClone(r));
  }

  removeHealth(pluginId: string): boolean {
    return this.records.delete(pluginId);
  }

  computeBackoffMs(consecutiveFailures: number, options?: BackoffOptions): number {
    if (consecutiveFailures <= 0) {
      return 0;
    }
    const base = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    const max = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    const exponent = Math.min(consecutiveFailures - 1, 20);
    return Math.min(max, base * 2 ** exponent);
  }

  async runIsolated<T>(
    pluginId: string,
    operation: () => Promise<T> | T,
    options?: BackoffOptions,
  ): Promise<IsolatedExecutionResult<T>> {
    try {
      const value = await operation();
      this.reportHealthy(pluginId);
      return { ok: true, value };
    } catch (rawError) {
      const error = normalizeError(rawError);
      const record = this.reportDegraded(pluginId, error, options);
      return {
        ok: false,
        error,
        backoffMs: record.backoffMs,
        record,
      };
    }
  }

  subscribe(listener: (record: PluginHealthRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(record: PluginHealthRecord): void {
    const snapshot = structuredClone(record);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors
      }
    }
    try {
      this.ctx.emit('kimino/health-changed', snapshot);
    } catch {
      // Isolate event listener errors
    }
  }
}
