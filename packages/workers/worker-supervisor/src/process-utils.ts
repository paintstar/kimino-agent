import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface ExecCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Checks whether `command` exists and is executable either as an explicit file path
 * or on `PATH`. Never throws.
 */
export async function checkBinaryAvailable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }

  const isWin = process.platform === 'win32';
  const accessMode = isWin ? fs.constants.F_OK : fs.constants.X_OK;

  const isExecutableFile = async (candidate: string): Promise<boolean> => {
    try {
      const stat = await fs.promises.stat(candidate);
      if (!stat.isFile()) {
        return false;
      }
      await fs.promises.access(candidate, accessMode);
      return true;
    } catch {
      return false;
    }
  };

  const winExts = isWin
    ? (env.PATHEXT ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .map((e) => e.trim())
        .filter(Boolean)
    : [];

  const probeCandidateWithExts = async (baseCandidate: string): Promise<boolean> => {
    if (await isExecutableFile(baseCandidate)) {
      return true;
    }
    if (isWin && path.extname(baseCandidate) === '') {
      for (const ext of winExts) {
        if (await isExecutableFile(`${baseCandidate}${ext}`)) {
          return true;
        }
      }
    }
    return false;
  };

  if (trimmed.includes(path.sep) || trimmed.includes('/') || trimmed.includes('\\')) {
    return probeCandidateWithExts(path.resolve(trimmed));
  }

  const pathVar = env.PATH ?? env.Path ?? process.env.PATH ?? '';
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (await probeCandidateWithExts(path.join(dir, trimmed))) {
      return true;
    }
  }
  return false;
}

/**
 * Terminates a spawned child process deterministically (`SIGTERM` followed by fallback `SIGKILL`).
 */
export function terminateChildProcess(child: ChildProcess, graceMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      resolve();
    };

    child.once('close', finish);
    child.once('error', finish);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // Ignore kill race
      }
      finish();
    }, graceMs);
  });
}

/**
 * Executes a process asynchronously with timeout and `AbortSignal` cleanup, leaving zero leaked
 * timers or event listeners when settled.
 */
export function runProcessCapture(
  command: string,
  args: readonly string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  return new Promise<ExecCommandResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`Command "${command}" aborted before start`));
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      void terminateChildProcess(child, 250);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void terminateChildProcess(child, 250);
      }, options.timeoutMs);
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (options.signal?.aborted) {
        reject(new Error(`Command "${command}" aborted`));
        return;
      }

      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin?.write(options.stdin);
    }
    child.stdin?.end();
  });
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;

export function summarizeCommandOutput(rawOutput: string, maxChars = 1200): string {
  const cleaned = rawOutput.replace(ANSI_ESCAPE_RE, '').trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = Math.max(0, maxChars - headLen - 25);
  return `${cleaned.slice(0, headLen)}\n... [truncated] ...\n${cleaned.slice(-tailLen)}`;
}
