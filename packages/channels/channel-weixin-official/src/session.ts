import fs from 'node:fs';
import path from 'node:path';
import * as qrcodeTerminal from 'qrcode-terminal';
import { z } from 'zod';
import type { KiminoConfig } from '@kimino/core';

export const DEFAULT_WEIXIN_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com';

export const WeixinPersistedSessionSchema = z.object({
  botToken: z.string().min(1),
  accountId: z.string().min(1),
  ownerUserId: z.string().optional(),
  baseUrl: z.string().min(1).default(DEFAULT_WEIXIN_ILINK_BASE_URL),
  syncCursor: z.string().default(''),
  authenticatedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type WeixinPersistedSession = z.infer<typeof WeixinPersistedSessionSchema>;

const DEFAULT_SESSION_SUFFIX = path.join('.kimino', 'sessions', 'weixin-official.json');

/**
 * Resolves the Weixin Official session file path from `KiminoConfig` with zero hardcoded personal paths.
 * Prefers `path.join(config.paths.runtimeDir, 'sessions', 'weixin-official.json')` when `sessionFile`
 * was left at the schema default while `runtimeDir` was customized.
 */
export function resolveWeixinSessionFilePath(
  config: KiminoConfig,
  explicitSessionFile?: string,
): string {
  if (explicitSessionFile && explicitSessionFile.trim().length > 0) {
    return path.resolve(explicitSessionFile);
  }
  const configured = config.channels.weixinOfficial.sessionFile;
  if (configured && !configured.endsWith(DEFAULT_SESSION_SUFFIX)) {
    return path.resolve(configured);
  }
  return path.join(config.paths.runtimeDir, 'sessions', 'weixin-official.json');
}

export async function loadWeixinSession(
  sessionFile: string,
): Promise<WeixinPersistedSession | null> {
  try {
    if (!fs.existsSync(sessionFile)) {
      return null;
    }
    const raw = await fs.promises.readFile(sessionFile, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return WeixinPersistedSessionSchema.parse(parsed);
  } catch {
    return null;
  }
}

export async function saveWeixinSession(
  sessionFile: string,
  session: WeixinPersistedSession,
): Promise<void> {
  const dir = path.dirname(sessionFile);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpFile = `${sessionFile}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(session, null, 2)}\n`;
  await fs.promises.writeFile(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmpFile, sessionFile);
}

export async function renderWeixinQrTerminal(
  qrContent: string,
  small: boolean = true,
): Promise<string> {
  const mod =
    (qrcodeTerminal as unknown as { default?: typeof qrcodeTerminal }).default ??
    qrcodeTerminal;
  return new Promise<string>((resolve) => {
    mod.generate(qrContent, { small }, (ascii: string) => {
      resolve(ascii);
    });
  });
}
