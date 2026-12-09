import { spawn } from 'node:child_process';
import type { WorkerProgressEvent } from '@kimino/core';
import { terminateChildProcess } from '@kimino/worker-supervisor';

export type AgyExecutionMode = 'plan' | 'accept-edits' | 'auto';

export interface BuildAgyStreamJsonArgsInput {
  mode: AgyExecutionMode;
  remoteSessionId?: string;
  extraArgs?: readonly string[];
}

export function buildAgyStreamJsonArgs(input: BuildAgyStreamJsonArgsInput): string[] {
  const args: string[] = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    input.mode,
  ];
  if (input.remoteSessionId) {
    args.push('--resume', input.remoteSessionId);
  }
  if (input.extraArgs && input.extraArgs.length > 0) {
    args.push(...input.extraArgs);
  }
  return args;
}

export function formatAgyStreamJsonUserTurn(promptText: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: promptText }],
    },
  })}\n`;
}

export interface AgyStreamProcessRunRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  stdinPayload: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onStdoutLine: (line: string) => void;
}

export interface AgyStreamProcessRunResult {
  exitCode: number;
  stderr: string;
}

export type AgyStreamProcessRunner = (
  request: AgyStreamProcessRunRequest,
) => Promise<AgyStreamProcessRunResult>;

export const defaultAgyStreamProcessRunner: AgyStreamProcessRunner = (
  request: AgyStreamProcessRunRequest,
): Promise<AgyStreamProcessRunResult> => {
  return new Promise<AgyStreamProcessRunResult>((resolve, reject) => {
    if (request.signal.aborted) {
      reject(new Error('agy process aborted before spawn'));
      return;
    }

    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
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
        reject(new Error('agy execution aborted'));
        return;
      }

      resolve({
        exitCode: code ?? 1,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    child.stdin?.write(request.stdinPayload);
    child.stdin?.end();
  });
};

export interface ParsedAgyStreamState {
  remoteSessionId?: string;
  textChunks: string[];
  resultSummary?: string;
  errorMessage?: string;
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') {
    return typeof input === 'string' ? input.slice(0, 160) : '';
  }
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'CommandLine', 'path', 'Path', 'file_path', 'query', 'focus']) {
    if (typeof obj[key] === 'string' && obj[key].trim().length > 0) {
      return obj[key].trim().slice(0, 180);
    }
  }
  try {
    return JSON.stringify(obj).slice(0, 180);
  } catch {
    return '';
  }
}

function extractQuestionFromToolInput(
  input: unknown,
): { question: string; options?: string[] } | null {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.question === 'string' && obj.question.trim().length > 0) {
    const opts = Array.isArray(obj.options)
      ? obj.options.filter((o): o is string => typeof o === 'string')
      : undefined;
    return { question: obj.question.trim(), ...(opts && opts.length > 0 ? { options: opts } : {}) };
  }
  if (Array.isArray(obj.questions) && obj.questions.length > 0) {
    const first = obj.questions[0] as Record<string, unknown> | undefined;
    if (first && typeof first.question === 'string' && first.question.trim().length > 0) {
      const opts = Array.isArray(first.options)
        ? first.options.filter((o): o is string => typeof o === 'string')
        : undefined;
      return {
        question: first.question.trim(),
        ...(opts && opts.length > 0 ? { options: opts } : {}),
      };
    }
  }
  return null;
}

/**
 * Parses a single NDJSON line from `agy --output-format stream-json`, updating
 * session/text state and forwarding typed `WorkerProgressEvent` notifications.
 */
export function parseAgyStreamJsonLine(
  line: string,
  taskId: string,
  state: ParsedAgyStreamState,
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
    // Non-JSON diagnostic line on stdout: ignore cleanly
    return;
  }

  for (const idKey of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
    const candidate = payload[idKey];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      state.remoteSessionId = candidate.trim();
      break;
    }
  }

  const eventType = typeof payload.type === 'string' ? payload.type : '';

  if (eventType === 'thought' || eventType === 'thinking' || eventType === 'thought_delta') {
    const delta =
      (typeof payload.delta === 'string' && payload.delta) ||
      (typeof payload.thinking === 'string' && payload.thinking) ||
      (typeof payload.text === 'string' && payload.text) ||
      '';
    if (delta) {
      onEvent({
        type: 'thought_delta',
        taskId,
        driver: 'agy',
        delta,
        timestamp: nowIso(),
      });
    }
    return;
  }

  if (eventType === 'stream_event' && payload.event && typeof payload.event === 'object') {
    const inner = payload.event as Record<string, unknown>;
    if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
      const deltaObj = inner.delta as Record<string, unknown>;
      if (deltaObj.type === 'thinking_delta' && typeof deltaObj.thinking === 'string') {
        onEvent({
          type: 'thought_delta',
          taskId,
          driver: 'agy',
          delta: deltaObj.thinking,
          timestamp: nowIso(),
        });
      } else if (deltaObj.type === 'text_delta' && typeof deltaObj.text === 'string') {
        state.textChunks.push(deltaObj.text);
      }
    }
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
        driver: 'agy',
        question,
        ...(options && options.length > 0 ? { options } : {}),
        timestamp: nowIso(),
      });
    }
    return;
  }

  if (eventType === 'permission_request' || eventType === 'high_risk_approval_needed') {
    const operationSummary =
      (typeof payload.operationSummary === 'string' && payload.operationSummary) ||
      (typeof payload.summary === 'string' && payload.summary) ||
      (typeof payload.command === 'string' && `Command: ${payload.command}`) ||
      'Antigravity requested out-of-sandbox permission';
    onEvent({
      type: 'high_risk_approval_needed',
      taskId,
      driver: 'agy',
      operationSummary,
      approvalToken: typeof payload.approvalToken === 'string' ? payload.approvalToken : '',
      timestamp: nowIso(),
    });
    return;
  }

  if (eventType === 'tool_use' || eventType === 'tool_call') {
    const toolName =
      (typeof payload.toolName === 'string' && payload.toolName) ||
      (typeof payload.name === 'string' && payload.name) ||
      'tool';
    const toolInput = payload.input ?? payload.arguments;

    if (toolName === 'ask_question' || toolName === 'ask_user' || toolName === 'AskUserQuestion') {
      const extracted = extractQuestionFromToolInput(toolInput);
      if (extracted) {
        onEvent({
          type: 'question_asked',
          taskId,
          driver: 'agy',
          question: extracted.question,
          ...(extracted.options ? { options: extracted.options } : {}),
          timestamp: nowIso(),
        });
        return;
      }
    }

    onEvent({
      type: 'tool_activity',
      taskId,
      driver: 'agy',
      toolName,
      summary:
        (typeof payload.summary === 'string' && payload.summary) ||
        summarizeToolInput(toolInput) ||
        `Invoked ${toolName}`,
      timestamp: nowIso(),
    });
    return;
  }

  if (eventType === 'assistant') {
    const msg =
      payload.message && typeof payload.message === 'object'
        ? (payload.message as Record<string, unknown>)
        : payload;
    const content = msg.content;
    if (typeof content === 'string' && content.trim().length > 0) {
      state.textChunks.push(content);
      return;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length > 0) {
          onEvent({
            type: 'thought_delta',
            taskId,
            driver: 'agy',
            delta: b.thinking,
            timestamp: nowIso(),
          });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
          state.textChunks.push(b.text);
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          if (
            b.name === 'ask_question' ||
            b.name === 'ask_user' ||
            b.name === 'AskUserQuestion'
          ) {
            const extracted = extractQuestionFromToolInput(b.input);
            if (extracted) {
              onEvent({
                type: 'question_asked',
                taskId,
                driver: 'agy',
                question: extracted.question,
                ...(extracted.options ? { options: extracted.options } : {}),
                timestamp: nowIso(),
              });
              continue;
            }
          }
          onEvent({
            type: 'tool_activity',
            taskId,
            driver: 'agy',
            toolName: b.name,
            summary: summarizeToolInput(b.input) || `Invoked ${b.name}`,
            timestamp: nowIso(),
          });
        }
      }
    }
    return;
  }

  if (eventType === 'result') {
    const isError = payload.is_error === true || payload.subtype === 'error';
    const resultText =
      (typeof payload.result === 'string' && payload.result) ||
      (typeof payload.summary === 'string' && payload.summary) ||
      (typeof payload.error === 'string' && payload.error) ||
      '';
    if (isError) {
      state.errorMessage = resultText || 'agy stream-json execution reported an error';
    } else if (resultText) {
      state.resultSummary = resultText;
    }
  }
}
