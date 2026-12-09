import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOUL_FILE_NAMES = ['SOUL.md', 'USER.md', 'RELATIONSHIP.md'] as const;
export type SoulFileName = (typeof SOUL_FILE_NAMES)[number];

const FALLBACK_SOUL_TEMPLATES: Record<SoulFileName, string> = {
  'SOUL.md':
    '# SOUL.md — Kimino\n\n> **写入保护说明**：本文件由 `SoulService` 物理锁定为只读，仅能通过审批提案修改。\n',
  'USER.md': '# USER.md — 关于你的个人档案与偏好配置\n',
  'RELATIONSHIP.md': '# RELATIONSHIP.md — 我们的长期默契与共同记忆\n',
};

/**
 * Formats a possessive prefix in Chinese with clean Latin/CJK spacing
 * (e.g., `"Kimino"` -> `"Kimino 的"`, `"小管家"` -> `"小管家的"`).
 */
export function formatPossessiveZh(displayName: string): string {
  const clean = displayName.trim() || 'Kimino';
  return /[A-Za-z0-9]$/.test(clean) ? `${clean} 的` : `${clean}的`;
}

/**
 * Ensures a directory exists recursively.
 */
export async function ensureDir(dirPath: string): Promise<void> {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

/**
 * Atomically writes UTF-8 text to `targetPath` by writing a temporary sibling file
 * and renaming it into place, preventing torn or corrupted files on crash.
 */
export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  await ensureDir(parentDir);

  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(parentDir, `.${path.basename(resolved)}.${suffix}`);

  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(tmpPath, 'w', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.promises.rename(tmpPath, resolved);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Walks upward from module directory and `process.cwd()` to find `templates/vault/soul`
 * without hardcoding any machine-specific paths.
 */
export function resolveDefaultSoulTemplatesDir(): string | null {
  const candidates: string[] = [];
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));

  let cursor = moduleDir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(cursor, 'templates', 'vault', 'soul'));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  let cwdCursor = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(path.join(cwdCursor, 'templates', 'vault', 'soul'));
    const parent = path.dirname(cwdCursor);
    if (parent === cwdCursor) break;
    cwdCursor = parent;
  }

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'SOUL.md'))) {
      return candidate;
    }
  }

  return null;
}

/**
 * Seeds `SOUL.md`, `USER.md`, and `RELATIONSHIP.md` under `<vaultDir>/soul/`
 * if missing, strictly using exclusive creation flags (`COPYFILE_EXCL` / `wx`)
 * so existing files are NEVER overwritten.
 */
export function ensureSoulFilesSeeded(vaultDir: string, explicitTemplatesDir?: string): void {
  const soulDir = path.resolve(vaultDir, 'soul');
  fs.mkdirSync(soulDir, { recursive: true });

  const templatesDir =
    explicitTemplatesDir !== undefined
      ? path.resolve(explicitTemplatesDir)
      : resolveDefaultSoulTemplatesDir();

  for (const fileName of SOUL_FILE_NAMES) {
    const targetPath = path.join(soulDir, fileName);
    if (fs.existsSync(targetPath)) {
      continue;
    }

    const templatePath = templatesDir ? path.join(templatesDir, fileName) : null;
    try {
      if (templatePath && fs.existsSync(templatePath)) {
        fs.copyFileSync(templatePath, targetPath, fs.constants.COPYFILE_EXCL);
      } else {
        fs.writeFileSync(targetPath, FALLBACK_SOUL_TEMPLATES[fileName], {
          encoding: 'utf8',
          flag: 'wx',
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error;
      }
    }
  }
}

/**
 * Formats a `Date` as `YYYY-MM-DD` in the given IANA timezone.
 */
export function formatLocalDateYmd(date: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/**
 * Formats a `Date` as `YYYY-MM-DD HH:mm:ss (TimeZone)` for human-readable volatile context.
 */
export function formatLocalTimestamp(date: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes, fallback: string): string =>
    parts.find((p) => p.type === type)?.value ?? fallback;

  const ymd = `${get('year', '1970')}-${get('month', '01')}-${get('day', '01')}`;
  const hms = `${get('hour', '00')}:${get('minute', '00')}:${get('second', '00')}`;
  return `${ymd} ${hms} (${timeZone})`;
}

/**
 * Parses an `"HH:MM"` string into minutes since midnight (`0..1439`).
 */
export function parseHhMmToMinutes(hhmm: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) {
    throw new Error(`Invalid HH:MM time format: "${hhmm}"`);
  }
  const hours = Number.parseInt(match[1]!, 10);
  const minutes = Number.parseInt(match[2]!, 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new RangeError(`Time out of range (00:00..23:59): "${hhmm}"`);
  }
  return hours * 60 + minutes;
}

/**
 * Returns local minutes since midnight (`0..1439`) for `date` in `timeZone`.
 */
export function getLocalMinutesSinceMidnight(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(date);
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minuteStr = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const hours = Number.parseInt(hourStr, 10) % 24;
  const minutes = Number.parseInt(minuteStr, 10);
  return hours * 60 + minutes;
}

/**
 * Truncates text cleanly to `maxChars` with an ellipsis if needed.
 */
export function truncateText(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}
