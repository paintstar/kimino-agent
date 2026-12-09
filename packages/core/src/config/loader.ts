import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Service } from 'cordis';
import dotenv from 'dotenv';
import { parse as parseYaml } from 'yaml';
import type { KiminoConfigService } from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';
import {
  KiminoConfigSchema,
  type KiminoConfig,
  type KiminoConfigInput,
} from './schema.js';

const ENV_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)(.*?))?\}/g;

/**
 * Expands leading `~` or `~/...` against `homeDir` (defaults to `os.homedir()`).
 */
export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
  if (inputPath === '~') {
    return homeDir;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Interpolates `${VAR}`, `${VAR:-default}` (fallback when unset or empty),
 * and `${VAR-default}` (fallback only when unset) against `env`.
 */
export function interpolateEnvString(
  input: string,
  env: Record<string, string | undefined>,
): string {
  return input.replace(
    ENV_PLACEHOLDER_PATTERN,
    (_fullMatch, varName: string, operator: string | undefined, fallback: string | undefined) => {
      const value = env[varName];
      if (operator === ':-') {
        return value !== undefined && value !== '' ? value : (fallback ?? '');
      }
      if (operator === '-') {
        return value !== undefined ? value : (fallback ?? '');
      }
      return value ?? '';
    },
  );
}

/**
 * Recursively interpolates environment variable placeholders across parsed YAML/JSON values.
 * Performing interpolation after YAML parsing prevents secret values containing quotes,
 * `#`, `:`, or newlines from breaking or injecting YAML syntax.
 */
export function interpolateEnvDeep<T>(
  value: T,
  env: Record<string, string | undefined>,
): T {
  if (typeof value === 'string') {
    return interpolateEnvString(value, env) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvDeep(item, env)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = interpolateEnvDeep(entry, env);
    }
    return out as T;
  }
  return value;
}

function normalizeLegacySoulAssetKeys(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const root = raw as Record<string, unknown>;
  const soul = root.soul;
  if (!soul || typeof soul !== 'object' || Array.isArray(soul)) {
    return raw;
  }
  const soulObj = soul as Record<string, unknown>;
  const assets = soulObj.assets;
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)) {
    return raw;
  }
  const assetsObj = { ...(assets as Record<string, unknown>) };
  if (assetsObj.portraitDir === undefined && typeof assetsObj.portraitSkillDir === 'string') {
    assetsObj.portraitDir = assetsObj.portraitSkillDir;
  }
  if (assetsObj.pixelAvatarDir === undefined && typeof assetsObj.pixelPetDir === 'string') {
    assetsObj.pixelAvatarDir = assetsObj.pixelPetDir;
  }
  return {
    ...root,
    soul: {
      ...soulObj,
      assets: assetsObj,
    },
  };
}

function expandConfigPaths(config: KiminoConfig, homeDir: string): KiminoConfig {
  const expand = (p: string): string => expandHomePath(p, homeDir);

  return {
    ...config,
    paths: {
      vaultDir: expand(config.paths.vaultDir),
      runtimeDir: expand(config.paths.runtimeDir),
      dbPath: expand(config.paths.dbPath),
      statePath: expand(config.paths.statePath),
      sessionsDir: expand(config.paths.sessionsDir),
      modelsDir: expand(config.paths.modelsDir),
      scratchDir: expand(config.paths.scratchDir),
      worktreesDir: expand(config.paths.worktreesDir),
    },
    embedding: {
      ...config.embedding,
      local: {
        ...config.embedding.local,
        modelDir: expand(config.embedding.local.modelDir),
      },
    },
    speech: {
      ...config.speech,
      local: {
        ...config.speech.local,
        modelPath: expand(config.speech.local.modelPath),
      },
    },
    soul: {
      ...config.soul,
      assets: {
        ...config.soul.assets,
        portraitDir: expand(config.soul.assets.portraitDir),
        pixelAvatarDir: expand(config.soul.assets.pixelAvatarDir),
      },
    },
    channels: {
      ...config.channels,
      weixinOfficial: {
        ...config.channels.weixinOfficial,
        sessionFile: expand(config.channels.weixinOfficial.sessionFile),
      },
    },
    workers: {
      ...config.workers,
      worktreeRoot: expand(config.workers.worktreeRoot),
      scratchRoot: expand(config.workers.scratchRoot),
      projectsRegistryPath: expand(config.workers.projectsRegistryPath),
      projects: config.workers.projects.map((project) => ({
        ...project,
        repoPath: expand(project.repoPath),
      })),
    },
  };
}

export interface LoadKiminoConfigOptions {
  /** Path to `config.yaml`. Defaults to `~/.kimino/config.yaml` when omitted and `rawYaml` / `configObject` are unset. */
  configPath?: string;
  /** Optional path to `.env` file whose entries are merged beneath `env` / `process.env`. */
  envPath?: string;
  /** Direct YAML string (takes precedence over `configPath`). */
  rawYaml?: string;
  /** Direct config input object (takes precedence over `rawYaml` and `configPath`). */
  configObject?: KiminoConfigInput;
  /** Environment dictionary used for `${VAR}` interpolation. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Home directory used for `~` expansion. Defaults to `os.homedir()`. */
  homeDir?: string;
  /** When `true` (default when `configPath` is omitted), a missing `config.yaml` falls back to schema defaults. */
  allowMissingConfigFile?: boolean;
}

/**
 * Loads, interpolates, validates, and normalizes `KiminoConfig`.
 */
export function loadKiminoConfig(options: LoadKiminoConfigOptions = {}): KiminoConfig {
  const homeDir = options.homeDir ?? os.homedir();

  const fileEnv: Record<string, string> = {};
  const resolvedEnvPath = options.envPath
    ? expandHomePath(options.envPath, homeDir)
    : expandHomePath('~/.kimino/.env', homeDir);

  if (fs.existsSync(resolvedEnvPath)) {
    const parsedEnv = dotenv.parse(fs.readFileSync(resolvedEnvPath, 'utf8'));
    Object.assign(fileEnv, parsedEnv);
  }

  const baseEnv = options.env ?? process.env;
  const mergedEnv: Record<string, string | undefined> = { ...fileEnv };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) {
      mergedEnv[k] = v;
    }
  }

  let rawConfigData: unknown;

  if (options.configObject !== undefined) {
    rawConfigData = options.configObject;
  } else if (options.rawYaml !== undefined) {
    rawConfigData = parseYaml(options.rawYaml) ?? {};
  } else {
    const resolvedConfigPath = options.configPath
      ? expandHomePath(options.configPath, homeDir)
      : expandHomePath('~/.kimino/config.yaml', homeDir);
    const allowMissing = options.allowMissingConfigFile ?? options.configPath === undefined;

    if (fs.existsSync(resolvedConfigPath)) {
      rawConfigData = parseYaml(fs.readFileSync(resolvedConfigPath, 'utf8')) ?? {};
    } else if (allowMissing) {
      rawConfigData = {};
    } else {
      throw new Error(`Configuration file not found: ${resolvedConfigPath}`);
    }
  }

  const interpolated = interpolateEnvDeep(rawConfigData ?? {}, mergedEnv);
  const normalized = normalizeLegacySoulAssetKeys(interpolated);
  const validated = KiminoConfigSchema.parse(normalized);
  return expandConfigPaths(validated, homeDir);
}

/**
 * Cordis `Service` registering `kimino.config`.
 */
export class KiminoConfigServiceImpl extends Service implements KiminoConfigService {
  readonly current: KiminoConfig;

  constructor(ctx: Context, config: KiminoConfig) {
    super(ctx, KIMINO_SERVICES.CONFIG);
    this.current = config;
  }

  get(): KiminoConfig {
    return this.current;
  }
}
