import type { KiminoConfig } from '../config/schema.js';

/**
 * Pure JSON-serializable value primitives for cross-process / cross-node boundaries
 * (such as `WorkerBridgeService`).
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

/**
 * Standard task & notification urgency priority tiers.
 */
export const PRIORITY_TIERS = ['P0', 'P1', 'P2', 'P3'] as const;
export type PriorityTier = (typeof PRIORITY_TIERS)[number];

/**
 * Proactive outreach chattiness dial (`0..3`).
 * - `0`: Do Not Disturb (strictly silent unless user speaks)
 * - `1`: Strict Butler (P0 critical deadlines & blocked workers only)
 * - `2`: Balanced Partner (Default: P0/P1 + briefings + curated interest highlights)
 * - `3`: Lively Companion (Frequent daytime casual check-ins)
 */
export const CHATTINESS_TIERS = [0, 1, 2, 3] as const;
export type ChattinessTier = (typeof CHATTINESS_TIERS)[number];

/**
 * Canonical IM & local console channel identifiers (extensible for Phase 2/3 channel plugins).
 */
export const CHANNEL_IDS = [
  'feishu',
  'telegram',
  'weixin-official',
  'qq-official',
  'cli',
  'webui',
] as const;

export type BuiltinChannelId = (typeof CHANNEL_IDS)[number];

export type ChannelId = BuiltinChannelId | (string & {});

/**
 * Fault-isolated plugin runtime health states.
 */
export const PLUGIN_HEALTH_STATES = [
  'healthy',
  'degraded',
  'reconnecting',
  'stopped',
] as const;

export type PluginHealthState = (typeof PLUGIN_HEALTH_STATES)[number];

export interface PluginHealthRecord {
  pluginId: string;
  state: PluginHealthState;
  message?: string;
  lastError?: string;
  consecutiveFailures: number;
  backoffMs: number;
  updatedAt: string;
}

export interface IsolatedExecutionSuccess<T> {
  ok: true;
  value: T;
}

export interface IsolatedExecutionFailure {
  ok: false;
  error: Error;
  backoffMs: number;
  record: PluginHealthRecord;
}

export type IsolatedExecutionResult<T> =
  | IsolatedExecutionSuccess<T>
  | IsolatedExecutionFailure;

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * `kimino.health` — Central plugin health registry & fault-isolation helper.
 */
export interface PluginHealthService {
  reportHealthy(pluginId: string, message?: string): PluginHealthRecord;
  reportDegraded(pluginId: string, error: unknown, options?: BackoffOptions): PluginHealthRecord;
  reportReconnecting(pluginId: string, message?: string, options?: BackoffOptions): PluginHealthRecord;
  reportStopped(pluginId: string, message?: string): PluginHealthRecord;
  getHealth(pluginId: string): PluginHealthRecord | undefined;
  listHealth(): PluginHealthRecord[];
  removeHealth(pluginId: string): boolean;
  computeBackoffMs(consecutiveFailures: number, options?: BackoffOptions): number;
  runIsolated<T>(
    pluginId: string,
    operation: () => Promise<T> | T,
    options?: BackoffOptions,
  ): Promise<IsolatedExecutionResult<T>>;
  subscribe(listener: (record: PluginHealthRecord) => void): () => void;
}

export interface ApplyYamlDocumentPatchOptions {
  /**
   * When `false` (default), an empty string `""` in `patch` will preserve an existing
   * `${ENV_VAR}` placeholder scalar instead of wiping it to `""`.
   * Set to `true` to explicitly overwrite `${ENV_VAR}` templates with `""`.
   */
  overwriteEnvPlaceholdersWithEmpty?: boolean;
}

/**
 * `kimino.config` — Validated runtime configuration accessor & lossless YAML hot-reload service.
 */
export interface KiminoConfigService {
  readonly current: KiminoConfig;
  get(): KiminoConfig;
  getConfigPath(): string | undefined;
  getEnvPath(): string | undefined;
  reload(overrideEnv?: Record<string, string | undefined>): KiminoConfig;
  updateYamlPatch(
    patch: Record<string, unknown>,
    options?: ApplyYamlDocumentPatchOptions,
  ): KiminoConfig;
}
