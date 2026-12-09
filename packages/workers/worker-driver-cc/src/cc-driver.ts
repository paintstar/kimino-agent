import path from 'node:path';
import {
  query as claudeAgentSdkQuery,
  type CanUseTool,
  type Options as ClaudeAgentSdkOptions,
  type PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  KiminoConfig,
  WorkerDriverContract,
  WorkerDriverExecutionInput,
  WorkerDriverExecutionOutput,
  WorkerProgressEvent,
} from '@kimino/core';
import { checkBinaryAvailable } from '@kimino/worker-supervisor';
import {
  buildClaudeCliStreamJsonArgs,
  defaultClaudeCliProcessRunner,
  formatClaudeStreamJsonUserTurn,
  processClaudeMessageObject,
  type ClaudeCliProcessRunner,
  type ParsedClaudeMessageState,
} from './cli-runner.js';
import { evaluateCcToolPermission } from './policy-guard.js';

export type ClaudeSdkQueryRunner = (params: {
  prompt: string;
  options?: ClaudeAgentSdkOptions;
}) => AsyncIterable<unknown>;

export interface CcWorkerDriverOptions {
  enabled?: boolean;
  command?: string;
  /** Use `@anthropic-ai/claude-agent-sdk` (`true`, default) or CLI `stream-json` fallback (`false`). */
  useSdk?: boolean;
  cliExtraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Custom `@anthropic-ai/claude-agent-sdk` `query` runner for deterministic offline tests. */
  sdkQueryRunner?: ClaudeSdkQueryRunner;
  /** Custom `claude -p --input-format stream-json --output-format stream-json` runner for offline tests. */
  cliProcessRunner?: ClaudeCliProcessRunner;
  /** Optional binary availability checker override. */
  binaryChecker?: (command: string) => Promise<boolean>;
  now?: () => Date;
}

export function createCcDriverOptionsFromConfig(
  config: KiminoConfig | undefined,
  overrides: CcWorkerDriverOptions = {},
): CcWorkerDriverOptions {
  const ccCfg = config?.workers.drivers.cc;
  return {
    enabled: overrides.enabled ?? ccCfg?.enabled ?? true,
    command: overrides.command ?? ccCfg?.command ?? 'claude',
    useSdk: overrides.useSdk ?? ccCfg?.useSdk ?? true,
    ...overrides,
  };
}

export class CcWorkerDriver implements WorkerDriverContract {
  readonly driverId = 'cc' as const;

  private readonly enabled: boolean;
  private readonly command: string;
  private readonly useSdk: boolean;
  private readonly cliExtraArgs: readonly string[];
  private readonly env?: NodeJS.ProcessEnv;
  private readonly homeDir?: string;
  private readonly sdkQueryRunner: ClaudeSdkQueryRunner;
  private readonly cliProcessRunner: ClaudeCliProcessRunner;
  private readonly binaryChecker: (command: string) => Promise<boolean>;
  private readonly nowFn: () => Date;

  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pendingHighRiskByTask = new Map<string, string>();
  private readonly approvedOperationsByTask = new Map<string, Set<string>>();
  private disposed = false;

  constructor(options: CcWorkerDriverOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.command = options.command ?? 'claude';
    this.useSdk = options.useSdk ?? true;
    this.cliExtraArgs = options.cliExtraArgs ?? [];
    this.env = options.env;
    this.homeDir = options.homeDir;
    this.sdkQueryRunner =
      options.sdkQueryRunner ??
      ((params) => claudeAgentSdkQuery(params) as AsyncIterable<unknown>);
    this.cliProcessRunner = options.cliProcessRunner ?? defaultClaudeCliProcessRunner;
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
      'Explore the codebase in read-only plan mode and produce a concise implementation plan.',
      'Do not modify any files.',
      '',
      input.instruction,
    ].join('\n');

    const res = await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: planPrompt,
      mode: 'plan',
      remoteSessionId: input.remoteSessionId,
      useSdk: this.resolveUseSdk(input),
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
      mode: 'execute',
      remoteSessionId: input.remoteSessionId,
      useSdk: this.resolveUseSdk(input),
      onEvent,
    });
  }

  async resumeWithInput(
    input: WorkerDriverExecutionInput & { userInput: string },
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<WorkerDriverExecutionOutput> {
    const pendingOp = this.pendingHighRiskByTask.get(input.taskId);
    if (pendingOp) {
      this.pendingHighRiskByTask.delete(input.taskId);
      const isApproved = !/\b(?:deny|decline|reject|cancel|revise|拒绝|取消)\b/i.test(
        input.userInput,
      );
      if (isApproved) {
        let approvedSet = this.approvedOperationsByTask.get(input.taskId);
        if (!approvedSet) {
          approvedSet = new Set<string>();
          this.approvedOperationsByTask.set(input.taskId, approvedSet);
        }
        approvedSet.add(pendingOp);
      }
    }

    return await this.executeTurn({
      taskId: input.taskId,
      cwd: input.cwd,
      promptText: input.userInput,
      mode: 'execute',
      remoteSessionId: input.remoteSessionId,
      useSdk: this.resolveUseSdk(input),
      onEvent,
    });
  }

  async abort(taskId: string): Promise<void> {
    const controller = this.activeControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(taskId);
    }
    this.pendingHighRiskByTask.delete(taskId);
    this.approvedOperationsByTask.delete(taskId);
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
    this.pendingHighRiskByTask.clear();
    this.approvedOperationsByTask.clear();
  }

  private resolveUseSdk(input: WorkerDriverExecutionInput): boolean {
    if (typeof input.metadata?.ccUseSdk === 'boolean') {
      return input.metadata.ccUseSdk;
    }
    return this.useSdk;
  }

  private async executeTurn(params: {
    taskId: string;
    cwd: string;
    promptText: string;
    mode: 'plan' | 'execute';
    remoteSessionId?: string;
    useSdk: boolean;
    onEvent: (event: WorkerProgressEvent) => void;
  }): Promise<WorkerDriverExecutionOutput> {
    if (this.disposed) {
      throw new Error('CcWorkerDriver has been disposed');
    }

    const controller = new AbortController();
    this.activeControllers.set(params.taskId, controller);

    try {
      if (params.useSdk) {
        return await this.executeViaAgentSdk(params, controller);
      }
      return await this.executeViaCliStreamJson(params, controller.signal);
    } finally {
      if (this.activeControllers.get(params.taskId) === controller) {
        this.activeControllers.delete(params.taskId);
      }
    }
  }

  private async executeViaAgentSdk(
    params: {
      taskId: string;
      cwd: string;
      promptText: string;
      mode: 'plan' | 'execute';
      remoteSessionId?: string;
      onEvent: (event: WorkerProgressEvent) => void;
    },
    abortController: AbortController,
  ): Promise<WorkerDriverExecutionOutput> {
    const state: ParsedClaudeMessageState = {
      remoteSessionId: params.remoteSessionId,
      assistantTexts: [],
    };
    let hookQuestionEmitted = false;

    const canUseTool: CanUseTool = async (
      toolName,
      toolInput,
      hookOptions,
    ): Promise<PermissionResult> => {
      const evalResult = evaluateCcToolPermission(toolName, toolInput, {
        cwd: params.cwd,
        mode: params.mode,
        blockedPath: hookOptions.blockedPath,
        approvedOperations: this.approvedOperationsByTask.get(params.taskId),
        homeDir: this.homeDir,
      });

      if (evalResult.kind === 'allow') {
        return {
          behavior: 'allow',
          updatedInput: toolInput,
        };
      }

      if (evalResult.kind === 'deny') {
        return {
          behavior: 'deny',
          message: evalResult.reason,
        };
      }

      if (evalResult.kind === 'question') {
        hookQuestionEmitted = true;
        state.interruptedByHook = true;
        params.onEvent({
          type: 'question_asked',
          taskId: params.taskId,
          driver: 'cc',
          question: evalResult.question,
          ...(evalResult.options ? { options: evalResult.options } : {}),
          timestamp: this.nowFn().toISOString(),
        });
        return {
          behavior: 'deny',
          message: 'Question forwarded to user via kimino-agent; awaiting reply on resumed session.',
          interrupt: true,
        };
      }

      // evalResult.kind === 'high_risk'
      state.interruptedByHook = true;
      this.pendingHighRiskByTask.set(params.taskId, evalResult.operationSummary);
      params.onEvent({
        type: 'high_risk_approval_needed',
        taskId: params.taskId,
        driver: 'cc',
        operationSummary: evalResult.operationSummary,
        approvalToken: '',
        timestamp: this.nowFn().toISOString(),
      });

      return {
        behavior: 'deny',
        message: `Paused pending human approval in kimino-agent: ${evalResult.operationSummary}`,
        interrupt: true,
      };
    };

    const sdkOptions: ClaudeAgentSdkOptions = {
      cwd: params.cwd,
      abortController,
      permissionMode: params.mode === 'plan' ? 'plan' : 'acceptEdits',
      canUseTool,
      ...(params.remoteSessionId ? { resume: params.remoteSessionId } : {}),
      ...(this.command.includes(path.sep) || this.command.includes('/')
        ? { pathToClaudeCodeExecutable: this.command }
        : {}),
      ...(this.env
        ? {
            env: Object.fromEntries(
              Object.entries(this.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            ),
          }
        : {}),
    };

    const stream = this.sdkQueryRunner({
      prompt: params.promptText,
      options: sdkOptions,
    });

    for await (const rawMessage of stream) {
      if (abortController.signal.aborted) {
        throw new Error('Claude Agent SDK execution aborted');
      }
      if (rawMessage && typeof rawMessage === 'object' && !Array.isArray(rawMessage)) {
        processClaudeMessageObject(
          rawMessage as Record<string, unknown>,
          params.taskId,
          state,
          params.onEvent,
          {
            suppressAskQuestionToolBlock: hookQuestionEmitted,
            nowIso: () => this.nowFn().toISOString(),
          },
        );
      }
    }

    if (state.errorMessage && !state.interruptedByHook) {
      throw new Error(state.errorMessage);
    }

    const summary =
      state.resultSummary?.trim() ||
      state.assistantTexts.join('\n').trim() ||
      (state.interruptedByHook
        ? 'Paused awaiting user input or high-risk operation approval.'
        : 'Claude Code turn completed.');

    return {
      ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
      summary,
    };
  }

  private async executeViaCliStreamJson(
    params: {
      taskId: string;
      cwd: string;
      promptText: string;
      mode: 'plan' | 'execute';
      remoteSessionId?: string;
      onEvent: (event: WorkerProgressEvent) => void;
    },
    signal: AbortSignal,
  ): Promise<WorkerDriverExecutionOutput> {
    const args = buildClaudeCliStreamJsonArgs({
      permissionMode: params.mode === 'plan' ? 'plan' : 'acceptEdits',
      remoteSessionId: params.remoteSessionId,
      extraArgs: this.cliExtraArgs,
    });
    const stdinPayload = formatClaudeStreamJsonUserTurn(params.promptText);
    const state: ParsedClaudeMessageState = {
      remoteSessionId: params.remoteSessionId,
      assistantTexts: [],
    };

    const res = await this.cliProcessRunner({
      command: this.command,
      args,
      cwd: params.cwd,
      stdinPayload,
      env: this.env,
      signal,
      onStdoutLine: (line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            processClaudeMessageObject(
              parsed as Record<string, unknown>,
              params.taskId,
              state,
              params.onEvent,
              { nowIso: () => this.nowFn().toISOString() },
            );
          }
        } catch {
          // Ignore non-JSON diagnostic lines
        }
      },
    });

    if (state.errorMessage) {
      throw new Error(state.errorMessage);
    }

    if (res.exitCode !== 0) {
      throw new Error(
        `claude CLI exited with code ${res.exitCode}: ${res.stderr.trim() || 'unknown error'}`,
      );
    }

    const summary =
      state.resultSummary?.trim() ||
      state.assistantTexts.join('\n').trim() ||
      'Claude CLI turn completed.';

    return {
      ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
      summary,
    };
  }
}
