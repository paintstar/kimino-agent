import type {
  KiminoConfig,
  WorkerDriverContract,
  WorkerDriverExecutionInput,
  WorkerDriverExecutionOutput,
  WorkerProgressEvent,
} from '@kimino/core';
import { checkBinaryAvailable } from '@kimino/worker-supervisor';
import {
  CodexAppServerClient,
  createChildProcessCodexAppServerTransport,
  type CodexAppServerTransportFactory,
} from './app-server-client.js';
import {
  buildCodexExecArgs,
  defaultCodexExecProcessRunner,
  parseCodexExecJsonlLine,
  type CodexExecProcessRunner,
  type CodexSandboxMode,
  type ParsedCodexExecState,
} from './exec-runner.js';

export type CodexDriverProtocol = 'app-server' | 'exec';

export interface CodexWorkerDriverOptions {
  enabled?: boolean;
  command?: string;
  appServerArgs?: readonly string[];
  execExtraArgs?: readonly string[];
  /** Default transport protocol (`'app-server'` default per config, or `'exec'` fast JSONL mode). */
  protocol?: CodexDriverProtocol;
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Custom `codex app-server` JSON-RPC transport factory for offline tests. */
  appServerTransportFactory?: CodexAppServerTransportFactory;
  /** Custom `codex exec --json` process runner for offline tests. */
  execProcessRunner?: CodexExecProcessRunner;
  /** Optional binary availability checker override. */
  binaryChecker?: (command: string) => Promise<boolean>;
  now?: () => Date;
}

export function createCodexDriverOptionsFromConfig(
  config: KiminoConfig | undefined,
  overrides: CodexWorkerDriverOptions = {},
): CodexWorkerDriverOptions {
  const cdxCfg = config?.workers.drivers.codex;
  const cfgArgs = cdxCfg?.args ?? ['app-server'];
  const inferredProtocol: CodexDriverProtocol = cfgArgs.includes('exec') ? 'exec' : 'app-server';
  return {
    enabled: overrides.enabled ?? cdxCfg?.enabled ?? true,
    command: overrides.command ?? cdxCfg?.command ?? 'codex',
    appServerArgs: overrides.appServerArgs ?? (cfgArgs.includes('app-server') ? cfgArgs : ['app-server']),
    protocol: overrides.protocol ?? inferredProtocol,
    ...overrides,
  };
}

export class CodexWorkerDriver implements WorkerDriverContract {
  readonly driverId = 'codex' as const;

  private readonly enabled: boolean;
  private readonly command: string;
  private readonly appServerArgs: readonly string[];
  private readonly execExtraArgs: readonly string[];
  private readonly defaultProtocol: CodexDriverProtocol;
  private readonly requestTimeoutMs?: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly appServerTransportFactory: CodexAppServerTransportFactory;
  private readonly execProcessRunner: CodexExecProcessRunner;
  private readonly binaryChecker: (command: string) => Promise<boolean>;
  private readonly nowFn: () => Date;

  private readonly activeControllers = new Map<string, AbortController>();
  private readonly appServerClientsByTask = new Map<string, CodexAppServerClient>();
  private disposed = false;

  constructor(options: CodexWorkerDriverOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.command = options.command ?? 'codex';
    this.appServerArgs = options.appServerArgs ?? ['app-server'];
    this.execExtraArgs = options.execExtraArgs ?? [];
    this.defaultProtocol = options.protocol ?? 'app-server';
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.env = options.env;
    this.appServerTransportFactory =
      options.appServerTransportFactory ?? createChildProcessCodexAppServerTransport;
    this.execProcessRunner = options.execProcessRunner ?? defaultCodexExecProcessRunner;
    this.binaryChecker =
      options.binaryChecker ?? ((cmd) => checkBinaryAvailable(cmd, this.env ?? process.env));
    this.nowFn = options.now ?? (() => new Date());
  }

  async isAvailable(): Promise<boolean> {
    if (this.disposed || !this.enabled) {
      return false;
    }
    return await this.binaryChecker(this.command);
  }

  async runPlan(
    input: WorkerDriverExecutionInput,
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<{ remoteSessionId?: string; planSummary: string }> {
    const planPrompt = [
      'Inspect the codebase in read-only mode and produce a concise step-by-step plan.',
      '',
      input.instruction,
    ].join('\n');

    const res = await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: planPrompt,
      sandbox: 'read-only',
      remoteSessionId: input.remoteSessionId,
      protocol: this.resolveProtocol(input),
      onEvent,
    });

    return {
      ...(res.remoteSessionId ? { remoteSessionId: res.remoteSessionId } : {}),
      planSummary: res.summary,
    };
  }

  async runExecute(
    input: WorkerDriverExecutionInput,
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<WorkerDriverExecutionOutput> {
    const execPrompt = input.planSummary
      ? `${input.instruction}\n\nApproved Plan:\n${input.planSummary}`
      : input.instruction;

    return await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: execPrompt,
      sandbox: 'workspace-write',
      remoteSessionId: input.remoteSessionId,
      protocol: this.resolveProtocol(input),
      onEvent,
    });
  }

  async resumeWithInput(
    input: WorkerDriverExecutionInput & { userInput: string },
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<WorkerDriverExecutionOutput> {
    return await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: input.userInput,
      sandbox: 'workspace-write',
      remoteSessionId: input.remoteSessionId,
      protocol: this.resolveProtocol(input),
      onEvent,
    });
  }

  async abort(taskId: string, remoteSessionId?: string): Promise<void> {
    const controller = this.activeControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(taskId);
    }

    const appClient = this.appServerClientsByTask.get(taskId);
    if (appClient) {
      this.appServerClientsByTask.delete(taskId);
      await appClient.abortTask(taskId, remoteSessionId).catch(() => undefined);
      await appClient.close().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();

    const clients = Array.from(this.appServerClientsByTask.values());
    this.appServerClientsByTask.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  }

  private resolveProtocol(input: WorkerDriverExecutionInput): CodexDriverProtocol {
    const metaProto = input.metadata?.codexProtocol ?? input.metadata?.codexMode;
    if (metaProto === 'exec' || metaProto === 'app-server') {
      return metaProto;
    }
    return this.defaultProtocol;
  }

  private async executeTurn(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    sandbox: CodexSandboxMode;
    remoteSessionId?: string;
    protocol: CodexDriverProtocol;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    if (this.disposed) {
      throw new Error('CodexWorkerDriver has been disposed');
    }

    const controller = new AbortController();
    this.activeControllers.set(params.taskId, controller);

    try {
      if (params.protocol === 'exec') {
        return await this.executeViaExec({
          ...params,
          signal: controller.signal,
        });
      }

      return await this.executeViaAppServer({
        ...params,
        signal: controller.signal,
      });
    } finally {
      if (this.activeControllers.get(params.taskId) === controller) {
        this.activeControllers.delete(params.taskId);
      }
    }
  }

  private async executeViaAppServer(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    sandbox: CodexSandboxMode;
    remoteSessionId?: string;
    signal: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    let client = this.appServerClientsByTask.get(params.taskId);
    if (!client) {
      const transport = this.appServerTransportFactory({
        command: this.command,
        args: this.appServerArgs,
        cwd: params.cwd,
        env: this.env,
      });
      client = new CodexAppServerClient({
        transport,
        requestTimeoutMs: this.requestTimeoutMs,
        now: this.nowFn,
      });
      this.appServerClientsByTask.set(params.taskId, client);
    }

    const res = await client.runTurn({
      taskId: params.taskId,
      cwd: params.cwd,
      promptText: params.promptText,
      sandbox: params.sandbox,
      remoteSessionId: params.remoteSessionId,
      signal: params.signal,
      onEvent: params.onEvent,
    });

    return {
      remoteSessionId: res.remoteSessionId,
      summary: res.summary,
    };
  }

  private async executeViaExec(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    sandbox: CodexSandboxMode;
    remoteSessionId?: string;
    signal: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    const args = buildCodexExecArgs({
      sandbox: params.sandbox,
      prompt: params.promptText,
      remoteSessionId: params.remoteSessionId,
      extraArgs: this.execExtraArgs,
    });

    const state: ParsedCodexExecState = {
      remoteSessionId: params.remoteSessionId,
      agentMessages: [],
    };

    const res = await this.execProcessRunner({
      command: this.command,
      args,
      cwd: params.cwd,
      env: this.env,
      signal: params.signal,
      onStdoutLine: (line) => {
        parseCodexExecJsonlLine(
          line,
          params.taskId,
          state,
          params.onEvent,
          () => this.nowFn().toISOString(),
        );
      },
    });

    if (state.errorMessage) {
      throw new Error(state.errorMessage);
    }

    if (res.exitCode !== 0) {
      throw new Error(
        `codex exec exited with code ${res.exitCode}: ${res.stderr.trim() || 'unknown error'}`,
      );
    }

    const summary =
      state.agentMessages[state.agentMessages.length - 1] ??
      (state.agentMessages.join('\n').trim() || 'Codex exec turn completed.');

    return {
      ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
      summary,
    };
  }
}
