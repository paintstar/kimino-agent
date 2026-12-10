import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import {
  SECRET_MASK,
  maskSecretValue,
  type KiminoConfig,
} from '@kimino/core';

export const CSRF_HEADER_NAME = 'x-kimino-csrf' as const;
export const CSRF_HEADER_EXPECTED = '1' as const;

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const BUILTIN_LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);

function normalizeHostName(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function buildAllowedHostSet(configuredHost: string): Set<string> {
  const allowed = new Set<string>(BUILTIN_LOOPBACK_HOSTS);
  const norm = normalizeHostName(configuredHost);
  if (norm && norm !== '0.0.0.0' && norm !== '::') {
    allowed.add(norm);
    if (norm.includes(':')) {
      allowed.add(`[${norm}]`);
    }
  }
  return allowed;
}

/**
 * Parses a raw `Host` header into `{ hostname, port }` while rejecting userinfo,
 * whitespace, paths, or malformed port tokens.
 */
export function parseStrictHostHeader(
  rawHostHeader: string | undefined,
): { hostname: string; port?: string } | null {
  if (!rawHostHeader || typeof rawHostHeader !== 'string') {
    return null;
  }
  const trimmed = rawHostHeader.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) {
    return null;
  }

  // IPv6 bracketed literal: `[::1]` or `[::1]:3210`
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) {
      return null;
    }
    const ipv6Inner = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest === '') {
      return { hostname: ipv6Inner };
    }
    if (!/^:\d{1,5}$/.test(rest)) {
      return null;
    }
    const portNum = Number(rest.slice(1));
    if (portNum < 0 || portNum > 65535) {
      return null;
    }
    return { hostname: ipv6Inner, port: rest.slice(1) };
  }

  // Hostname or IPv4 with optional `:port`
  const firstColon = trimmed.indexOf(':');
  if (firstColon === -1) {
    return { hostname: trimmed.toLowerCase() };
  }
  const hostPart = trimmed.slice(0, firstColon).toLowerCase();
  const portPart = trimmed.slice(firstColon + 1);
  if (!hostPart || !/^\d{1,5}$/.test(portPart)) {
    return null;
  }
  const portNum = Number(portPart);
  if (portNum < 0 || portNum > 65535) {
    return null;
  }
  return { hostname: hostPart, port: portPart };
}

/**
 * Gate 1: DNS Rebinding Defense.
 * Only permits `127.0.0.1`, `localhost`, `[::1]`, or the explicitly configured `webui.host`.
 */
export function validateHostHeader(
  hostHeader: string | string[] | undefined,
  configuredHost: string,
): boolean {
  if (Array.isArray(hostHeader)) {
    return false;
  }
  const parsed = parseStrictHostHeader(hostHeader);
  if (!parsed) {
    return false;
  }
  const allowed = buildAllowedHostSet(configuredHost);
  return allowed.has(parsed.hostname);
}

/**
 * Gate 2: CSRF & Origin Defense for all state-mutating API endpoints.
 * Requires `X-Kimino-Csrf: 1` and verifies `Origin` (if present) points strictly to local host.
 */
export function isWriteMethod(method: string | undefined): boolean {
  return WRITE_HTTP_METHODS.has((method ?? 'GET').toUpperCase());
}

export function validateWriteCsrfAndOrigin(
  req: IncomingMessage,
  configuredHost: string,
): { ok: true } | { ok: false; error: string } {
  const csrfHeader = req.headers[CSRF_HEADER_NAME];
  const csrfVal = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
  if (csrfVal !== CSRF_HEADER_EXPECTED) {
    return {
      ok: false,
      error: 'Forbidden: missing or invalid X-Kimino-Csrf header',
    };
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    const originVal = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (!originVal || originVal === 'null') {
      return {
        ok: false,
        error: 'Forbidden: null or empty Origin header is not permitted',
      };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(originVal);
    } catch {
      return {
        ok: false,
        error: 'Forbidden: malformed Origin header',
      };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return {
        ok: false,
        error: 'Forbidden: unsupported Origin protocol',
      };
    }
    const allowed = buildAllowedHostSet(configuredHost);
    const originHost = normalizeHostName(parsedUrl.hostname);
    if (!allowed.has(originHost)) {
      return {
        ok: false,
        error: `Forbidden: cross-origin request from "${parsedUrl.origin}" denied`,
      };
    }
  }

  return { ok: true };
}

/**
 * Gate 4: Path Traversal & Symlink Escape Defense.
 * Verifies that `candidatePath` resolves strictly inside `baseDir` (not equal to `baseDir` itself
 * unless `allowEqualBase` is true, and never escaping via `../`, absolute path, or symlink).
 */
export function isPathStrictlyInsideDir(
  candidatePath: string,
  baseDir: string,
  allowEqualBase: boolean = false,
): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);

  const rel = path.relative(resolvedBase, resolvedCandidate);
  if (rel === '') {
    if (!allowEqualBase) {
      return false;
    }
  } else if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }

  // Also defend against symlink escapes when both paths exist on disk
  try {
    if (fs.existsSync(resolvedBase) && fs.existsSync(resolvedCandidate)) {
      const realBase = fs.realpathSync(resolvedBase);
      const realCandidate = fs.realpathSync(resolvedCandidate);
      const realRel = path.relative(realBase, realCandidate);
      if (realRel === '') {
        return allowEqualBase;
      }
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return false;
      }
    }
  } catch {
    return false;
  }

  return true;
}

/**
 * Sanitizes interpolated secret fields inside `KiminoConfig` so `GET /api/config`
 * never leaks raw channel secrets or IMAP/SMTP/CalDAV passwords.
 */
export function sanitizeConfigForClient(config: KiminoConfig): KiminoConfig {
  const cloned = structuredClone(config);

  if (cloned.channels.feishu.appSecret) {
    cloned.channels.feishu.appSecret = maskSecretValue(cloned.channels.feishu.appSecret);
  }
  if (cloned.channels.telegram.botToken) {
    cloned.channels.telegram.botToken = maskSecretValue(cloned.channels.telegram.botToken);
  }
  if (cloned.channels.qqOfficial.clientSecret) {
    cloned.channels.qqOfficial.clientSecret = maskSecretValue(
      cloned.channels.qqOfficial.clientSecret,
    );
  }

  cloned.mail.accounts = cloned.mail.accounts.map((acc) => ({
    ...acc,
    imap: {
      ...acc.imap,
      password: acc.imap.password ? maskSecretValue(acc.imap.password) : '',
    },
    ...(acc.smtp
      ? {
          smtp: {
            ...acc.smtp,
            password: acc.smtp.password ? maskSecretValue(acc.smtp.password) : '',
          },
        }
      : {}),
  }));

  cloned.calendar.providers = cloned.calendar.providers.map((prov) => ({
    ...prov,
    password: prov.password ? maskSecretValue(prov.password) : '',
  }));

  return cloned;
}

/**
 * Recursively drops string properties containing `SECRET_MASK` (`••••••••`) from a config patch
 * so masked previews from the UI never overwrite `${ENV_VAR}` placeholders in `config.yaml`.
 */
export function stripMaskedPlaceholdersFromPatch(
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === 'string') {
      if (value.includes(SECRET_MASK)) {
        continue;
      }
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === 'object' && !Array.isArray(item)
          ? stripMaskedPlaceholdersFromPatch(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === 'object') {
      const nested = stripMaskedPlaceholdersFromPatch(value as Record<string, unknown>);
      if (Object.keys(nested).length > 0) {
        out[key] = nested;
      }
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}
