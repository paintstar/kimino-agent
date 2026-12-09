import type {
  KiminoConfig,
  WorkerDriverContract,
  WorkerDriverExecutionInput,
  WorkerDriverExecutionOutput,
  WorkerProgressEvent,
} from '@kimino/core';
import { checkBinaryAvailable } from '@kimino/worker-supervisor';
import {
  AgyAcpClient,
  createChildProcessAcpTransport,
  type AcpFramingMode,
  type AgyAcpTransportFactory,
} from './acp-client.js';
import {
  AgyConversationServiceBridge,
  type AgyConversationBridgeOptions,
} from './conversation-bridge.js';
import {
  buildAgyStreamJsonArgs,
  defaultAgyStreamProcessRunner,
  formatAgyStreamJsonUserTurn,
  parseAgyStreamJsonLine,
  type AgyExecutionMode,
  type AgyStreamProcessRunner,
  type ParsedAgyStreamState,
} from './stream-json.js';

export type AgyDriverProtocol = 'stream-json' | 'acp';

export interface AgyWorkerDriverOptions {
  enabled?: boolean;
  command?: string;
  extraArgs?: readonly string[];
  /** Primary execution protocol (`'stream-json'` default, or `'acp'` for JSON-RPC stdio). */
  protocol?: AgyDriverProtocol;
  acpArgs?: readonly string[];
  acpFraming?: AcpFramingMode;
  acpRequestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Optional custom `stream-json` process executor for deterministic offline tests. */
  processRunner?: AgyStreamProcessRunner;
  /** Optional custom `agy acp` stdio transport factory for deterministic offline tests. */
  acpTransportFactory?: AgyAcpTransportFactory;
  /** Optional binary availability checker override. */
  binaryChecker?: (command: string) => Promise<boolean>;
  /** Optional local Antigravity `ConversationService` Connect HTTP+JSON bridge options. */
  conversationBridge?: AgyConversationBridgeOptions;
  /** When `true` (default) and `conversationBridge.isConfigured()`, mirrors new sessions in Desktop IDE. */
  syncDesktopConversation?: boolean;
  now?: () => Date;
}

export function createAgyDriverOptionsFromConfig(
  config: KiminoConfig | undefined,
  overrides: AgyWorkerDriverOptions = {},
): AgyWorkerDriverOptions {
  const agyCfg = config?.workers.drivers.agy;
  return {
    enabled: overrides.enabled ?? agyCfg?.enabled ?? true,
    command: overrides.command ?? agyCfg?.command ?? 'agy',
    acpArgs: overrides.acpArgs ?? agyCfg?.args ?? ['acp'],
    ...overrides,
  };
}

export class AgyWorkerDriver implements WorkerDriverContract {
  readonly driverId = 'agy' as const;
  readonly conversationBridge: AgyConversationServiceBridge;

  private readonly enabled: boolean;
  private readonly command: string;
  private readonly extraArgs: readonly string[];
  private readonly defaultProtocol: AgyDriverProtocol;
  private readonly acpArgs: readonly string[];
  private readonly acpFraming: AcpFramingMode;
  private readonly acpRequestTimeoutMs?: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly processRunner: AgyStreamProcessRunner;
  private readonly acpTransportFactory: AgyAcpTransportFactory;
  private readonly binaryChecker: (command: string) => Promise<boolean>;
  private readonly syncDesktopConversation: boolean;
  private readonly nowFn: () => Date;

  private readonly activeControllers = new Map<string, AbortController>();
  private readonly acpClientsByTask = new Map<string, AgyAcpClient>();
  private disposed = false;

  constructor(options: AgyWorkerDriverOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.command = options.command ?? 'agy';
    this.extraArgs = options.extraArgs ?? [];
    this.defaultProtocol = options.protocol ?? 'stream-json';
    this.acpArgs = options.acpArgs ?? ['acp'];
    this.acpFraming = options.acpFraming ?? 'ndjson';
    this.acpRequestTimeoutMs = options.acpRequestTimeoutMs;
    this.env = options.env;
    this.processRunner = options.processRunner ?? defaultAgyStreamProcessRunner;
    this.acpTransportFactory = options.acpTransportFactory ?? createChildProcessAcpTransport;
    this.binaryChecker =
      options.binaryChecker ?? ((cmd) => checkBinaryAvailable(cmd, this.env ?? process.env));
    this.conversationBridge = new AgyConversationServiceBridge({
      env: options.env,
      ...options.conversationBridge,
    });
    this.syncDesktopConversation =
      options.syncDesktopConversation ?? Boolean(options.conversationBridge);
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
      'Produce a concise, actionable read-only implementation plan without modifying any files.',
      '',
      input.instruction,
    ].join('\n');

    const res = await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: planPrompt,
      mode: 'plan',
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
      mode: 'accept-edits',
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
      mode: 'accept-edits',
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

    const acpClient = this.acpClientsByTask.get(taskId);
    if (acpClient) {
      this.acpClientsByTask.delete(taskId);
      await acpClient.cancelTask(taskId, remoteSessionId).catch(() => undefined);
      await acpClient.close().catch(() => undefined);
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

    const clients = Array.from(this.acpClientsByTask.values());
    this.acpClientsByTask.clear();
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  }

  private resolveProtocol(input: WorkerDriverExecutionInput): AgyDriverProtocol {
    const metaProto = input.metadata?.agyProtocol;
    if (metaProto === 'acp' || metaProto === 'stream-json') {
      return metaProto;
    }
    return this.defaultProtocol;
  }

  private async executeTurn(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    mode: AgyExecutionMode;
    remoteSessionId?: string;
    protocol: AgyDriverProtocol;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    if (this.disposed) {
      throw new Error('AgyWorkerDriver has been disposed');
    }

    let resolvedSessionId = params.remoteSessionId;
    if (
      !resolvedSessionId &&
      this.syncDesktopConversation &&
      this.conversationBridge.isConfigured()
    ) {
      try {
        const created = await this.conversationBridge.createConversation({
          title: `Kimino Worker (${params.taskId})`,
          tags: ['kimino-worker', 'agy'],
        });
        if (created.id) {
          resolvedSessionId = created.id;
        }
      } catch {
        // Non-fatal: Desktop LS visibility is optional
      }
    }

    const controller = new AbortController();
    this.activeControllers.set(params.taskId, controller);

    try {
      if (params.protocol === 'acp') {
        return await this.executeViaAcp({
          ...params,
          remoteSessionId: resolvedSessionId,
          signal: controller.signal,
        });
      }

      return await this.executeViaStreamJson({
        ...params,
        remoteSessionId: resolvedSessionId,
        signal: controller.signal,
      });
    } finally {
      if (this.activeControllers.get(params.taskId) === controller) {
        this.activeControllers.delete(params.taskId);
      }
    }
  }

  private async executeViaStreamJson(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    mode: AgyExecutionMode;
    remoteSessionId?: string;
    signal: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    const args = buildAgyStreamJsonArgs({
      mode: params.mode,
      remoteSessionId: params.remoteSessionId,
      extraArgs: this.extraArgs,
    });
    const stdinPayload = formatAgyStreamJsonUserTurn(params.promptText);
    const streamState: ParsedAgyStreamState = {
      remoteSessionId: params.remoteSessionId,
      textChunks: [],
    };

    const runResult = await this.processRunner({
      command: this.command,
      args,
      cwd: params.cwd,
      stdinPayload,
      env: this.env,
      signal: params.signal,
      onStdoutLine: (line) => {
        parseAgyStreamJsonLine(
          line,
          params.taskId,
          streamState,
          params.onEvent,
          () => this.nowFn().toISOString(),
        );
      },
    });

    if (streamState.errorMessage) {
      throw new Error(streamState.errorMessage);
    }

    if (runResult.exitCode !== 0) {
      throw new Error(
        `agy CLI exited with code ${runResult.exitCode}: ${runResult.stderr.trim() || 'unknown error'}`,
      );
    }

    const summary =
      streamState.resultSummary?.trim() ||
      streamState.textChunks.join('').trim() ||
      'Antigravity turn completed.';

    return {
      ...(streamState.remoteSessionId ? { remoteSessionId: streamState.remoteSessionId } : {}),
      summary,
    };
  }

  private async executeViaAcp(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    mode: AgyExecutionMode;
    remoteSessionId?: string;
    signal: AbortSignal;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    let client = this.acpClientsByTask.get(params.taskId);
    if (!client) {
      const transport = this.acpTransportFactory({
        command: this.command,
        args: this.acpArgs,
        cwd: params.cwd,
        env: this.env,
      });
      client = new AgyAcpClient({
        transport,
        framing: this.acpFraming,
        requestTimeoutMs: this.acpRequestTimeoutMs,
        now: this.nowFn,
      });
      this.acpClientsByTask.set(params.taskId, client);
    }

    const result = await client.runTurn({
      taskId: params.taskId,
      cwd: params.cwd,
      promptText: params.promptText,
      mode: params.mode,
      remoteSessionId: params.remoteSessionId,
      signal: params.signal,
      onEvent: params.onEvent,
    });

    return {
      remoteSessionId: result.remoteSessionId,
      summary: result.summary,
    };
  }
}
