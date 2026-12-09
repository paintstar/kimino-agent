import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { JsonObject, JsonValue } from '@kimino/core';

export function isWindowsNamedPipe(endpoint: string): boolean {
  return endpoint.startsWith('\\\\.\\pipe\\') || endpoint.startsWith('//./pipe/');
}

export function resolvePlatformIpcEndpoint(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isWindowsNamedPipe(socketPath)) {
    return socketPath;
  }
  const resolved = path.resolve(socketPath);
  if (platform === 'win32') {
    const hash = createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 24);
    return `\\\\.\\pipe\\kimino-daemon-${hash}`;
  }
  return resolved;
}

export interface IpcRequestFrame {
  id: string;
  method: string;
  params?: JsonObject;
}

export type IpcResponseFrame =
  | {
      id: string;
      ok: true;
      result: JsonValue;
    }
  | {
      id: string;
      ok: false;
      error: string;
    };

export type IpcRequestHandler = (
  method: string,
  params: JsonObject,
) => Promise<JsonValue> | JsonValue;

export interface DaemonIpcServerOptions {
  socketPath: string;
  onRequest: IpcRequestHandler;
  onError?: (error: unknown) => void;
}

/**
 * Probes whether an existing Unix Domain Socket has a live listener.
 */
export async function probeIpcSocketAlive(
  socketPath: string,
  timeoutMs: number = 600,
): Promise<boolean> {
  const endpoint = resolvePlatformIpcEndpoint(socketPath);
  if (!isWindowsNamedPipe(endpoint) && !fs.existsSync(endpoint)) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };

    const socket = net.createConnection({ path: endpoint });
    const timer = setTimeout(() => finish(false), timeoutMs);

    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Local Unix Domain Socket JSON-Lines (`NDJSON`) control server (`${runtimeDir}/daemon.sock`).
 * Tracks every client socket and deterministically closes/unlinks on `close()`.
 */
export class DaemonIpcServer {
  readonly socketPath: string;

  private readonly onRequest: IpcRequestHandler;
  private readonly onError?: (error: unknown) => void;
  private server: net.Server | null = null;
  private readonly clients = new Set<net.Socket>();
  private listening = false;

  constructor(options: DaemonIpcServerOptions) {
    this.socketPath = path.resolve(options.socketPath);
    this.onRequest = options.onRequest;
    this.onError = options.onError;
  }

  get isListening(): boolean {
    return this.listening;
  }

  async start(): Promise<void> {
    if (this.listening) {
      return;
    }

    const endpoint = resolvePlatformIpcEndpoint(this.socketPath);
    if (!isWindowsNamedPipe(endpoint)) {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    }

    if (isWindowsNamedPipe(endpoint) || fs.existsSync(endpoint)) {
      const alive = await probeIpcSocketAlive(this.socketPath);
      if (alive) {
        throw new Error(
          `Another KiminoDaemon instance is already listening on ${this.socketPath}`,
        );
      }
      if (!isWindowsNamedPipe(endpoint) && fs.existsSync(endpoint)) {
        fs.rmSync(endpoint, { force: true });
      }
    }

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const onListenError = (err: Error): void => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener('error', onListenError);
        resolve();
      };
      server.once('error', onListenError);
      server.once('listening', onListening);
      server.listen(endpoint);
    });

    if (!isWindowsNamedPipe(endpoint)) {
      try {
        fs.chmodSync(endpoint, 0o600);
      } catch {
        // Ignore chmod errors on platforms without Unix socket chmod support
      }
    }

    server.on('error', (err) => {
      this.onError?.(err);
    });

    this.server = server;
    this.listening = true;
  }

  async close(): Promise<void> {
    this.listening = false;

    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    const srv = this.server;
    this.server = null;

    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    const endpoint = resolvePlatformIpcEndpoint(this.socketPath);
    if (!isWindowsNamedPipe(endpoint) && fs.existsSync(endpoint)) {
      try {
        fs.rmSync(endpoint, { force: true });
      } catch {
        // Ignore cleanup races
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.clients.add(socket);
    socket.setEncoding('utf8');

    let buffer = '';

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');

        if (rawLine.length > 0) {
          void this.dispatchFrame(socket, rawLine);
        }
      }
    });

    socket.on('error', () => {
      socket.destroy();
    });

    socket.on('close', () => {
      this.clients.delete(socket);
    });
  }

  private async dispatchFrame(socket: net.Socket, rawLine: string): Promise<void> {
    let requestId = 'unknown';
    try {
      const parsed = JSON.parse(rawLine) as Partial<IpcRequestFrame>;
      requestId = typeof parsed.id === 'string' ? parsed.id : 'unknown';
      const method = typeof parsed.method === 'string' ? parsed.method.trim() : '';
      if (!method) {
        throw new Error('Missing IPC request "method"');
      }
      const params: JsonObject =
        parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
          ? parsed.params
          : {};

      const result = await this.onRequest(method, params);
      const response: IpcResponseFrame = {
        id: requestId,
        ok: true,
        result: result === undefined ? null : result,
      };
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const response: IpcResponseFrame = {
        id: requestId,
        ok: false,
        error: message,
      };
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(response)}\n`);
      }
    }
  }
}

export interface DaemonIpcClientOptions {
  socketPath: string;
  timeoutMs?: number;
}

/**
 * Lightweight one-shot NDJSON client for talking to `KiminoDaemon` over `daemon.sock`.
 */
export class DaemonIpcClient {
  readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(options: DaemonIpcClientOptions) {
    this.socketPath = path.resolve(options.socketPath);
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async isOnline(probeTimeoutMs: number = 600): Promise<boolean> {
    return probeIpcSocketAlive(this.socketPath, probeTimeoutMs);
  }

  async call<TResult = JsonValue>(
    method: string,
    params: JsonObject = {},
    timeoutOverrideMs?: number,
  ): Promise<TResult> {
    const effectiveTimeout = timeoutOverrideMs ?? this.timeoutMs;
    const id = `ipc_${randomUUID()}`;
    const frame: IpcRequestFrame = { id, method, params };

    return new Promise<TResult>((resolve, reject) => {
      let settled = false;
      let buffer = '';

      const finishError = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };

      const finishSuccess = (val: TResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        socket.destroy();
        resolve(val);
      };

      const socket = net.createConnection({ path: resolvePlatformIpcEndpoint(this.socketPath) });
      socket.setEncoding('utf8');

      const timer = setTimeout(() => {
        finishError(
          new Error(`IPC request "${method}" timed out after ${effectiveTimeout}ms`),
        );
      }, effectiveTimeout);

      socket.once('connect', () => {
        socket.write(`${JSON.stringify(frame)}\n`);
      });

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf('\n');
          if (!line) continue;

          try {
            const parsed = JSON.parse(line) as IpcResponseFrame;
            if (parsed.id !== id) {
              continue;
            }
            if (parsed.ok) {
              finishSuccess(parsed.result as TResult);
            } else {
              finishError(new Error(parsed.error));
            }
            return;
          } catch (err) {
            finishError(
              err instanceof Error ? err : new Error(`Malformed IPC response: ${line}`),
            );
            return;
          }
        }
      });

      socket.once('error', (err) => {
        finishError(err);
      });

      socket.once('close', () => {
        if (!settled) {
          finishError(
            new Error(`IPC socket closed before receiving response for "${method}"`),
          );
        }
      });
    });
  }
}
