import { interpolateEnvString, type KiminoConfig } from '@kimino/core';
import { DAVClient } from 'tsdav';
import type {
  CaldavClientFactory,
  CaldavClientLike,
  ResolvedCalendarProvider,
} from './types.js';

type RawCalendarProviderConfig = KiminoConfig['calendar']['providers'][number];

function normalizeProviderEnvPrefix(providerId: string): string {
  const sanitized = providerId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `KIMINO_CALENDAR_${sanitized || 'DEFAULT'}`;
}

export function resolveCalendarSecretFromEnv(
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

export function resolveCalendarProviderConfig(
  provider: RawCalendarProviderConfig,
  env: Record<string, string | undefined>,
): ResolvedCalendarProvider {
  const prefix = normalizeProviderEnvPrefix(provider.id);
  const username = resolveCalendarSecretFromEnv(provider.username, env, [
    `${prefix}_USERNAME`,
    `${prefix}_USER`,
  ]);
  const password = resolveCalendarSecretFromEnv(provider.password, env, [
    `${prefix}_PASSWORD`,
    `${prefix}_APP_PASSWORD`,
  ]);

  return {
    id: provider.id,
    label: provider.label,
    enabled: provider.enabled,
    serverUrl: provider.serverUrl.trim(),
    username,
    password,
    defaultCalendarName: provider.defaultCalendarName.trim() || 'Personal',
  };
}

export function validateCaldavProviderCredentials(
  provider: ResolvedCalendarProvider,
): string | null {
  if (!provider.serverUrl) {
    return `CalDAV provider "${provider.id}" is missing serverUrl`;
  }
  if (!provider.username) {
    return `CalDAV provider "${provider.id}" is missing username`;
  }
  if (!provider.password) {
    return `CalDAV provider "${provider.id}" is missing password (configure via .env)`;
  }
  return null;
}

/**
 * Default production `tsdav` `DAVClient` factory compatible with Apple iCloud,
 * Fastmail, Nextcloud, Radicale, and Baikal CalDAV servers.
 */
export const defaultCaldavClientFactory: CaldavClientFactory = (
  provider: ResolvedCalendarProvider,
): CaldavClientLike => {
  const client = new DAVClient({
    serverUrl: provider.serverUrl,
    credentials: {
      username: provider.username,
      password: provider.password,
    },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
  });
  return client as unknown as CaldavClientLike;
};
