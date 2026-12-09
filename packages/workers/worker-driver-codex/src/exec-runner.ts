import { spawn } from 'node:child_process';
import type { WorkerProgressEvent } from '@kimino/core';
import { terminateChildProcess } from '@kimino/worker-supervisor';

export type CodexSandboxMode = 'read-only' | 'workspace-write';

export interface BuildCodexExecArgsInput {
  sandbox: CodexSandboxMode;
  prompt: string;
  remoteSessionId?: string;
  extraArgs?: readonly string[];
}

export function buildCodexExecArgs(input: BuildCodexExecArgsInput): string[] {
  if (input.remoteSessionId) {
    return [
      'exec',
      'resume',
      input.remoteSessionId,
      '--json',
      '--skip-git-repo-check',
      ...(input.extraArgs ?? []),
      input.prompt,
    ];
  }

  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-s',
    input.sandbox,
    ...(input.extraArgs ?? []),
    input.prompt,
  ];
}

export interface CodexExecProcessRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onStdoutLine: (line: string) => void;
}

export interface CodexExecProcessResult {
  exitCode: number;
  stderr: string;
}

export type CodexExecProcessRunner = (
  request: CodexExecProcessRequest,
) => Promise<CodexExecProcessResult>;

export const defaultCodexExecProcessRunner: CodexExecProcessRunner = (
  request: CodexExecProcessRequest,
): Promise<CodexExecProcessResult> => {
  return new Promise<CodexExecProcessResult>((resolve, reject) => {
    if (request.signal.aborted) {
      reject(new Error('codex exec aborted before start'));
      return;
    }

    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let lineBuffer = '';
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const onAbort = (): void => {
      void terminateChildProcess(child, 300);
    };
    request.signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = (): void => {
      request.signal.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      lineBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = lineBuffer.slice(0, newlineIdx).trim();
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          request.onStdoutLine(line);
        }
        newlineIdx = lineBuffer.indexOf('\n');
      }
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

      const trailing = lineBuffer.trim();
      if (trailing.length > 0) {
        request.onStdoutLine(trailing);
      }

      if (request.signal.aborted) {
        reject(new Error('codex exec aborted'));
        return;
      }

      resolve({
        exitCode: code ?? 1,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
};

export interface ParsedCodexExecState {
  remoteSessionId?: string;
  agentMessages: string[];
  errorMessage?: string;
}

export function parseCodexExecJsonlLine(
  line: string,
  taskId: string,
  state: ParsedCodexExecState,
  onEvent: (event: WorkerProgressEvent) => void,
  nowIso: () => string = () => new Date().toISOString(),
): void {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  for (const idKey of ['thread_id', 'threadId', 'session_id', 'sessionId']) {
    const candidate = payload[idKey];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      state.remoteSessionId = candidate.trim();
      break;
    }
  }

  const eventType = typeof payload.type === 'string' ? payload.type : '';

  if (eventType === 'turn.failed' || eventType === 'error') {
    const errObj =
      payload.error && typeof payload.error === 'object'
        ? (payload.error as Record<string, unknown>)
        : undefined;
    state.errorMessage =
      (typeof errObj?.message === 'string' && errObj.message) ||
      (typeof payload.message === 'string' && payload.message) ||
      'codex exec turn failed';
    return;
  }

  if (eventType === 'question_asked') {
    const question = typeof payload.question === 'string' ? payload.question.trim() : '';
    if (question) {
      const options = Array.isArray(payload.options)
        ? payload.options.filter((o): o is string => typeof o === 'string')
        : undefined;
      onEvent({
        type: 'question_asked',
        taskId,
        driver: 'codex',
        question,
        ...(options && options.length > 0 ? { options } : {}),
        timestamp: nowIso(),
      });
    }
    return;
  }

  if (eventType === 'approval_requested' || eventType === 'high_risk_approval_needed') {
    const operationSummary =
      (typeof payload.operationSummary === 'string' && payload.operationSummary) ||
      (typeof payload.command === 'string' && `Command: ${payload.command}`) ||
      'Codex requested elevated approval';
    onEvent({
      type: 'high_risk_approval_needed',
      taskId,
      driver: 'codex',
      operationSummary,
      approvalToken: typeof payload.approvalToken === 'string' ? payload.approvalToken : '',
      timestamp: nowIso(),
    });
    return;
  }

  if (
    (eventType === 'item.started' ||
      eventType === 'item.updated' ||
      eventType === 'item.completed') &&
    payload.item &&
    typeof payload.item === 'object'
  ) {
    const item = payload.item as Record<string, unknown>;
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'reasoning') {
      const text =
        (typeof item.text === 'string' && item.text) ||
        (typeof item.summary === 'string' && item.summary) ||
        '';
      if (text && eventType !== 'item.started') {
        onEvent({
          type: 'thought_delta',
          taskId,
          driver: 'codex',
          delta: text,
          timestamp: nowIso(),
        });
      }
      return;
    }

    if (itemType === 'command_execution' && eventType === 'item.started') {
      const command = typeof item.command === 'string' ? item.command : 'shell';
      onEvent({
        type: 'tool_activity',
        taskId,
        driver: 'codex',
        toolName: 'command_execution',
        summary: command.slice(0, 200),
        timestamp: nowIso(),
      });
      return;
    }

    if (itemType === 'file_change' && eventType === 'item.completed') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) =>
          c && typeof c === 'object' && typeof (c as { path?: unknown }).path === 'string'
            ? (c as { path: string }).path
            : '',
        )
        .filter(Boolean);
      onEvent({
        type: 'tool_activity',
        taskId,
        driver: 'codex',
        toolName: 'file_change',
        summary: paths.length > 0 ? `Modified ${paths.join(', ')}` : 'Applied file patch',
        timestamp: nowIso(),
      });
      return;
    }

    if (itemType === 'mcp_tool_call' && eventType === 'item.started') {
      const toolName =
        (typeof item.tool === 'string' && item.tool) ||
        (typeof item.name === 'string' && item.name) ||
        'mcp_tool';
      onEvent({
        type: 'tool_activity',
        taskId,
        driver: 'codex',
        toolName,
        summary: `MCP tool ${toolName}`,
        timestamp: nowIso(),
      });
      return;
    }

    if (itemType === 'agent_message' && eventType === 'item.completed') {
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (text) {
        state.agentMessages.push(text);
      }
    }
  }
}
