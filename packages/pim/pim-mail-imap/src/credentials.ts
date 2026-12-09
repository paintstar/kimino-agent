import { interpolateEnvString, type KiminoConfig } from '@kimino/core';
import type { ResolvedEndpointCredentials, ResolvedMailAccount } from './types.js';

type RawMailAccountConfig = KiminoConfig['mail']['accounts'][number];
type RawEndpointConfig = RawMailAccountConfig['imap'];

function normalizeAccountEnvPrefix(accountId: string): string {
  const sanitized = accountId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `KIMINO_MAIL_${sanitized || 'DEFAULT'}`;
}

/**
 * Resolves a secret or config string strictly from environment variables when
 * configured via `${VAR}`, `$VAR`, `env:VAR`, or falls back to conventional
 * `KIMINO_MAIL_<ACCOUNT_ID>_*` environment keys when omitted in `config.yaml`.
 */
export function resolveSecretFromEnv(
  rawValue: string,
  env: Record<string, string | undefined>,
  fallbackEnvKeys: readonly string[] = [],
): string {
  const trimmed = rawValue.trim();

  if (trimmed.startsWith('env:')) {
    const key = trimmed.slice(4).trim();
    return key ? (env[key] ?? '') : '';
  }

  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    const key = trimmed.slice(1);
    return env[key] ?? '';
  }

  if (trimmed.includes('${')) {
    const interpolated = interpolateEnvString(trimmed, env).trim();
    if (interpolated.length > 0) {
      return interpolated;
    }
  } else if (trimmed.length > 0) {
    return trimmed;
  }

  for (const key of fallbackEnvKeys) {
    const candidate = env[key];
    if (candidate !== undefined && candidate.length > 0) {
      return candidate;
    }
  }

  return '';
}

function resolveEndpoint(
  endpoint: RawEndpointConfig,
  defaultEmail: string,
  env: Record<string, string | undefined>,
  userEnvKeys: readonly string[],
  passwordEnvKeys: readonly string[],
): ResolvedEndpointCredentials {
  const user =
    resolveSecretFromEnv(endpoint.user, env, userEnvKeys) || defaultEmail.trim();
  const password = resolveSecretFromEnv(endpoint.password, env, passwordEnvKeys);

  return {
    host: endpoint.host.trim(),
    port: endpoint.port,
    secure: endpoint.secure,
    user,
    password,
  };
}

/**
 * Resolves all configured IMAP/SMTP accounts without hardcoding any credentials.
 */
export function resolveMailAccountConfig(
  account: RawMailAccountConfig,
  env: Record<string, string | undefined>,
): ResolvedMailAccount {
  const prefix = normalizeAccountEnvPrefix(account.id);
  const email = resolveSecretFromEnv(account.email, env, [`${prefix}_EMAIL`]);

  const imap = resolveEndpoint(
    account.imap,
    email,
    env,
    [`${prefix}_IMAP_USER`, `${prefix}_USER`],
    [`${prefix}_IMAP_PASSWORD`, `${prefix}_PASSWORD`],
  );

  let smtp: ResolvedEndpointCredentials | undefined;
  if (account.smtp) {
    const resolvedSmtp = resolveEndpoint(
      account.smtp,
      email || imap.user,
      env,
      [`${prefix}_SMTP_USER`, `${prefix}_USER`],
      [`${prefix}_SMTP_PASSWORD`, `${prefix}_PASSWORD`],
    );
    // Common single-app-password setups share the IMAP app password when SMTP password is left blank
    smtp = {
      ...resolvedSmtp,
      user: resolvedSmtp.user || imap.user,
      password: resolvedSmtp.password || imap.password,
    };
  }

  const folders =
    account.folders.length > 0
      ? Array.from(new Set(account.folders.map((f) => f.trim()).filter(Boolean)))
      : ['INBOX'];

  return {
    id: account.id,
    label: account.label,
    enabled: account.enabled,
    email: email || imap.user,
    folders,
    imap,
    ...(smtp ? { smtp } : {}),
  };
}

export function validateImapCredentials(account: ResolvedMailAccount): string | null {
  if (!account.imap.host) {
    return `Account "${account.id}" is missing IMAP host`;
  }
  if (!account.imap.user) {
    return `Account "${account.id}" is missing IMAP user`;
  }
  if (!account.imap.password) {
    return `Account "${account.id}" is missing IMAP password (configure via .env)`;
  }
  return null;
}

export function validateSmtpCredentials(account: ResolvedMailAccount): string | null {
  if (!account.smtp) {
    return `Account "${account.id}" does not have an SMTP endpoint configured`;
  }
  if (!account.smtp.host) {
    return `Account "${account.id}" is missing SMTP host`;
  }
  if (!account.smtp.user) {
    return `Account "${account.id}" is missing SMTP user`;
  }
  if (!account.smtp.password) {
    return `Account "${account.id}" is missing SMTP password (configure via .env)`;
  }
  return null;
}
