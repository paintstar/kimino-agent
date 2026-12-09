import { spawn } from 'node:child_process';
import type { WorkerProgressEvent } from '@kimino/core';
import { terminateChildProcess } from '@kimino/worker-supervisor';
import type { CodexSandboxMode } from './exec-runner.js';

export type CodexRpcId = number | string;

export interface CodexJsonRpcMessage {
  jsonrpc?: '2.0';
  id?: CodexRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface CodexAppServerTransport {
  sendLine(jsonLine: string): void;
  onLine(listener: (line: string) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void>;
}

export type CodexAppServerTransportFactory = (options: {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}) => CodexAppServerTransport;

export const createChildProcessCodexAppServerTransport: CodexAppServerTransportFactory = (
  options,
) => {
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  let lineBuffer = '';
  let closed = false;

  child.stdout?.on('data', (chunk: Buffer | string) => {
    lineBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx = lineBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = lineBuffer.slice(0, newlineIdx).trim();
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        for (const cb of lineListeners) {
          cb(line);
        }
      }
      newlineIdx = lineBuffer.indexOf('\n');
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
    const trailing = lineBuffer.trim();
    if (trailing.length > 0) {
      for (const cb of lineListeners) {
        cb(trailing);
      }
    }
    const err =
      code !== null && code !== 0
        ? new Error(`codex app-server exited with code ${code}`)
        : undefined;
    for (const cb of closeListeners) {
      cb(err);
    }
  });

  return {
    sendLine(jsonLine: string): void {
      if (!closed) {
        const normalized = jsonLine.endsWith('\n') ? jsonLine : `${jsonLine}\n`;
        child.stdin?.write(normalized);
      }
    },
    onLine(listener): () => void {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener): () => void {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close(): Promise<void> {
      closed = true;
      lineListeners.clear();
      closeListeners.clear();
      await terminateChildProcess(child, 300);
    },
  };
};

interface PendingRequestEntry {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveThreadTurn {
  taskId: string;
  threadId: string;
  turnId?: string;
  textChunks: string[];
  onEvent: (event: WorkerProgressEvent) => void;
  resolveTurnDone: (summary: string) => void;
  rejectTurnDone: (error: Error) => void;
  turnDonePromise: Promise<string>;
  onServerSuspend?: (summary: string) => void;
}

interface ParkedServerRpc {
  rpcId: CodexRpcId;
  kind: 'approval' | 'question';
  questionId?: string;
  turn: ActiveThreadTurn;
}

export interface CodexAppServerClientOptions {
  transport: CodexAppServerTransport;
  requestTimeoutMs?: number;
  now?: () => Date;
}

/**
 * Stateful JSON-RPC 2.0 client for `codex app-server` over `stdio`:
 * - Manages `initialize` -> `thread/start` / `thread/resume` -> `turn/start` / `turn/interrupt`
 * - Parses streaming reasoning, command/diff activity, and message deltas
 * - Suspends out-of-sandbox / high-risk server approval callbacks (`requestApproval` /
 *   `execCommandApproval` / `applyPatchApproval`) into `high_risk_approval_needed` events and
 *   resumes them seamlessly when `resumeWithInput` delivers user authorization.
 */
export class CodexAppServerClient {
  private readonly transport: CodexAppServerTransport;
  private readonly requestTimeoutMs: number;
  private readonly nowFn: () => Date;
  private readonly pendingRequests = new Map<CodexRpcId, PendingRequestEntry>();
  private readonly activeTurnsByThread = new Map<string, ActiveThreadTurn>();
  private readonly parkedRpcsByTask = new Map<string, ParkedServerRpc>();
  private readonly knownLocalThreads = new Set<string>();
  private readonly unsubLine: () => void;
  private readonly unsubClose: () => void;
  private nextId = 1;
  private initialized = false;
  private closed = false;

  constructor(options: CodexAppServerClientOptions) {
    this.transport = options.transport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.nowFn = options.now ?? (() => new Date());

    this.unsubLine = this.transport.onLine((line) => {
      this.handleLine(line);
    });

    this.unsubClose = this.transport.onClose((err) => {
      const error = err ?? new Error('codex app-server transport closed');
      this.rejectAllPending(error);
      for (const turn of this.activeTurnsByThread.values()) {
        turn.rejectTurnDone(error);
      }
      this.activeTurnsByThread.clear();
      this.parkedRpcsByTask.clear();
    });
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.sendRequest('initialize', {
      clientInfo: {
        name: 'kimino-agent',
        title: 'Kimino Worker Supervisor',
        version: '0.1.0',
      },
    });
    this.sendNotification('initialized', {});
    this.initialized = true;
  }

  async startOrResumeThread(input: {
    cwd: string;
    sandbox: CodexSandboxMode;
    remoteSessionId?: string;
  }): Promise<string> {
    await this.ensureInitialized();

    if (input.remoteSessionId) {
      if (!this.knownLocalThreads.has(input.remoteSessionId)) {
        await this.sendRequest('thread/resume', {
          threadId: input.remoteSessionId,
          cwd: input.cwd,
        });
        this.knownLocalThreads.add(input.remoteSessionId);
      }
      return input.remoteSessionId;
    }

    const res = (await this.sendRequest('thread/start', {
      cwd: input.cwd,
      sandbox: input.sandbox,
      approvalPolicy: 'on-request',
    })) as Record<string, unknown> | undefined;

    const threadObj =
      res?.thread && typeof res.thread === 'object'
        ? (res.thread as Record<string, unknown>)
        : undefined;
    const threadId =
      (typeof threadObj?.id === 'string' && threadObj.id) ||
      (typeof res?.threadId === 'string' && res.threadId) ||
      `cdx_thread_${Date.now()}`;

    this.knownLocalThreads.add(threadId);
    return threadId;
  }

  async runTurn(input: {
    taskId: string;
    cwd: string;
    promptText: string;
    sandbox: CodexSandboxMode;
    remoteSessionId?: string;
    signal?: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<{ remoteSessionId: string; summary: string }> {
    // Check if resuming a parked server approval or question RPC on this live session
    const parked = this.parkedRpcsByTask.get(input.taskId);
    if (parked) {
      this.parkedRpcsByTask.delete(input.taskId);
      parked.turn.onEvent = input.onEvent;

      if (parked.kind === 'approval') {
        const isApproved = !/\b(?:deny|decline|reject|cancel|revise|拒绝|取消)\b/i.test(
          input.promptText,
        );
        this.sendResponse(parked.rpcId, {
          decision: isApproved ? 'accept' : 'decline',
        });
      } else {
        const qId = parked.questionId ?? 'default';
        this.sendResponse(parked.rpcId, {
          answers: {
            [qId]: { answers: [input.promptText] },
          },
        });
      }

      try {
        const finalSummary = await parked.turn.turnDonePromise;
        return {
          remoteSessionId: parked.turn.threadId,
          summary: finalSummary || 'Codex resumed turn completed.',
        };
      } finally {
        if (!this.parkedRpcsByTask.has(input.taskId)) {
          this.activeTurnsByThread.delete(parked.turn.threadId);
        }
      }
    }

    const threadId = await this.startOrResumeThread({
      cwd: input.cwd,
      sandbox: input.sandbox,
      remoteSessionId: input.remoteSessionId,
    });

    let resolveTurnDone!: (summary: string) => void;
    let rejectTurnDone!: (error: Error) => void;
    const turnDonePromise = new Promise<string>((resolve, reject) => {
      resolveTurnDone = resolve;
      rejectTurnDone = reject;
    });

    let resolveSuspended!: (summary: string) => void;
    const suspendedPromise = new Promise<{ suspended: true; summary: string }>((resolve) => {
      resolveSuspended = (summary) => resolve({ suspended: true, summary });
    });

    const activeTurn: ActiveThreadTurn = {
      taskId: input.taskId,
      threadId,
      textChunks: [],
      onEvent: input.onEvent,
      resolveTurnDone,
      rejectTurnDone,
      turnDonePromise,
      onServerSuspend: (summary) => resolveSuspended(summary),
    };
    this.activeTurnsByThread.set(threadId, activeTurn);

    const onAbort = (): void => {
      void this.sendRequest('turn/interrupt', {
        threadId,
        ...(activeTurn.turnId ? { turnId: activeTurn.turnId } : {}),
      }).catch(() => undefined);
      rejectTurnDone(new Error('codex app-server turn aborted'));
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const startRes = (await this.sendRequest('turn/start', {
        threadId,
        cwd: input.cwd,
        input: [{ type: 'text', text: input.promptText }],
        sandboxPolicy: {
          type: input.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite',
        },
      })) as Record<string, unknown> | undefined;

      const turnObj =
        startRes?.turn && typeof startRes.turn === 'object'
          ? (startRes.turn as Record<string, unknown>)
          : undefined;
      if (typeof turnObj?.id === 'string') {
        activeTurn.turnId = turnObj.id;
      }
      // If server returned synchronous immediate completion in turn/start result
      if (turnObj?.status === 'completed' || startRes?.completed === true) {
        const directSummary =
          activeTurn.textChunks.join('').trim() ||
          (typeof startRes?.summary === 'string' ? startRes.summary : '') ||
          'Codex turn completed.';
        resolveTurnDone(directSummary);
      }

      const raceResult = await Promise.race([
        turnDonePromise.then((summary) => ({ suspended: false as const, summary })),
        suspendedPromise,
      ]);

      return {
        remoteSessionId: threadId,
        summary: raceResult.summary,
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (!this.parkedRpcsByTask.has(input.taskId)) {
        this.activeTurnsByThread.delete(threadId);
      }
    }
  }

  async abortTask(taskId: string, remoteSessionId?: string): Promise<void> {
    const parked = this.parkedRpcsByTask.get(taskId);
    if (parked) {
      this.parkedRpcsByTask.delete(taskId);
      this.activeTurnsByThread.delete(parked.turn.threadId);
      this.sendResponse(parked.rpcId, { decision: 'cancel' });
      parked.turn.turnDonePromise.catch(() => undefined);
    }

    const threadId = remoteSessionId ?? parked?.turn.threadId;
    if (threadId && !this.closed) {
      const active = this.activeTurnsByThread.get(threadId);
      await this.sendRequest(
        'turn/interrupt',
        {
          threadId,
          ...(active?.turnId ? { turnId: active.turnId } : {}),
        },
        3000,
      ).catch(() => undefined);
      this.activeTurnsByThread.delete(threadId);
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unsubLine();
    this.unsubClose();
    this.parkedRpcsByTask.clear();
    this.activeTurnsByThread.clear();
    this.knownLocalThreads.clear();
    this.rejectAllPending(new Error('CodexAppServerClient closed'));
    await this.transport.close();
  }

  sendRequest(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('CodexAppServerClient is closed'));
    }

    const id = this.nextId++;
    const payload: CodexJsonRpcMessage = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequestEntry = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pendingRequests.delete(id);
          reject(new Error(`Codex app-server request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pendingRequests.set(id, entry);
      this.transport.sendLine(JSON.stringify(payload));
    });
  }

  sendNotification(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    this.transport.sendLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params ? { params } : {}),
      }),
    );
  }

  private sendResponse(id: CodexRpcId, result: unknown): void {
    if (this.closed) return;
    this.transport.sendLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result,
      }),
    );
  }

  private handleLine(line: string): void {
    let msg: CodexJsonRpcMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as CodexJsonRpcMessage;
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      this.pendingRequests.delete(msg.id);
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      if (msg.error) {
        pending.reject(
          new Error(`Codex app-server error (${msg.error.code}): ${msg.error.message}`),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }

    if (typeof msg.method === 'string') {
      this.handleServerNotification(msg.method, msg.params ?? {});
    }
  }

  private handleServerRequest(
    rpcId: CodexRpcId,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const threadId =
      (typeof params.threadId === 'string' && params.threadId) ||
      (typeof params.conversationId === 'string' && params.conversationId) ||
      '';
    const turn = this.findActiveTurn(threadId);

    if (
      turn &&
      (method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval')
    ) {
      const commandVal = params.command;
      const commandStr = Array.isArray(commandVal)
        ? commandVal.map(String).join(' ')
        : typeof commandVal === 'string'
          ? commandVal
          : '';
      const reason = typeof params.reason === 'string' ? params.reason : '';
      const operationSummary = commandStr
        ? `Codex out-of-sandbox command: ${commandStr}${reason ? ` (${reason})` : ''}`
        : reason || `Codex high-risk operation (${method})`;

      this.parkedRpcsByTask.set(turn.taskId, {
        rpcId,
        kind: 'approval',
        turn,
      });

      turn.onEvent({
        type: 'high_risk_approval_needed',
        taskId: turn.taskId,
        driver: 'codex',
        operationSummary,
        approvalToken: '',
        timestamp: this.nowFn().toISOString(),
      });

      turn.onServerSuspend?.(operationSummary);
      return;
    }

    if (
      turn &&
      (method === 'item/tool/requestUserInput' || method === 'request_user_input')
    ) {
      let question =
        typeof params.question === 'string' ? params.question : 'Codex requested user input';
      let questionId = 'default';
      let options: string[] | undefined;

      if (Array.isArray(params.questions) && params.questions.length > 0) {
        const first = params.questions[0] as Record<string, unknown> | undefined;
        if (first) {
          if (typeof first.id === 'string') questionId = first.id;
          if (typeof first.question === 'string') question = first.question;
          if (Array.isArray(first.options)) {
            options = first.options
              .map((o) =>
                typeof o === 'string'
                  ? o
                  : o && typeof o === 'object' && typeof (o as { label?: unknown }).label === 'string'
                    ? (o as { label: string }).label
                    : '',
              )
              .filter(Boolean);
          }
        }
      }

      this.parkedRpcsByTask.set(turn.taskId, {
        rpcId,
        kind: 'question',
        questionId,
        turn,
      });

      turn.onEvent({
        type: 'question_asked',
        taskId: turn.taskId,
        driver: 'codex',
        question,
        ...(options && options.length > 0 ? { options } : {}),
        timestamp: this.nowFn().toISOString(),
      });

      turn.onServerSuspend?.(question);
      return;
    }

    // Unknown server request: return JSON-RPC error frame cleanly
    if (!this.closed) {
      this.transport.sendLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId,
          error: {
            code: -32601,
            message: `Unsupported server request method: ${method}`,
          },
        }),
      );
    }
  }

  private handleServerNotification(method: string, params: Record<string, unknown>): void {
    const threadId =
      (typeof params.threadId === 'string' && params.threadId) ||
      (typeof params.conversationId === 'string' && params.conversationId) ||
      '';
    const turn = this.findActiveTurn(threadId);
    if (!turn) {
      return;
    }

    if (
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta' ||
      method === 'codex/event/agent_reasoning_delta'
    ) {
      const delta =
        (typeof params.delta === 'string' && params.delta) ||
        (typeof params.text === 'string' && params.text) ||
        '';
      if (delta) {
        turn.onEvent({
          type: 'thought_delta',
          taskId: turn.taskId,
          driver: 'codex',
          delta,
          timestamp: this.nowFn().toISOString(),
        });
      }
      return;
    }

    if (
      method === 'item/agentMessage/delta' ||
      method === 'codex/event/agent_message_delta'
    ) {
      const delta =
        (typeof params.delta === 'string' && params.delta) ||
        (typeof params.text === 'string' && params.text) ||
        '';
      if (delta) {
        turn.textChunks.push(delta);
      }
      return;
    }

    if (method === 'item/started' && params.item && typeof params.item === 'object') {
      const item = params.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : 'tool';
      if (
        itemType === 'commandExecution' ||
        itemType === 'command_execution' ||
        itemType === 'fileChange' ||
        itemType === 'file_change' ||
        itemType === 'mcpToolCall' ||
        itemType === 'mcp_tool_call'
      ) {
        const summary =
          (typeof item.command === 'string' && item.command) ||
          (typeof item.tool === 'string' && `MCP: ${item.tool}`) ||
          `Codex ${itemType}`;
        turn.onEvent({
          type: 'tool_activity',
          taskId: turn.taskId,
          driver: 'codex',
          toolName: itemType,
          summary: summary.slice(0, 200),
          timestamp: this.nowFn().toISOString(),
        });
      }
      return;
    }

    if (method === 'item/completed' && params.item && typeof params.item === 'object') {
      const item = params.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (
        (itemType === 'agentMessage' || itemType === 'agent_message') &&
        typeof item.text === 'string' &&
        turn.textChunks.length === 0
      ) {
        turn.textChunks.push(item.text);
      }
      return;
    }

    if (method === 'turn/completed' || method === 'codex/event/task_complete') {
      const turnObj =
        params.turn && typeof params.turn === 'object'
          ? (params.turn as Record<string, unknown>)
          : undefined;
      if (turnObj?.status === 'failed' || turnObj?.error) {
        const errObj =
          turnObj.error && typeof turnObj.error === 'object'
            ? (turnObj.error as Record<string, unknown>)
            : undefined;
        turn.rejectTurnDone(
          new Error(
            (typeof errObj?.message === 'string' && errObj.message) ||
              'Codex app-server turn failed',
          ),
        );
        return;
      }
      const summary =
        turn.textChunks.join('').trim() ||
        (typeof params.lastAgentMessage === 'string' ? params.lastAgentMessage : '') ||
        'Codex app-server turn completed.';
      turn.resolveTurnDone(summary);
      return;
    }

    if (method === 'turn/failed' || method === 'error') {
      const errObj =
        params.error && typeof params.error === 'object'
          ? (params.error as Record<string, unknown>)
          : undefined;
      const errMsg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof params.message === 'string' && params.message) ||
        'Codex app-server reported an error';
      turn.rejectTurnDone(new Error(errMsg));
    }
  }

  private findActiveTurn(threadId: string): ActiveThreadTurn | undefined {
    if (threadId && this.activeTurnsByThread.has(threadId)) {
      return this.activeTurnsByThread.get(threadId);
    }
    const first = this.activeTurnsByThread.values().next();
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
