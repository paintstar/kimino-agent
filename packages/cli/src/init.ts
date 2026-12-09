import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHomePath } from '@kimino/core';
import { initializeVault, type VaultInitResult } from '@kimino/storage-local';
import { parseDocument } from 'yaml';

const DEFAULT_ENV_TEMPLATE = [
  '# ==============================================================================',
  '# kimino-agent Secrets Configuration (.env)',
  '# File permissions: 0600 (owner read/write only). Never commit secrets to Git.',
  '# ==============================================================================',
  '',
  'ANTHROPIC_API_KEY=',
  'GEMINI_API_KEY=',
  'OPENAI_API_KEY=',
  '',
  '# Optional Official IM Channel Credentials',
  'FEISHU_APP_ID=',
  'FEISHU_APP_SECRET=',
  'TELEGRAM_BOT_TOKEN=',
  'QQ_BOT_APP_ID=',
  'QQ_BOT_CLIENT_SECRET=',
  '',
  '# Optional IMAP / CalDAV Credentials',
  'MAIL_PRIMARY_ADDRESS=',
  'MAIL_PRIMARY_USER=',
  'MAIL_PRIMARY_PASSWORD=',
  'CALDAV_ICLOUD_USER=',
  'CALDAV_ICLOUD_APP_PASSWORD=',
  '',
].join('\n');

const FALLBACK_CONFIG_YAML_TEMPLATE = [
  '# kimino-agent Runtime Configuration (config.yaml)',
  'timezone: "Asia/Shanghai"',
  'locale: "zh-CN"',
  'logLevel: "info"',
  '',
  'paths:',
  '  vaultDir: "~/kimino-vault"',
  '  runtimeDir: "~/.kimino"',
  '  dbPath: "~/.kimino/kimino.db"',
  '  statePath: "~/.kimino/state.json"',
  '  sessionsDir: "~/.kimino/sessions"',
  '  modelsDir: "~/.kimino/models"',
  '  scratchDir: "~/.kimino/scratch"',
  '  worktreesDir: "~/.kimino/worktrees"',
  '',
].join('\n');

/**
 * Walks upward from `@kimino/cli` module directory (and `process.cwd()`) to locate
 * the canonical repository `config.example.yaml` if available.
 */
export function resolveExampleConfigYamlPath(): string | null {
  const candidates: string[] = [];
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));

  let cursor = moduleDir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(cursor, 'config.example.yaml'));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  let cwdCursor = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(path.join(cwdCursor, 'config.example.yaml'));
    const parent = path.dirname(cwdCursor);
    if (parent === cwdCursor) break;
    cwdCursor = parent;
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface InitializeKiminoOptions {
  homeDir?: string;
  vaultDir?: string;
  runtimeDir?: string;
  configPath?: string;
  envPath?: string;
  soulTemplatesDir?: string;
  overwriteConfig?: boolean;
}

export interface InitializeKiminoResult {
  runtimeDir: string;
  vaultDir: string;
  configPath: string;
  envPath: string;
  createdConfig: boolean;
  createdEnv: boolean;
  vaultInit: VaultInitResult;
}

function buildSeededConfigYaml(params: {
  baseTemplate: string;
  customVaultDir?: string;
  customRuntimeDir?: string;
}): string {
  if (!params.customVaultDir && !params.customRuntimeDir) {
    return params.baseTemplate;
  }

  const doc = parseDocument(params.baseTemplate);
  if (params.customVaultDir) {
    doc.setIn(['paths', 'vaultDir'], params.customVaultDir);
  }
  if (params.customRuntimeDir) {
    const rt = params.customRuntimeDir;
    doc.setIn(['paths', 'runtimeDir'], rt);
    doc.setIn(['paths', 'dbPath'], path.join(rt, 'kimino.db'));
    doc.setIn(['paths', 'statePath'], path.join(rt, 'state.json'));
    doc.setIn(['paths', 'sessionsDir'], path.join(rt, 'sessions'));
    doc.setIn(['paths', 'modelsDir'], path.join(rt, 'models'));
    doc.setIn(['paths', 'scratchDir'], path.join(rt, 'scratch'));
    doc.setIn(['paths', 'worktreesDir'], path.join(rt, 'worktrees'));
    doc.setIn(['channels', 'weixinOfficial', 'sessionFile'], path.join(rt, 'sessions', 'weixin-official.json'));
    doc.setIn(['workers', 'worktreeRoot'], path.join(rt, 'worktrees'));
    doc.setIn(['workers', 'scratchRoot'], path.join(rt, 'scratch'));
    doc.setIn(['workers', 'projectsRegistryPath'], path.join(rt, 'PROJECTS.yaml'));
  }
  return doc.toString();
}

/**
 * Initializes `kimino-agent` runtime directories (`~/.kimino`), `.env` (`0o600`),
 * `config.yaml`, and customizable Vault soul seeds (`~/kimino-vault/soul/SOUL.md`,
 * `USER.md`, `RELATIONSHIP.md`) without overwriting existing user soul files.
 */
export function initializeKiminoEnvironment(
  options: InitializeKiminoOptions = {},
): InitializeKiminoResult {
  const homeDir = options.homeDir ?? os.homedir();
  const runtimeDir = path.resolve(
    expandHomePath(options.runtimeDir ?? '~/.kimino', homeDir),
  );
  const vaultDir = path.resolve(
    expandHomePath(options.vaultDir ?? '~/kimino-vault', homeDir),
  );
  const configPath = path.resolve(
    expandHomePath(options.configPath ?? path.join(runtimeDir, 'config.yaml'), homeDir),
  );
  const envPath = path.resolve(
    expandHomePath(options.envPath ?? path.join(runtimeDir, '.env'), homeDir),
  );

  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(runtimeDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(path.dirname(envPath), { recursive: true });

  let createdConfig = false;
  if (!fs.existsSync(configPath) || options.overwriteConfig) {
    const examplePath = resolveExampleConfigYamlPath();
    const baseTemplate = examplePath
      ? fs.readFileSync(examplePath, 'utf8')
      : FALLBACK_CONFIG_YAML_TEMPLATE;
    const renderedYaml = buildSeededConfigYaml({
      baseTemplate,
      ...(options.vaultDir ? { customVaultDir: vaultDir } : {}),
      ...(options.runtimeDir ? { customRuntimeDir: runtimeDir } : {}),
    });
    fs.writeFileSync(configPath, renderedYaml, { encoding: 'utf8', mode: 0o600 });
    createdConfig = true;
  }

  let createdEnv = false;
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, DEFAULT_ENV_TEMPLATE, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(envPath, 0o600);
    createdEnv = true;
  } else {
    try {
      fs.chmodSync(envPath, 0o600);
    } catch {
      // Ignore chmod failure on read-only FS
    }
  }

  const vaultInit = initializeVault({
    vaultDir,
    runtimePaths: {
      runtimeDir,
      dbPath: path.join(runtimeDir, 'kimino.db'),
      sessionsDir: path.join(runtimeDir, 'sessions'),
      modelsDir: path.join(runtimeDir, 'models'),
      scratchDir: path.join(runtimeDir, 'scratch'),
      worktreesDir: path.join(runtimeDir, 'worktrees'),
    },
    ...(options.soulTemplatesDir ? { soulTemplatesDir: options.soulTemplatesDir } : {}),
  });

  return {
    runtimeDir,
    vaultDir,
    configPath,
    envPath,
    createdConfig,
    createdEnv,
    vaultInit,
  };
}
