import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import {
  SECRET_MASK,
  maskSecretValue,
  redactUrlCredentials,
  type KiminoConfig,
} from '@kimino/core';
import { parse as parseYaml } from 'yaml';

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
  if (Array.isArray(csrfHeader) || csrfHeader !== CSRF_HEADER_EXPECTED) {
    return {
      ok: false,
      error: 'Forbidden: missing or invalid X-Kimino-Csrf header',
    };
  }

  const allowed = buildAllowedHostSet(configuredHost);

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (Array.isArray(rawOrigin) || !rawOrigin || rawOrigin === 'null') {
      return {
        ok: false,
        error: 'Forbidden: null, duplicate, or empty Origin header is not permitted',
      };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawOrigin);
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
    const originHost = normalizeHostName(parsedUrl.hostname);
    if (!allowed.has(originHost)) {
      return {
        ok: false,
        error: `Forbidden: cross-origin request from "${parsedUrl.origin}" denied`,
      };
    }
  }

  const rawReferer = req.headers.referer;
  if (rawReferer !== undefined) {
    if (Array.isArray(rawReferer) || !rawReferer) {
      return {
        ok: false,
        error: 'Forbidden: duplicate or empty Referer header is not permitted',
      };
    }
    let parsedRef: URL;
    try {
      parsedRef = new URL(rawReferer);
    } catch {
      return {
        ok: false,
        error: 'Forbidden: malformed Referer header',
      };
    }
    if (parsedRef.protocol !== 'http:' && parsedRef.protocol !== 'https:') {
      return {
        ok: false,
        error: 'Forbidden: unsupported Referer protocol',
      };
    }
    const refererHost = normalizeHostName(parsedRef.hostname);
    if (!allowed.has(refererHost)) {
      return {
        ok: false,
        error: `Forbidden: cross-origin Referer "${parsedRef.origin}" denied`,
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
  } else if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
      if (
        realRel === '..' ||
        realRel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRel)
      ) {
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

  for (const slot of ['chat', 'fast', 'dream'] as const) {
    if (cloned.llm.slots[slot].baseUrl) {
      cloned.llm.slots[slot].baseUrl = redactUrlCredentials(cloned.llm.slots[slot].baseUrl);
    }
  }
  if (cloned.embedding.cloudFallback.baseUrl) {
    cloned.embedding.cloudFallback.baseUrl = redactUrlCredentials(
      cloned.embedding.cloudFallback.baseUrl,
    );
  }
  if (cloned.speech.cloudFallback.baseUrl) {
    cloned.speech.cloudFallback.baseUrl = redactUrlCredentials(
      cloned.speech.cloudFallback.baseUrl,
    );
  }
  if (cloned.acgRadar.rsshubBaseUrl) {
    cloned.acgRadar.rsshubBaseUrl = redactUrlCredentials(cloned.acgRadar.rsshubBaseUrl);
  }

  if (cloned.channels.feishu.appSecret) {
    cloned.channels.feishu.appSecret = maskSecretValue(cloned.channels.feishu.appSecret);
  }
  if (cloned.channels.telegram.botToken) {
    cloned.channels.telegram.botToken = maskSecretValue(cloned.channels.telegram.botToken);
  }
  if (cloned.channels.telegram.proxyUrl) {
    cloned.channels.telegram.proxyUrl = redactUrlCredentials(
      cloned.channels.telegram.proxyUrl,
    );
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
    serverUrl: prov.serverUrl ? redactUrlCredentials(prov.serverUrl) : '',
    password: prov.password ? maskSecretValue(prov.password) : '',
  }));

  return cloned;
}

const CONFIG_SECRET_FIELD_NAMES = new Set([
  'appSecret',
  'botToken',
  'clientSecret',
  'password',
]);

/**
 * Recursively drops string properties containing `SECRET_MASK` (`••••••••`) — and drops
 * empty/blank strings on secret credential fields (`appSecret`, `botToken`, `clientSecret`,
 * `password`) — from a config patch so masked previews or untouched blank password inputs
 * from the UI never overwrite `${ENV_VAR}` placeholders or existing secrets in `config.yaml`.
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
      if (CONFIG_SECRET_FIELD_NAMES.has(key) && value.trim().length === 0) {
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

function isUnchangedSecretPatchValue(val: unknown): boolean {
  return (
    val === undefined ||
    (typeof val === 'string' && (val.trim().length === 0 || val.includes(SECRET_MASK)))
  );
}

/**
 * When `mail.accounts` or `calendar.providers` arrays are patched via `PATCH /api/config`,
 * `yaml` replaces sequence nodes as a whole. This helper restores existing raw YAML
 * `password` values (such as `"${MAIL_PRIMARY_PASSWORD:-}"` or configured credentials)
 * whenever the incoming patch omitted `password` or passed `""` / `"••••••••"`.
 */
export function preserveExistingYamlArraySecrets(
  existingRawYaml: string,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (!existingRawYaml.trim()) {
    return patch;
  }

  let rawDoc: Record<string, unknown>;
  try {
    const parsed = parseYaml(existingRawYaml);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return patch;
    }
    rawDoc = parsed as Record<string, unknown>;
  } catch {
    return patch;
  }

  const out: Record<string, unknown> = { ...patch };

  // 1. Preserve `mail.accounts[*].imap.password` & `smtp.password`
  if (out.mail && typeof out.mail === 'object' && !Array.isArray(out.mail)) {
    const mailPatch = { ...(out.mail as Record<string, unknown>) };
    const rawMail =
      rawDoc.mail && typeof rawDoc.mail === 'object' && !Array.isArray(rawDoc.mail)
        ? (rawDoc.mail as Record<string, unknown>)
        : undefined;
    const rawAccounts = Array.isArray(rawMail?.accounts)
      ? (rawMail!.accounts as Array<Record<string, unknown>>)
      : [];

    if (Array.isArray(mailPatch.accounts) && rawAccounts.length > 0) {
      mailPatch.accounts = mailPatch.accounts.map((accItem, idx) => {
        if (!accItem || typeof accItem !== 'object' || Array.isArray(accItem)) {
          return accItem;
        }
        const acc = { ...(accItem as Record<string, unknown>) };
        const existingAcc =
          (typeof acc.id === 'string'
            ? rawAccounts.find((r) => r && typeof r === 'object' && r.id === acc.id)
            : undefined) ?? rawAccounts[idx];
        if (!existingAcc || typeof existingAcc !== 'object') {
          return acc;
        }

        if (acc.imap && typeof acc.imap === 'object' && !Array.isArray(acc.imap)) {
          const imapPatch = { ...(acc.imap as Record<string, unknown>) };
          const existingImap =
            existingAcc.imap && typeof existingAcc.imap === 'object'
              ? (existingAcc.imap as Record<string, unknown>)
              : undefined;
          if (
            isUnchangedSecretPatchValue(imapPatch.password) &&
            typeof existingImap?.password === 'string' &&
            existingImap.password.length > 0
          ) {
            imapPatch.password = existingImap.password;
          }
          acc.imap = imapPatch;
        }

        if (acc.smtp && typeof acc.smtp === 'object' && !Array.isArray(acc.smtp)) {
          const smtpPatch = { ...(acc.smtp as Record<string, unknown>) };
          const existingSmtp =
            existingAcc.smtp && typeof existingAcc.smtp === 'object'
              ? (existingAcc.smtp as Record<string, unknown>)
              : undefined;
          if (
            isUnchangedSecretPatchValue(smtpPatch.password) &&
            typeof existingSmtp?.password === 'string' &&
            existingSmtp.password.length > 0
          ) {
            smtpPatch.password = existingSmtp.password;
          }
          acc.smtp = smtpPatch;
        }

        return acc;
      });
      out.mail = mailPatch;
    }
  }

  // 2. Preserve `calendar.providers[*].password`
  if (out.calendar && typeof out.calendar === 'object' && !Array.isArray(out.calendar)) {
    const calPatch = { ...(out.calendar as Record<string, unknown>) };
    const rawCal =
      rawDoc.calendar &&
      typeof rawDoc.calendar === 'object' &&
      !Array.isArray(rawDoc.calendar)
        ? (rawDoc.calendar as Record<string, unknown>)
        : undefined;
    const rawProviders = Array.isArray(rawCal?.providers)
      ? (rawCal!.providers as Array<Record<string, unknown>>)
      : [];

    if (Array.isArray(calPatch.providers) && rawProviders.length > 0) {
      calPatch.providers = calPatch.providers.map((provItem, idx) => {
        if (!provItem || typeof provItem !== 'object' || Array.isArray(provItem)) {
          return provItem;
        }
        const prov = { ...(provItem as Record<string, unknown>) };
        const existingProv =
          (typeof prov.id === 'string'
            ? rawProviders.find((r) => r && typeof r === 'object' && r.id === prov.id)
            : undefined) ?? rawProviders[idx];
        if (
          existingProv &&
          typeof existingProv === 'object' &&
          isUnchangedSecretPatchValue(prov.password) &&
          typeof existingProv.password === 'string' &&
          existingProv.password.length > 0
        ) {
          prov.password = existingProv.password;
        }
        return prov;
      });
      out.calendar = calPatch;
    }
  }

  return out;
}
