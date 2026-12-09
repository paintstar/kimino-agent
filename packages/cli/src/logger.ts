import fs from 'node:fs';
import path from 'node:path';
import type { KiminoConfig } from '@kimino/core';

export type LogLevel = KiminoConfig['logLevel'];

const LOG_LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface KiminoLoggerOptions {
  logFilePath: string;
  level?: LogLevel;
  /** Rotate `kimino.log` when file exceeds `maxBytes` (default: `5 * 1024 * 1024`, 5 MiB). */
  maxBytes?: number;
  /** Number of rotated `.1`, `.2`, ... archive files retained (default: `3`). */
  maxBackups?: number;
  /** Mirror formatted log lines to console stream (used for `kimino start --foreground`). */
  consoleStream?: NodeJS.WritableStream;
  now?: () => Date;
}

/**
 * Structured JSON-lines logger for `KiminoDaemon` with size-based file rotation
 * and deterministic zero-handle teardown (`appendFileSync` keeps zero idle FDs open).
 */
export class KiminoLogger {
  readonly logFilePath: string;

  private readonly minLevelOrder: number;
  private readonly maxBytes: number;
  private readonly maxBackups: number;
  private readonly consoleStream?: NodeJS.WritableStream;
  private readonly nowFn: () => Date;
  private closed = false;

  constructor(options: KiminoLoggerOptions) {
    this.logFilePath = path.resolve(options.logFilePath);
    this.minLevelOrder = LOG_LEVEL_ORDER[options.level ?? 'info'] ?? LOG_LEVEL_ORDER.info;
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.maxBackups = Math.max(1, options.maxBackups ?? 3);
    this.consoleStream = options.consoleStream;
    this.nowFn = options.now ?? (() => new Date());

    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  debug(scope: string, msg: string, data?: Record<string, unknown>): void {
    this.write('debug', scope, msg, data);
  }

  info(scope: string, msg: string, data?: Record<string, unknown>): void {
    this.write('info', scope, msg, data);
  }

  warn(scope: string, msg: string, data?: Record<string, unknown>): void {
    this.write('warn', scope, msg, data);
  }

  error(scope: string, msg: string, data?: Record<string, unknown>): void {
    this.write('error', scope, msg, data);
  }

  write(
    level: LogLevel,
    scope: string,
    msg: string,
    data?: Record<string, unknown>,
  ): void {
    if (this.closed) {
      return;
    }
    if ((LOG_LEVEL_ORDER[level] ?? 0) < this.minLevelOrder) {
      return;
    }

    const entry: StructuredLogEntry = {
      ts: this.nowFn().toISOString(),
      level,
      scope,
      msg,
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
    };

    const serialized = `${JSON.stringify(entry)}\n`;

    try {
      this.rotateIfNeeded(Buffer.byteLength(serialized, 'utf8'));
      fs.appendFileSync(this.logFilePath, serialized, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Never crash daemon host due to transient disk/log errors
    }

    if (this.consoleStream) {
      this.consoleStream.write(`${formatLogLineForHumans(entry)}\n`);
    }
  }

  close(): void {
    this.closed = true;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!fs.existsSync(this.logFilePath)) {
      return;
    }
    const stat = fs.statSync(this.logFilePath);
    if (stat.size + incomingBytes <= this.maxBytes) {
      return;
    }

    for (let idx = this.maxBackups; idx >= 1; idx -= 1) {
      const src = idx === 1 ? this.logFilePath : `${this.logFilePath}.${idx - 1}`;
      const dst = `${this.logFilePath}.${idx}`;
      if (fs.existsSync(src)) {
        if (idx === this.maxBackups && fs.existsSync(dst)) {
          fs.rmSync(dst, { force: true });
        }
        fs.renameSync(src, dst);
      }
    }
  }
}

export function formatLogLineForHumans(rawLineOrEntry: string | StructuredLogEntry): string {
  let entry: StructuredLogEntry | null = null;
  if (typeof rawLineOrEntry === 'string') {
    const trimmed = rawLineOrEntry.trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed) as Partial<StructuredLogEntry>;
      if (parsed && typeof parsed.ts === 'string' && typeof parsed.msg === 'string') {
        entry = {
          ts: parsed.ts,
          level: (parsed.level as LogLevel) ?? 'info',
          scope: parsed.scope ?? 'kimino',
          msg: parsed.msg,
          ...(parsed.data ? { data: parsed.data } : {}),
        };
      }
    } catch {
      return trimmed;
    }
  } else {
    entry = rawLineOrEntry;
  }

  if (!entry) {
    return typeof rawLineOrEntry === 'string' ? rawLineOrEntry : '';
  }

  const levelTag = entry.level.toUpperCase().padEnd(5, ' ');
  const dataPart =
    entry.data && Object.keys(entry.data).length > 0 ? ` ${JSON.stringify(entry.data)}` : '';
  return `${entry.ts} [${levelTag}] (${entry.scope}) ${entry.msg}${dataPart}`;
}

export function readTailLogLines(logFilePath: string, maxLines: number = 50): string[] {
  if (!fs.existsSync(logFilePath)) {
    return [];
  }
  const content = fs.readFileSync(logFilePath, 'utf8');
  const allLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const clamped = Math.max(1, maxLines);
  return allLines.slice(-clamped);
}

export interface FollowLogOptions {
  pollIntervalMs?: number;
  signal: AbortSignal;
  onLine: (formattedLine: string, rawLine: string) => void;
}

/**
 * Follows newly appended lines in `logFilePath` until `signal` is aborted,
 * deterministically releasing its polling timer on abort.
 */
export async function followLogFile(
  logFilePath: string,
  options: FollowLogOptions,
): Promise<void> {
  const intervalMs = options.pollIntervalMs ?? 250;
  let offset = fs.existsSync(logFilePath) ? fs.statSync(logFilePath).size : 0;
  let partial = '';

  return new Promise<void>((resolve) => {
    if (options.signal.aborted) {
      resolve();
      return;
    }

    const pollOnce = (): void => {
      try {
        if (!fs.existsSync(logFilePath)) {
          offset = 0;
          partial = '';
          return;
        }
        const stat = fs.statSync(logFilePath);
        if (stat.size < offset) {
          // File was rotated or truncated
          offset = 0;
          partial = '';
        }
        if (stat.size === offset) {
          return;
        }
        const length = stat.size - offset;
        const fd = fs.openSync(logFilePath, 'r');
        try {
          const buf = Buffer.alloc(length);
          const bytesRead = fs.readSync(fd, buf, 0, length, offset);
          offset += bytesRead;
          const chunk = partial + buf.subarray(0, bytesRead).toString('utf8');
          const parts = chunk.split(/\r?\n/);
          partial = parts.pop() ?? '';
          for (const line of parts) {
            if (line.trim().length > 0) {
              options.onLine(formatLogLineForHumans(line), line);
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // Ignore transient rotation races
      }
    };

    const timer = setInterval(pollOnce, intervalMs);
    const onAbort = (): void => {
      clearInterval(timer);
      resolve();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
  });
}
