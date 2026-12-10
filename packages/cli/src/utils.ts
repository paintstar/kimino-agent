import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SOUL_PIXEL_BADGES,
  expandHomePath,
  type BuiltinChannelId,
  type ChannelId,
  type ChattinessTier,
  type SoulPixelState,
} from '@kimino/core';
import { parseDocument } from 'yaml';

export const CHATTINESS_LABELS: Readonly<Record<ChattinessTier, string>> = {
  0: '0 - 绝对勿扰 (DND)',
  1: '1 - 硬核管家 (Strict Butler)',
  2: '2 - 均衡搭档 (Balanced Partner)',
  3: '3 - 元气常伴 (Lively Companion)',
} as const;

export interface RuntimeControlPaths {
  runtimeDir: string;
  pidPath: string;
  socketPath: string;
  logDir: string;
  logFilePath: string;
  allowlistFilePath: string;
}

export function resolveRuntimeControlPaths(
  runtimeDirInput: string,
  homeDir: string = os.homedir(),
): RuntimeControlPaths {
  const runtimeDir = path.resolve(expandHomePath(runtimeDirInput, homeDir));
  const logDir = path.join(runtimeDir, 'logs');
  return {
    runtimeDir,
    pidPath: path.join(runtimeDir, 'daemon.pid'),
    socketPath: path.join(runtimeDir, 'daemon.sock'),
    logDir,
    logFilePath: path.join(logDir, 'kimino.log'),
    allowlistFilePath: path.join(runtimeDir, 'sessions', 'paired-allowlist.json'),
  };
}

/**
 * Formats a `SoulPixelState` into its canonical CLI badge, e.g. `[✦ 安静待命]`.
 */
export function formatSoulBadge(state: SoulPixelState): string {
  const info = SOUL_PIXEL_BADGES[state] ?? SOUL_PIXEL_BADGES.idle_gaze;
  return `[${info.symbol} ${info.labelZh}]`;
}

/**
 * Normalizes friendly CLI channel aliases (`weixin`, `wechat`, `wx`, `qq`, `tg`, `lark`)
 * into canonical `Kimino` channel identifiers.
 */
export function normalizeChannelId(raw: string): ChannelId {
  const cleaned = raw.trim().toLowerCase();
  switch (cleaned) {
    case 'feishu':
    case 'lark':
    case 'fs':
      return 'feishu';
    case 'telegram':
    case 'tg':
      return 'telegram';
    case 'weixin':
    case 'wechat':
    case 'wx':
    case 'weixin-official':
      return 'weixin-official';
    case 'qq':
    case 'qq-official':
      return 'qq-official';
    case 'cli':
      return 'cli';
    case 'webui':
      return 'webui';
    default:
      return cleaned;
  }
}

export function isOfficialImChannel(
  channel: ChannelId,
): channel is Exclude<BuiltinChannelId, 'cli' | 'webui'> {
  return (
    channel === 'feishu' ||
    channel === 'telegram' ||
    channel === 'weixin-official' ||
    channel === 'qq-official'
  );
}

export type PersistedAllowlistMap = Partial<Record<string, string[]>>;

export function loadPersistedAllowlist(allowlistFilePath: string): PersistedAllowlistMap {
  try {
    if (!fs.existsSync(allowlistFilePath)) {
      return {};
    }
    const raw = fs.readFileSync(allowlistFilePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: PersistedAllowlistMap = {};
    for (const [channel, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        out[channel] = Array.from(
          new Set(list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)),
        );
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function savePersistedAllowlistEntry(
  allowlistFilePath: string,
  channel: ChannelId,
  senderId: string,
): PersistedAllowlistMap {
  const normalizedChannel = normalizeChannelId(channel);
  const trimmedSender = senderId.trim();
  const current = loadPersistedAllowlist(allowlistFilePath);
  if (!trimmedSender) {
    return current;
  }
  const existing = new Set(current[normalizedChannel] ?? []);
  existing.add(trimmedSender);
  current[normalizedChannel] = Array.from(existing);

  fs.mkdirSync(path.dirname(allowlistFilePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${allowlistFilePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, allowlistFilePath);
  return current;
}

/**
 * Prunes any sender IDs not present in `retainedSenderIds` from `paired-allowlist.json`
 * for `channel` (including normalizing any legacy alias keys for that channel).
 */
export function prunePersistedAllowlistForChannel(
  allowlistFilePath: string,
  channel: ChannelId,
  retainedSenderIds: Iterable<string>,
): PersistedAllowlistMap {
  if (!fs.existsSync(allowlistFilePath)) {
    return {};
  }
  const targetChannel = normalizeChannelId(channel);
  const retainedSet = new Set(
    Array.from(retainedSenderIds, (id) => id.trim()).filter((id) => id.length > 0),
  );
  const current = loadPersistedAllowlist(allowlistFilePath);
  let mutated = false;

  for (const [rawKey, list] of Object.entries(current)) {
    if (normalizeChannelId(rawKey) !== targetChannel || !Array.isArray(list)) {
      continue;
    }
    const filtered = list.filter((id) => retainedSet.has(id));
    if (filtered.length !== list.length || rawKey !== targetChannel) {
      mutated = true;
      delete current[rawKey];
      if (filtered.length > 0) {
        const merged = new Set([...(current[targetChannel] ?? []), ...filtered]);
        current[targetChannel] = Array.from(merged);
      }
    }
  }

  if (mutated) {
    fs.mkdirSync(path.dirname(allowlistFilePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${allowlistFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, allowlistFilePath);
  }

  return current;
}

const CHANNEL_YAML_KEY_MAP: Record<Exclude<BuiltinChannelId, 'cli' | 'webui'>, string> = {
  feishu: 'feishu',
  telegram: 'telegram',
  'weixin-official': 'weixinOfficial',
  'qq-official': 'qqOfficial',
};

/**
 * Safely appends `senderId` into `channels.<key>.allowedSenderIds` inside an on-disk
 * `config.yaml` while preserving comments and `${ENV_VAR}` placeholders via `yaml.parseDocument`.
 */
export function syncAllowlistToConfigYaml(
  configPath: string | undefined,
  channel: ChannelId,
  senderId: string,
): boolean {
  if (!configPath || !isOfficialImChannel(channel) || !fs.existsSync(configPath)) {
    return false;
  }
  try {
    const yamlKey = CHANNEL_YAML_KEY_MAP[channel];
    const rawText = fs.readFileSync(configPath, 'utf8');
    const doc = parseDocument(rawText);
    const existingSeq = doc.getIn(['channels', yamlKey, 'allowedSenderIds'], true) as
      | { toJSON?: () => unknown }
      | undefined;
    const currentValues = Array.isArray(existingSeq?.toJSON?.())
      ? (existingSeq!.toJSON!() as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    if (!currentValues.includes(senderId)) {
      doc.setIn(['channels', yamlKey, 'allowedSenderIds'], [...currentValues, senderId]);
      const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, doc.toString(), 'utf8');
      fs.renameSync(tmpPath, configPath);
    }
    return true;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function readPidFile(pidPath: string): number | null {
  try {
    if (!fs.existsSync(pidPath)) {
      return null;
    }
    const raw = fs.readFileSync(pidPath, 'utf8').trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}
