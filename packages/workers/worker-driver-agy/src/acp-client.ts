import { spawn } from 'node:child_process';
import type { WorkerProgressEvent } from '@kimino/core';
import { terminateChildProcess } from '@kimino/worker-supervisor';
import type { AgyExecutionMode } from './stream-json.js';

export type AcpJsonRpcId = number | string;

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0';
  id: AcpJsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpJsonRpcResponse {
  jsonrpc: '2.0';
  id: AcpJsonRpcId;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type AcpJsonRpcMessage =
  | AcpJsonRpcRequest
  | AcpJsonRpcNotification
  | AcpJsonRpcResponse;

export type AcpFramingMode = 'ndjson' | 'content-length';

export function encodeAcpJsonRpcFrame(
  message: AcpJsonRpcMessage,
  framing: AcpFramingMode = 'ndjson',
): string {
  const json = JSON.stringify(message);
  if (framing === 'content-length') {
    const byteLength = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

/**
 * Stateful stream frame decoder supporting both newline-delimited JSON-RPC (`agy acp --stdio`)
 * and `Content-Length: N\r\n\r\n` framed JSON-RPC messages (with accurate UTF-8 byte offsets).
 */
export class AcpJsonRpcFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | string): AcpJsonRpcMessage[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (incoming.length === 0) {
      return [];
    }
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    const messages: AcpJsonRpcMessage[] = [];

    while (this.buffer.length > 0) {
      // Trim leading whitespace except when checking Content-Length
      let startOffset = 0;
      while (
        startOffset < this.buffer.length &&
        (this.buffer[startOffset] === 0x20 ||
          this.buffer[startOffset] === 0x09 ||
          this.buffer[startOffset] === 0x0d ||
          this.buffer[startOffset] === 0x0a)
      ) {
        startOffset += 1;
      }
      if (startOffset > 0) {
        this.buffer = this.buffer.subarray(startOffset);
      }
      if (this.buffer.length === 0) {
        break;
      }

      const prefixPreview = this.buffer
        .subarray(0, Math.min(this.buffer.length, 32))
        .toString('ascii');

      if (/^Content-Length:/i.test(prefixPreview)) {
        const crlfSep = this.buffer.indexOf('\r\n\r\n');
        const lfSep = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          headerEnd = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          headerEnd = lfSep;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          // Wait for complete header block
          break;
        }

        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match?.[1]) {
          // Malformed header: discard header line
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }

        const contentLength = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + sepLen;
        const bodyEnd = bodyStart + contentLength;
        if (this.buffer.length < bodyEnd) {
          // Wait for remaining payload bytes
          break;
        }

        const jsonStr = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8');
        this.buffer = this.buffer.subarray(bodyEnd);
        const parsed = this.tryParseJsonRpc(jsonStr);
        if (parsed) {
          messages.push(parsed);
        }
        continue;
      }

      // NDJSON framing
      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        break;
      }
      const lineStr = this.buffer.subarray(0, newlineIdx).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (!lineStr) {
        continue;
      }
      const parsed = this.tryParseJsonRpc(lineStr);
      if (parsed) {
        messages.push(parsed);
      }
    }

    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  private tryParseJsonRpc(raw: string): AcpJsonRpcMessage | null {
    try {
      const obj: unknown = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        if (rec.jsonrpc === '2.0') {
          return obj as AcpJsonRpcMessage;
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}

export interface AgyAcpTransport {
  send(frame: string): void;
  onData(listener: (chunk: Buffer | string) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void>;
}

export type AgyAcpTransportFactory = (options: {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}) => AgyAcpTransport;

export const createChildProcessAcpTransport: AgyAcpTransportFactory = (options) => {
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const dataListeners = new Set<(chunk: Buffer | string) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  let closed = false;

  child.stdout?.on('data', (chunk: Buffer | string) => {
    for (const cb of dataListeners) {
      cb(chunk);
    }
  });

  child.once('error', (err) => {
    if (closed) return;
    closed = true;
    for (const cb of closeListeners) {
      cb(err);
    }
  });

  child.once('close', (code) => {
    if (closed) return;
    closed = true;
    const err =
      code !== null && code !== 0 ? new Error(`agy acp exited with code ${code}`) : undefined;
    for (const cb of closeListeners) {
      cb(err);
    }
  });

  return {
    send(frame: string): void {
      if (!closed) {
        child.stdin?.write(frame);
      }
    },
    onData(listener): () => void {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener): () => void {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close(): Promise<void> {
      closed = true;
      dataListeners.clear();
      closeListeners.clear();
      await terminateChildProcess(child, 300);
    },
  };
};

interface PendingRpcEntry {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTurnContext {
  taskId: string;
  sessionId: string;
  textChunks: string[];
  onEvent: (event: WorkerProgressEvent) => void;
  onSuspendedForPermission?: (summary: string) => void;
}

interface ParkedPermissionRpc {
  rpcId: AcpJsonRpcId;
  sessionId: string;
  allowOptionId: string;
  denyOptionId: string;
  promptPromise: Promise<unknown>;
  turnCtx: ActiveTurnContext;
}

export interface AgyAcpClientOptions {
  transport: AgyAcpTransport;
  framing?: AcpFramingMode;
  requestTimeoutMs?: number;
  now?: () => Date;
}

export class AgyAcpClient {
  private readonly transport: AgyAcpTransport;
  private readonly framing: AcpFramingMode;
  private readonly requestTimeoutMs: number;
  private readonly nowFn: () => Date;
  private readonly decoder = new AcpJsonRpcFrameDecoder();
  private readonly pendingRequests = new Map<AcpJsonRpcId, PendingRpcEntry>();
  private readonly activeTurnsBySession = new Map<string, ActiveTurnContext>();
  private readonly parkedPermissionsByTask = new Map<string, ParkedPermissionRpc>();
  private readonly unsubData: () => void;
  private readonly unsubClose: () => void;
  private nextId = 1;
  private initialized = false;
  private closed = false;

  constructor(options: AgyAcpClientOptions) {
    this.transport = options.transport;
    this.framing = options.framing ?? 'ndjson';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.nowFn = options.now ?? (() => new Date());

    this.unsubData = this.transport.onData((chunk) => {
      const frames = this.decoder.push(chunk);
      for (const frame of frames) {
        this.handleIncomingFrame(frame);
      }
    });

    this.unsubClose = this.transport.onClose((err) => {
      this.rejectAllPending(err ?? new Error('ACP stdio transport closed'));
    });
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: 'kimino-agent',
        version: '0.1.0',
      },
    });
    this.initialized = true;
  }

  async openOrLoadSession(cwd: string, existingSessionId?: string): Promise<string> {
    await this.ensureInitialized();
    if (existingSessionId) {
      await this.sendRequest('session/load', {
        sessionId: existingSessionId,
        cwd,
        mcpServers: [],
      });
      return existingSessionId;
    }

    const res = (await this.sendRequest('session/new', {
      cwd,
      mcpServers: [],
    })) as Record<string, unknown> | undefined;
    const sessionId =
      typeof res?.sessionId === 'string' && res.sessionId.trim().length > 0
        ? res.sessionId.trim()
        : `acp_${Date.now()}`;
    return sessionId;
  }

  async setSessionMode(sessionId: string, mode: AgyExecutionMode): Promise<void> {
    await this.sendRequest('session/set_mode', {
      sessionId,
      modeId: mode,
    });
  }

  async runTurn(input: {
    taskId: string;
    cwd: string;
    promptText: string;
    mode: AgyExecutionMode;
    remoteSessionId?: string;
    signal?: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<{ remoteSessionId: string; summary: string }> {
    // Check if there is a parked permission request waiting for this task
    const parked = this.parkedPermissionsByTask.get(input.taskId);
    if (parked) {
      this.parkedPermissionsByTask.delete(input.taskId);
      parked.turnCtx.onEvent = input.onEvent;
      this.activeTurnsBySession.set(parked.sessionId, parked.turnCtx);

      const approved = !/\b(?:deny|reject|cancel|revise|拒绝|取消)\b/i.test(input.promptText);
      const selectedOptionId = approved ? parked.allowOptionId : parked.denyOptionId;

      this.sendResponse(parked.rpcId, {
        outcome: {
          outcome: 'selected',
          optionId: selectedOptionId,
        },
      });

      try {
        const promptRes = (await parked.promptPromise) as Record<string, unknown> | undefined;
        const summary =
          parked.turnCtx.textChunks.join('').trim() ||
          (typeof promptRes?.summary === 'string' ? promptRes.summary : '') ||
          'ACP resumed turn completed.';
        return { remoteSessionId: parked.sessionId, summary };
      } finally {
        this.activeTurnsBySession.delete(parked.sessionId);
      }
    }

    const sessionId = await this.openOrLoadSession(input.cwd, input.remoteSessionId);
    await this.setSessionMode(sessionId, input.mode);

    const turnCtx: ActiveTurnContext = {
      taskId: input.taskId,
      sessionId,
      textChunks: [],
      onEvent: input.onEvent,
    };
    this.activeTurnsBySession.set(sessionId, turnCtx);

    const onAbort = (): void => {
      this.sendNotification('session/cancel', { sessionId });
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let resolveSuspension: ((summary: string) => void) | undefined;
      const suspensionPromise = new Promise<{ suspended: true; summary: string }>((resolve) => {
        resolveSuspension = (summary: string) => resolve({ suspended: true, summary });
      });
      turnCtx.onSuspendedForPermission = (summary) => {
        resolveSuspension?.(summary);
      };

      const rawPromptPromise = this.sendRequest(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: input.promptText }],
        },
        0, // Do not auto-timeout while waiting on interactive prompt
      );

      // Attach parked promise reference if suspended mid-flight
      const attachParkedPromise = (summary: string): void => {
        const entry = this.parkedPermissionsByTask.get(input.taskId);
        if (entry) {
          entry.promptPromise = rawPromptPromise;
        }
        resolveSuspension?.(summary);
      };
      turnCtx.onSuspendedForPermission = attachParkedPromise;

      const outcome = await Promise.race([
        rawPromptPromise.then((res) => ({ suspended: false as const, res })),
        suspensionPromise,
      ]);

      if (outcome.suspended) {
        return {
          remoteSessionId: sessionId,
          summary: outcome.summary,
        };
      }

      const resObj =
        outcome.res && typeof outcome.res === 'object'
          ? (outcome.res as Record<string, unknown>)
          : undefined;
      const summary =
        turnCtx.textChunks.join('').trim() ||
        (typeof resObj?.summary === 'string' ? resObj.summary : '') ||
        (typeof resObj?.stopReason === 'string' ? `Completed (${resObj.stopReason})` : 'Completed');

      return {
        remoteSessionId: sessionId,
        summary,
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (!this.parkedPermissionsByTask.has(input.taskId)) {
        this.activeTurnsBySession.delete(sessionId);
      }
    }
  }

  async cancelTask(taskId: string, remoteSessionId?: string): Promise<void> {
    const parked = this.parkedPermissionsByTask.get(taskId);
    if (parked) {
      this.parkedPermissionsByTask.delete(taskId);
      this.activeTurnsBySession.delete(parked.sessionId);
      this.sendResponse(parked.rpcId, {
        outcome: { outcome: 'cancelled' },
      });
      parked.promptPromise.catch(() => undefined);
    }
    const sid = remoteSessionId ?? parked?.sessionId;
    if (sid && !this.closed) {
      this.sendNotification('session/cancel', { sessionId: sid });
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unsubData();
    this.unsubClose();
    this.decoder.reset();
    this.parkedPermissionsByTask.clear();
    this.activeTurnsBySession.clear();
    this.rejectAllPending(new Error('AgyAcpClient disposed'));
    await this.transport.close();
  }

  sendRequest(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('AgyAcpClient is closed'));
    }

    const id = this.nextId++;
    const message: AcpJsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpcEntry = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pendingRequests.delete(id);
          reject(new Error(`ACP JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pendingRequests.set(id, entry);
      this.transport.send(encodeAcpJsonRpcFrame(message, this.framing));
    });
  }

  sendNotification(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const message: AcpJsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    };
    this.transport.send(encodeAcpJsonRpcFrame(message, this.framing));
  }

  private sendResponse(id: AcpJsonRpcId, result: unknown): void {
    if (this.closed) return;
    const message: AcpJsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      result,
    };
    this.transport.send(encodeAcpJsonRpcFrame(message, this.framing));
  }

  private handleIncomingFrame(frame: AcpJsonRpcMessage): void {
    // Response to client request
    if ('id' in frame && !('method' in frame)) {
      const pending = this.pendingRequests.get(frame.id);
      if (!pending) return;
      this.pendingRequests.delete(frame.id);
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      if (frame.error) {
        pending.reject(
          new Error(`ACP JSON-RPC error (${frame.error.code}): ${frame.error.message}`),
        );
      } else {
        pending.resolve(frame.result);
      }
      return;
    }

    // Server-to-client request (`id` + `method`)
    if ('id' in frame && 'method' in frame) {
      this.handleServerRequest(frame);
      return;
    }

    // Server notification (`method` without `id`)
    if ('method' in frame) {
      this.handleServerNotification(frame);
    }
  }

  private handleServerRequest(req: AcpJsonRpcRequest): void {
    const params = req.params ?? {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const turnCtx = this.findTurnContext(sessionId);

    if (req.method === 'session/request_permission' && turnCtx) {
      const toolCall =
        params.toolCall && typeof params.toolCall === 'object'
          ? (params.toolCall as Record<string, unknown>)
          : undefined;
      const title =
        (typeof toolCall?.title === 'string' && toolCall.title) ||
        (typeof params.summary === 'string' && params.summary) ||
        'ACP high-risk tool permission requested';

      let allowOptionId = 'allow';
      let denyOptionId = 'deny';
      if (Array.isArray(params.options)) {
        for (const opt of params.options) {
          if (!opt || typeof opt !== 'object') continue;
          const o = opt as Record<string, unknown>;
          const optId = typeof o.optionId === 'string' ? o.optionId : undefined;
          const kind = typeof o.kind === 'string' ? o.kind : '';
          if (optId && kind.startsWith('allow')) {
            allowOptionId = optId;
          } else if (optId && kind.startsWith('reject')) {
            denyOptionId = optId;
          }
        }
      }

      this.parkedPermissionsByTask.set(turnCtx.taskId, {
        rpcId: req.id,
        sessionId: turnCtx.sessionId,
        allowOptionId,
        denyOptionId,
        promptPromise: Promise.resolve(),
        turnCtx,
      });

      turnCtx.onEvent({
        type: 'high_risk_approval_needed',
        taskId: turnCtx.taskId,
        driver: 'agy',
        operationSummary: title,
        approvalToken: '',
        timestamp: this.nowFn().toISOString(),
      });

      turnCtx.onSuspendedForPermission?.(title);
      return;
    }

    // Unsupported server request: reply JSON-RPC method not found error frame cleanly
    if (!this.closed) {
      this.transport.send(
        encodeAcpJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32601,
              message: `Method not supported by Kimino ACP client: ${req.method}`,
            },
          },
          this.framing,
        ),
      );
    }
  }

  private handleServerNotification(notif: AcpJsonRpcNotification): void {
    if (notif.method !== 'session/update') {
      return;
    }
    const params = notif.params ?? {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const turnCtx = this.findTurnContext(sessionId);
    if (!turnCtx) {
      return;
    }

    const update =
      params.update && typeof params.update === 'object'
        ? (params.update as Record<string, unknown>)
        : params;
    const updateKind =
      typeof update.sessionUpdate === 'string'
        ? update.sessionUpdate
        : typeof update.type === 'string'
          ? update.type
          : '';
    const content =
      update.content && typeof update.content === 'object'
        ? (update.content as Record<string, unknown>)
        : undefined;

    if (updateKind === 'agent_thought_chunk') {
      const delta =
        (typeof content?.text === 'string' && content.text) ||
        (typeof update.delta === 'string' && update.delta) ||
        '';
      if (delta) {
        turnCtx.onEvent({
          type: 'thought_delta',
          taskId: turnCtx.taskId,
          driver: 'agy',
          delta,
          timestamp: this.nowFn().toISOString(),
        });
      }
      return;
    }

    if (updateKind === 'agent_message_chunk') {
      const text =
        (typeof content?.text === 'string' && content.text) ||
        (typeof update.text === 'string' && update.text) ||
        '';
      if (text) {
        turnCtx.textChunks.push(text);
      }
      return;
    }

    if (updateKind === 'tool_call' || updateKind === 'tool_call_update') {
      const toolName =
        (typeof update.toolName === 'string' && update.toolName) ||
        (typeof update.kind === 'string' && update.kind) ||
        'acp_tool';
      const title =
        (typeof update.title === 'string' && update.title) || `ACP tool: ${toolName}`;
      turnCtx.onEvent({
        type: 'tool_activity',
        taskId: turnCtx.taskId,
        driver: 'agy',
        toolName,
        summary: title,
        timestamp: this.nowFn().toISOString(),
      });
      return;
    }

    if (updateKind === 'ask_question' || updateKind === 'question_asked') {
      const question =
        (typeof update.question === 'string' && update.question) ||
        (typeof content?.text === 'string' && content.text) ||
        '';
      if (question) {
        const options = Array.isArray(update.options)
          ? update.options.filter((o): o is string => typeof o === 'string')
          : undefined;
        turnCtx.onEvent({
          type: 'question_asked',
          taskId: turnCtx.taskId,
          driver: 'agy',
          question,
          ...(options && options.length > 0 ? { options } : {}),
          timestamp: this.nowFn().toISOString(),
        });
      }
    }
  }

  private findTurnContext(sessionId: string): ActiveTurnContext | undefined {
    if (sessionId && this.activeTurnsBySession.has(sessionId)) {
      return this.activeTurnsBySession.get(sessionId);
    }
    const first = this.activeTurnsBySession.values().next();
    return first.done ? undefined : first.value;
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pendingRequests) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      entry.reject(error);
    }
    this.pendingRequests.clear();
  }
}
