import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Service } from 'cordis';
import dotenv from 'dotenv';
import {
  isMap,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
  type Document,
} from 'yaml';
import type {
  ApplyYamlDocumentPatchOptions,
  KiminoConfigService,
} from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';
import {
  KiminoConfigSchema,
  type KiminoConfig,
  type KiminoConfigInput,
} from './schema.js';

const ENV_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)(.*?))?\}/g;
const ENV_PLACEHOLDER_DETECT_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*(?:(?::-|-).*?)?\}/;

function containsEnvPlaceholder(value: string): boolean {
  return ENV_PLACEHOLDER_DETECT_PATTERN.test(value);
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function preserveEnvPlaceholdersInStructuredValue(
  existingVal: unknown,
  nextVal: unknown,
): unknown {
  if (
    nextVal === '' &&
    typeof existingVal === 'string' &&
    containsEnvPlaceholder(existingVal)
  ) {
    return existingVal;
  }
  if (isPlainObject(nextVal) && isPlainObject(existingVal)) {
    const merged: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(nextVal)) {
      merged[k] = preserveEnvPlaceholdersInStructuredValue(existingVal[k], v);
    }
    return merged;
  }
  if (
    Array.isArray(nextVal) &&
    Array.isArray(existingVal) &&
    nextVal.some((item) => isPlainObject(item))
  ) {
    return nextVal.map((item, idx) => {
      if (!isPlainObject(item)) {
        return item;
      }
      const itemId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined;
      const matchedExisting =
        itemId !== undefined
          ? existingVal.find(
              (candidate) => isPlainObject(candidate) && candidate.id === itemId,
            )
          : existingVal[idx];
      return preserveEnvPlaceholdersInStructuredValue(matchedExisting, item);
    });
  }
  return nextVal;
}

function applyYamlPatchNode(
  doc: Document,
  pathSegments: readonly string[],
  patchObj: Record<string, unknown>,
  options?: ApplyYamlDocumentPatchOptions,
): void {
  const overwriteEmpty = options?.overwriteEnvPlaceholdersWithEmpty === true;

  for (const [key, value] of Object.entries(patchObj)) {
    if (value === undefined) {
      continue;
    }
    const nextPath = [...pathSegments, key];
    if (isPlainObject(value)) {
      const existingNode = doc.getIn(nextPath, true);
      if (Object.keys(value).length === 0) {
        if (!isMap(existingNode)) {
          doc.setIn(nextPath, {});
        }
      } else {
        if (existingNode !== undefined && existingNode !== null && !isMap(existingNode)) {
          doc.setIn(nextPath, {});
        }
        applyYamlPatchNode(doc, nextPath, value, options);
      }
    } else {
      const existingNode = doc.getIn(nextPath, true);
      if (
        !overwriteEmpty &&
        value === '' &&
        isScalar(existingNode) &&
        typeof existingNode.value === 'string' &&
        containsEnvPlaceholder(existingNode.value)
      ) {
        continue;
      }

      let effectiveValue: unknown = value;
      if (
        !overwriteEmpty &&
        Array.isArray(value) &&
        isSeq(existingNode) &&
        value.some((item) => isPlainObject(item))
      ) {
        effectiveValue = preserveEnvPlaceholdersInStructuredValue(
          existingNode.toJSON(),
          value,
        );
      }

      if (
        isScalar(existingNode) &&
        !Array.isArray(effectiveValue) &&
        effectiveValue !== null &&
        typeof existingNode.value === typeof effectiveValue
      ) {
        existingNode.value = effectiveValue;
      } else {
        doc.setIn(nextPath, effectiveValue);
      }
    }
  }
}

/**
 * Applies a deep partial object patch onto a YAML string via `yaml.parseDocument`,
 * preserving existing comments, blank lines, and `${ENV_VAR}` placeholders (including
 * protecting `${ENV_VAR}` templates when patched with empty string `""` unless
 * `options.overwriteEnvPlaceholdersWithEmpty` is `true`).
 */
export function applyYamlDocumentPatch(
  rawYaml: string,
  patch: Record<string, unknown>,
  options?: ApplyYamlDocumentPatchOptions,
): string {
  const doc = parseDocument(rawYaml) as Document;
  if (doc.errors.length > 0) {
    throw doc.errors[0]!;
  }
  if (!doc.contents || !isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }
  applyYamlPatchNode(doc, [], patch, options);
  return doc.toString();
}

export interface KiminoConfigServiceOptions {
  config?: KiminoConfig;
  configPath?: string;
  envPath?: string;
  loadOptions?: LoadKiminoConfigOptions;
  hasExplicitInMemoryConfig?: boolean;
}

function isKiminoConfigInstance(
  input: KiminoConfig | KiminoConfigServiceOptions,
): input is KiminoConfig {
  return (
    typeof input === 'object' &&
    input !== null &&
    'paths' in input &&
    'llm' in input &&
    'soul' in input &&
    'channels' in input
  );
}

/**
 * Cordis `Service` registering `kimino.config`.
 */
export class KiminoConfigServiceImpl extends Service implements KiminoConfigService {
  private _current: KiminoConfig;
  private readonly configPath?: string;
  private readonly envPath?: string;
  private readonly loadOptions?: LoadKiminoConfigOptions;

  constructor(ctx: Context, configOrOptions: KiminoConfig | KiminoConfigServiceOptions) {
    super(ctx, KIMINO_SERVICES.CONFIG);

    if (isKiminoConfigInstance(configOrOptions)) {
      this._current = configOrOptions;
      return;
    }

    const loadOptions = configOrOptions.loadOptions;
    this.loadOptions = loadOptions;
    const homeDir = loadOptions?.homeDir ?? os.homedir();
    const hasInMemorySource =
      Boolean(configOrOptions.hasExplicitInMemoryConfig) ||
      loadOptions?.configObject !== undefined ||
      loadOptions?.rawYaml !== undefined;

    const explicitConfigPath = configOrOptions.configPath ?? loadOptions?.configPath;
    if (explicitConfigPath) {
      this.configPath = path.resolve(expandHomePath(explicitConfigPath, homeDir));
    } else if (!hasInMemorySource) {
      this.configPath = path.resolve(expandHomePath('~/.kimino/config.yaml', homeDir));
    }

    const explicitEnvPath = configOrOptions.envPath ?? loadOptions?.envPath;
    if (explicitEnvPath) {
      this.envPath = path.resolve(expandHomePath(explicitEnvPath, homeDir));
    } else if (this.configPath) {
      this.envPath = explicitConfigPath
        ? path.join(path.dirname(this.configPath), '.env')
        : path.resolve(expandHomePath('~/.kimino/.env', homeDir));
    }

    this._current =
      configOrOptions.config ??
      loadKiminoConfig({
        ...loadOptions,
        ...(this.configPath ? { configPath: this.configPath } : {}),
        ...(this.envPath ? { envPath: this.envPath } : {}),
      });
  }

  get current(): KiminoConfig {
    return this._current;
  }

  get(): KiminoConfig {
    return this._current;
  }

  getConfigPath(): string | undefined {
    return this.configPath;
  }

  getEnvPath(): string | undefined {
    return this.envPath;
  }

  reload(overrideEnv?: Record<string, string | undefined>): KiminoConfig {
    const effectiveEnv = this.buildEffectiveEnv(overrideEnv);
    let nextConfig: KiminoConfig;

    if (this.configPath) {
      nextConfig = loadKiminoConfig({
        ...this.loadOptions,
        configObject: undefined,
        rawYaml: undefined,
        configPath: this.configPath,
        allowMissingConfigFile: this.loadOptions?.allowMissingConfigFile ?? true,
        ...(this.envPath ? { envPath: this.envPath } : {}),
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
      });
    } else if (this.loadOptions) {
      nextConfig = loadKiminoConfig({
        ...this.loadOptions,
        ...(this.envPath ? { envPath: this.envPath } : {}),
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
      });
    } else {
      nextConfig = this._current;
    }

    this._current = nextConfig;
    this.ctx.emit('kimino/config-reloaded', nextConfig);
    return nextConfig;
  }

  updateYamlPatch(
    patch: Record<string, unknown>,
    options?: ApplyYamlDocumentPatchOptions,
  ): KiminoConfig {
    if (!this.configPath) {
      throw new Error(
        'Cannot apply YAML patch: no configPath is associated with KiminoConfigService',
      );
    }

    const existingYaml = fs.existsSync(this.configPath)
      ? fs.readFileSync(this.configPath, 'utf8')
      : '';
    const patchedYaml = applyYamlDocumentPatch(existingYaml, patch, options);

    const effectiveEnv = this.buildEffectiveEnv();
    const validated = loadKiminoConfig({
      ...this.loadOptions,
      rawYaml: patchedYaml,
      configObject: undefined,
      configPath: undefined,
      ...(this.envPath ? { envPath: this.envPath } : {}),
      ...(effectiveEnv ? { env: effectiveEnv } : {}),
    });

    let fileMode = 0o600;
    if (fs.existsSync(this.configPath)) {
      try {
        fileMode = fs.statSync(this.configPath).mode & 0o777;
      } catch {
        fileMode = 0o600;
      }
    }

    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, patchedYaml, { encoding: 'utf8', mode: fileMode });
      fs.renameSync(tmpPath, this.configPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    this._current = validated;
    this.ctx.emit('kimino/config-reloaded', validated);
    return validated;
  }

  private buildEffectiveEnv(
    overrideEnv?: Record<string, string | undefined>,
  ): Record<string, string | undefined> | undefined {
    if (!overrideEnv && !this.loadOptions?.env) {
      return undefined;
    }
    const base = this.loadOptions?.env ?? process.env;
    if (!overrideEnv) {
      return base;
    }
    const merged: Record<string, string | undefined> = { ...base };
    for (const [k, v] of Object.entries(overrideEnv)) {
      if (v === undefined) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
    return merged;
  }
}
