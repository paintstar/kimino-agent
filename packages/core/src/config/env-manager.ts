import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { expandHomePath } from './loader.js';

export const SECRET_MASK = '••••••••' as const;

export const DEFAULT_KNOWN_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'DEEPSEEK_API_KEY',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'TELEGRAM_BOT_TOKEN',
  'QQ_BOT_APP_ID',
  'QQ_BOT_CLIENT_SECRET',
  'MAIL_PRIMARY_ADDRESS',
  'MAIL_PRIMARY_USER',
  'MAIL_PRIMARY_PASSWORD',
  'CALDAV_ICLOUD_USER',
  'CALDAV_ICLOUD_APP_PASSWORD',
] as const;

export const KNOWN_ENV_KEYS = DEFAULT_KNOWN_ENV_KEYS;

export type EnvSecretSource = 'env_file' | 'process_env' | 'unset';

export interface EnvSecretMetadata {
  key: string;
  isSecret: boolean;
  configured: boolean;
  source: EnvSecretSource;
  maskedValue: string;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_LINE_ASSIGNMENT_PATTERN = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const SAFE_UNQUOTED_VALUE_PATTERN = /^[A-Za-z0-9_./:@+-]+=*$/;
const SECRET_KEY_MARKER_PATTERN = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)/i;
const PUBLIC_KEY_SUFFIX_PATTERN =
  /(?:^|_)(BASE_URL|URL|URI|ADDRESS|USER|USERNAME|APP_ID|ID|HOST|PORT|MODEL|PROVIDER|LOCALE|TIMEZONE)$/i;

/**
 * Masks a sensitive secret string so its full plaintext is never exposed.
 * - Empty string `""` returns `""`.
 * - Short values (`length <= 10`) return fixed `"••••••••"` to prevent length/character guessing.
 * - Longer values (`length > 10`) retain at most the first 3 chars and last 4 chars with `"••••••••"` in between.
 */
export function maskSecretValue(val: string): string {
  if (!val || val.length === 0) {
    return '';
  }
  if (val.length <= 10) {
    return SECRET_MASK;
  }
  return `${val.slice(0, 3)}${SECRET_MASK}${val.slice(-4)}`;
}

/**
 * Masks embedded HTTP/SOCKS URL userinfo passwords (`scheme://user:password@host`)
 * while leaving normal URLs without passwords untouched.
 */
export function redactUrlCredentials(val: string): string {
  if (!val || !val.includes('@') || !val.includes('://')) {
    return val;
  }
  return val.replace(
    /^([a-z][a-z0-9+.-]*:\/\/[^/?#@:]+:)([^/?#@]+)(@)/i,
    `$1${SECRET_MASK}$3`,
  );
}

/**
 * Classifies whether an environment variable key holds sensitive credentials (`isSecret: true`)
 * versus non-secret endpoint/account identifiers (`*_BASE_URL`, `*_ADDRESS`, `*_USER`, `*_APP_ID`, etc.).
 * Fails closed (`true`) for unrecognized custom keys.
 */
export function isSecretEnvKey(key: string): boolean {
  const trimmed = key.trim();
  if (SECRET_KEY_MARKER_PATTERN.test(trimmed)) {
    return true;
  }
  if (PUBLIC_KEY_SUFFIX_PATTERN.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Serializes a single `.env` value safely on one line, neutralizing newline/CR/NUL
 * and quote breakout `.env` injection attacks.
 */
export function formatEnvValue(val: string | null): string {
  if (val === null || val === '') {
    return '';
  }
  const cleaned = val.replace(/\0/g, '');
  if (cleaned === '') {
    return '';
  }
  if (SAFE_UNQUOTED_VALUE_PATTERN.test(cleaned)) {
    return cleaned;
  }
  if (
    !cleaned.includes('\n') &&
    !cleaned.includes('\r') &&
    !cleaned.includes("'") &&
    (cleaned.includes('"') || cleaned.includes('\\'))
  ) {
    return `'${cleaned}'`;
  }
  const escaped = cleaned
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

/**
 * Inspects `.env` file and live environment variables, returning masked metadata
 * for known keys plus any additional custom keys present in `.env`.
 */
export function inspectEnvSecrets(
  envPath: string,
  knownKeys: readonly string[] = DEFAULT_KNOWN_ENV_KEYS,
  liveEnv: NodeJS.ProcessEnv = process.env,
): EnvSecretMetadata[] {
  const resolvedEnvPath = path.resolve(expandHomePath(envPath));
  const fileEnv: Record<string, string> = {};

  if (fs.existsSync(resolvedEnvPath)) {
    Object.assign(fileEnv, dotenv.parse(fs.readFileSync(resolvedEnvPath, 'utf8')));
  }

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of knownKeys) {
    if (key && !seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of Object.keys(fileEnv)) {
    if (key && !seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }

  return orderedKeys.map((key) => {
    const isSecret = isSecretEnvKey(key);
    const fileVal = fileEnv[key];
    const procVal = liveEnv[key];
    const hasFileVal = fileVal !== undefined && fileVal !== '';
    const hasProcVal = procVal !== undefined && procVal !== '';

    let source: EnvSecretSource = 'unset';
    let effectiveValue = '';

    if (hasFileVal) {
      if (hasProcVal && procVal !== fileVal) {
        source = 'process_env';
        effectiveValue = procVal;
      } else {
        source = 'env_file';
        effectiveValue = fileVal;
      }
    } else if (hasProcVal) {
      source = 'process_env';
      effectiveValue = procVal;
    }

    const configured = source !== 'unset';
    const maskedValue = !configured
      ? ''
      : isSecret
        ? maskSecretValue(effectiveValue)
        : redactUrlCredentials(effectiveValue);

    return {
      key,
      isSecret,
      configured,
      source,
      maskedValue,
    };
  });
}

/**
 * Losslessly updates or appends key-value entries in `.env` while preserving comments
 * and line order, escaping newlines/quotes against `.env` injection, writing atomically
 * with `0o600` permissions, and synchronously updating `targetEnv` when provided.
 */
export function upsertEnvFileSecrets(
  envPath: string,
  updates: Record<string, string | null>,
  targetEnv?: Record<string, string | undefined>,
): void {
  const entries = Object.entries(updates);
  for (const [key] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid environment variable key: "${key}"`);
    }
  }

  const resolvedEnvPath = path.resolve(expandHomePath(envPath));
  const rawLines: string[] = [];

  if (fs.existsSync(resolvedEnvPath)) {
    const existingText = fs.readFileSync(resolvedEnvPath, 'utf8');
    if (existingText.length > 0) {
      const split = existingText.split(/\r?\n/);
      if (split.length > 0 && split[split.length - 1] === '') {
        split.pop();
      }
      rawLines.push(...split);
    }
  }

  const outputLines: string[] = [];
  const handledKeys = new Set<string>();

  for (const line of rawLines) {
    const match = ENV_LINE_ASSIGNMENT_PATTERN.exec(line);
    if (!match) {
      outputLines.push(line);
      continue;
    }

    const prefix = match[1] ?? '';
    const key = match[2]!;
    if (!Object.prototype.hasOwnProperty.call(updates, key)) {
      outputLines.push(line);
      continue;
    }

    if (!handledKeys.has(key)) {
      const nextVal = updates[key] ?? null;
      outputLines.push(`${prefix}${key}=${formatEnvValue(nextVal)}`);
      handledKeys.add(key);
    }
  }

  for (const [key, val] of entries) {
    if (!handledKeys.has(key)) {
      outputLines.push(`${key}=${formatEnvValue(val ?? null)}`);
      handledKeys.add(key);
    }
  }

  const finalText = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';

  fs.mkdirSync(path.dirname(resolvedEnvPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${resolvedEnvPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, finalText, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod error on filesystems without POSIX permissions
    }
    fs.renameSync(tmpPath, resolvedEnvPath);
    try {
      fs.chmodSync(resolvedEnvPath, 0o600);
    } catch {
      // Ignore chmod error on filesystems without POSIX permissions
    }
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

  if (targetEnv) {
    for (const [key, val] of entries) {
      if (val === null) {
        delete targetEnv[key];
      } else {
        targetEnv[key] = val;
      }
    }
  }
}
