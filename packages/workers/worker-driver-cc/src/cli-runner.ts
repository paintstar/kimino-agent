import { spawn } from 'node:child_process';
import type { WorkerProgressEvent } from '@kimino/core';
import { terminateChildProcess } from '@kimino/worker-supervisor';

export type ClaudeCliPermissionMode = 'plan' | 'acceptEdits';

export interface BuildClaudeCliArgsInput {
  permissionMode: ClaudeCliPermissionMode;
  remoteSessionId?: string;
  extraArgs?: readonly string[];
}

export function buildClaudeCliStreamJsonArgs(input: BuildClaudeCliArgsInput): string[] {
  const args: string[] = [
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--permission-mode',
    input.permissionMode,
  ];
  if (input.remoteSessionId) {
    args.push('--resume', input.remoteSessionId);
  }
  if (input.extraArgs && input.extraArgs.length > 0) {
    args.push(...input.extraArgs);
  }
  return args;
}

export function formatClaudeStreamJsonUserTurn(text: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  })}\n`;
}

export interface ClaudeCliProcessRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  stdinPayload: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onStdoutLine: (line: string) => void;
}

export interface ClaudeCliProcessResult {
  exitCode: number;
  stderr: string;
}

export type ClaudeCliProcessRunner = (
  request: ClaudeCliProcessRequest,
) => Promise<ClaudeCliProcessResult>;

export const defaultClaudeCliProcessRunner: ClaudeCliProcessRunner = (
  request: ClaudeCliProcessRequest,
): Promise<ClaudeCliProcessResult> => {
  return new Promise<ClaudeCliProcessResult>((resolve, reject) => {
    if (request.signal.aborted) {
      reject(new Error('claude CLI aborted before spawn'));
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
        reject(new Error('claude CLI execution aborted'));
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

export interface ParsedClaudeMessageState {
  remoteSessionId?: string;
  assistantTexts: string[];
  resultSummary?: string;
  errorMessage?: string;
  interruptedByHook?: boolean;
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') {
    return typeof input === 'string' ? input.slice(0, 180) : '';
  }
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'description']) {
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

/**
 * Processes an `SDKMessage` object (from `@anthropic-ai/claude-agent-sdk` `query()`)
 * or a parsed NDJSON event object (from `claude -p --output-format stream-json`).
 */
export function processClaudeMessageObject(
  msg: Record<string, unknown>,
  taskId: string,
  state: ParsedClaudeMessageState,
  onEvent: (event: WorkerProgressEvent) => void,
  options?: {
    suppressAskQuestionToolBlock?: boolean;
    nowIso?: () => string;
  },
): void {
  const nowIso = options?.nowIso ?? (() => new Date().toISOString());

  if (typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
    state.remoteSessionId = msg.session_id.trim();
  } else if (typeof msg.sessionId === 'string' && msg.sessionId.trim().length > 0) {
    state.remoteSessionId = msg.sessionId.trim();
  }

  const msgType = typeof msg.type === 'string' ? msg.type : '';

  if (msgType === 'stream_event' && msg.event && typeof msg.event === 'object') {
    const ev = msg.event as Record<string, unknown>;
    if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
      const delta = ev.delta as Record<string, unknown>;
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        onEvent({
          type: 'thought_delta',
          taskId,
          driver: 'cc',
          delta: delta.thinking,
          timestamp: nowIso(),
        });
      }
    }
    return;
  }

  if (msgType === 'tool_progress') {
    const toolName =
      typeof msg.tool_name === 'string' ? msg.tool_name : 'claude_tool';
    onEvent({
      type: 'tool_activity',
      taskId,
      driver: 'cc',
      toolName,
      summary: `Running ${toolName}`,
      timestamp: nowIso(),
    });
    return;
  }

  if (msgType === 'assistant') {
    const inner =
      msg.message && typeof msg.message === 'object'
        ? (msg.message as Record<string, unknown>)
        : msg;
    const content = inner.content;
    if (typeof content === 'string' && content.trim().length > 0) {
      state.assistantTexts.push(content);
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
            driver: 'cc',
            delta: b.thinking,
            timestamp: nowIso(),
          });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
          state.assistantTexts.push(b.text);
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          if (
            b.name === 'AskUserQuestion' ||
            b.name === 'ask_question' ||
            b.name === 'ask_user'
          ) {
            if (!options?.suppressAskQuestionToolBlock && b.input && typeof b.input === 'object') {
              const inObj = b.input as Record<string, unknown>;
              const q =
                typeof inObj.question === 'string'
                  ? inObj.question
                  : Array.isArray(inObj.questions) &&
                      inObj.questions[0] &&
                      typeof (inObj.questions[0] as { question?: unknown }).question === 'string'
                    ? (inObj.questions[0] as { question: string }).question
                    : '';
              if (q) {
                onEvent({
                  type: 'question_asked',
                  taskId,
                  driver: 'cc',
                  question: q,
                  timestamp: nowIso(),
                });
              }
            }
            continue;
          }
          onEvent({
            type: 'tool_activity',
            taskId,
            driver: 'cc',
            toolName: b.name,
            summary: summarizeToolInput(b.input) || `Invoked ${b.name}`,
            timestamp: nowIso(),
          });
        }
      }
    }
    return;
  }

  if (msgType === 'result') {
    const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
    const isError = msg.is_error === true || subtype.startsWith('error');
    const resultText =
      (typeof msg.result === 'string' && msg.result) ||
      (Array.isArray(msg.errors) && msg.errors.map(String).join('; ')) ||
      '';

    if (isError && !state.interruptedByHook) {
      state.errorMessage =
        resultText || `Claude Code failed (${subtype || 'error_during_execution'})`;
    } else if (resultText) {
      state.resultSummary = resultText;
    }
  }
}
