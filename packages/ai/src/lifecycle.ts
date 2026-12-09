import { execFile as nodeExecFile, type ChildProcess } from 'node:child_process';

export function createAbortError(message: string = 'The operation was aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function createTimeoutError(timeoutMs: number, label: string = 'Operation'): Error {
  const err = new Error(`${label} timed out after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  return err;
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown };
  return (
    candidate.name === 'AbortError' ||
    candidate.code === 'ABORT_ERR' ||
    candidate.name === 'CanceledError'
  );
}

export interface LinkedAbortScopeOptions {
  parentSignal?: AbortSignal;
  timeoutMs?: number;
  timeoutLabel?: string;
}

export interface LinkedAbortScope {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  abort(reason?: unknown): void;
  release(): void;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export interface ExecFileOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBufferBytes?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type ExecFileRunner = (
  command: string,
  args: readonly string[],
  options?: ExecFileOptions,
) => Promise<ExecFileResult>;

/**
 * Deterministic lifecycle tracker attached to a `Cordis` fiber effect.
 * Ensures zero orphaned `AbortController`s, `Timeout` timers, or spawned `ChildProcess`
 * handles survive plugin unload (`dispose`).
 */
export class ResourceTracker {
  private readonly controllers = new Set<AbortController>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly childProcesses = new Set<ChildProcess>();
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  get activeControllerCount(): number {
    return this.controllers.size;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  get activeProcessCount(): number {
    return this.childProcesses.size;
  }

  assertActive(serviceName: string): void {
    if (this.disposed) {
      throw createAbortError(`${serviceName} has been disposed`);
    }
  }

  createAbortScope(options: LinkedAbortScopeOptions = {}): LinkedAbortScope {
    const controller = new AbortController();
    let timedOut = false;
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (this.disposed) {
      controller.abort(createAbortError('ResourceTracker is already disposed'));
      return {
        signal: controller.signal,
        isTimedOut: () => false,
        abort: (reason?: unknown) => controller.abort(reason),
        release: () => undefined,
      };
    }

    this.controllers.add(controller);

    const parent = options.parentSignal;
    const onParentAbort = (): void => {
      controller.abort(parent?.reason ?? createAbortError());
    };

    if (parent) {
      if (parent.aborted) {
        controller.abort(parent.reason ?? createAbortError());
      } else {
        parent.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0 && !controller.signal.aborted) {
      const timeoutMs = options.timeoutMs;
      const label = options.timeoutLabel ?? 'Operation';
      timer = setTimeout(() => {
        if (timer !== undefined) {
          this.timers.delete(timer);
        }
        timedOut = true;
        controller.abort(createTimeoutError(timeoutMs, label));
      }, timeoutMs);
      this.timers.add(timer);
    }

    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      this.controllers.delete(controller);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.timers.delete(timer);
        timer = undefined;
      }
      if (parent) {
        parent.removeEventListener('abort', onParentAbort);
      }
    };

    return {
      signal: controller.signal,
      isTimedOut: () => timedOut,
      abort: (reason?: unknown) => controller.abort(reason),
      release,
    };
  }

  /**
   * Executes a binary with `child_process.execFile`, tracking the spawned `ChildProcess`
   * and binding it to a managed `AbortSignal` + timeout so unloading the plugin
   * immediately kills any in-flight `ffmpeg` or `whisper-cli` process.
   */
  async execFile(
    command: string,
    args: readonly string[],
    options: ExecFileOptions = {},
  ): Promise<ExecFileResult> {
    this.assertActive('ResourceTracker');

    const scope = this.createAbortScope({
      ...(options.signal ? { parentSignal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      timeoutLabel: command,
    });

    try {
      return await new Promise<ExecFileResult>((resolve, reject) => {
        if (scope.signal.aborted) {
          reject(
            scope.isTimedOut()
              ? (scope.signal.reason instanceof Error
                  ? scope.signal.reason
                  : createTimeoutError(options.timeoutMs ?? 0, command))
              : createAbortError(`${command} aborted before spawn`),
          );
          return;
        }

        let child: ChildProcess | undefined;
        try {
          child = nodeExecFile(
            command,
            [...args],
            {
              encoding: 'utf8',
              maxBuffer: options.maxBufferBytes ?? 16 * 1024 * 1024,
              signal: scope.signal,
              ...(options.cwd ? { cwd: options.cwd } : {}),
              ...(options.env ? { env: options.env } : {}),
            },
            (error, stdout, stderr) => {
              if (child) {
                this.childProcesses.delete(child);
              }
              if (error) {
                if (scope.isTimedOut()) {
                  reject(
                    scope.signal.reason instanceof Error
                      ? scope.signal.reason
                      : createTimeoutError(options.timeoutMs ?? 0, command),
                  );
                  return;
                }
                if (scope.signal.aborted || isAbortError(error)) {
                  reject(createAbortError(`${command} aborted`));
                  return;
                }
                const enriched = new Error(
                  `${command} failed: ${stderr?.trim() || error.message}`,
                  { cause: error },
                ) as Error & { code?: string | number; stderr?: string; stdout?: string };
                if ('code' in error && error.code !== undefined && error.code !== null) {
                  enriched.code = error.code;
                }
                enriched.stderr = stderr;
                enriched.stdout = stdout;
                reject(enriched);
                return;
              }
              resolve({ stdout, stderr });
            },
          );
          this.childProcesses.add(child);
        } catch (spawnError) {
          if (child) {
            this.childProcesses.delete(child);
          }
          reject(spawnError);
        }
      });
    } finally {
      scope.release();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();

    const disposeReason = createAbortError('Cordis plugin disposed');
    for (const controller of this.controllers) {
      try {
        controller.abort(disposeReason);
      } catch {
        // Ignore abort listener errors during teardown
      }
    }
    this.controllers.clear();

    for (const child of this.childProcesses) {
      try {
        if (!child.killed) {
          child.kill('SIGKILL');
        }
      } catch {
        // Ignore process kill errors if already exited
      }
    }
    this.childProcesses.clear();
  }
}
