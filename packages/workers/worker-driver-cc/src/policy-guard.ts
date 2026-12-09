import os from 'node:os';
import path from 'node:path';
import { expandHomePath } from '@kimino/core';

export type CcPermissionEvaluation =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'high_risk'; operationSummary: string }
  | { kind: 'question'; question: string; options?: string[] };

export interface EvaluateCcToolPermissionContext {
  cwd: string;
  mode: 'plan' | 'execute';
  blockedPath?: string;
  approvedOperations?: ReadonlySet<string>;
  homeDir?: string;
}

const MUTATING_FILE_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'write_file',
  'edit_file',
]);

const HIGH_RISK_BASH_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f\b)/i, label: 'force git push' },
  { pattern: /\bgit\s+reset\s+--hard\b/i, label: 'destructive git reset --hard' },
  { pattern: /\bgit\s+clean\b[^\n]*-[a-z]*f/i, label: 'destructive git clean' },
  { pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\.\.)/i, label: 'recursive rm outside worktree' },
  { pattern: /\bsudo\s+/i, label: 'privileged sudo execution' },
  { pattern: /\bchmod\s+777\b/i, label: 'unsafe chmod 777' },
  { pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/i, label: 'piped remote shell execution' },
  { pattern: /\b(?:launchctl|killall|mkfs|diskutil)\b/i, label: 'system-level service/disk command' },
  { pattern: /\bdd\s+if=/i, label: 'raw block device dd command' },
];

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.kimino\/\.env$/i,
  /(?:^|\/)soul\/SOUL\.md$/i,
  /^\/etc\/(?:passwd|shadow|sudoers|hosts)/i,
];

const PLAN_MODE_MUTATING_BASH_RE =
  /\b(?:git\s+(?:commit|push|merge|rebase|reset|checkout|clean)|rm\s+|mv\s+|cp\s+|touch\s+|mkdir\s+|pnpm\s+(?:add|install|remove)|npm\s+install|sed\s+-i|tee\s+)\b|>>?/i;

function isPathInsideWorktree(targetPath: string, worktreeCwd: string): boolean {
  const resolvedWorktree = path.resolve(worktreeCwd);
  const resolvedTarget = path.resolve(resolvedWorktree, targetPath);
  if (resolvedTarget === resolvedWorktree) {
    return true;
  }
  const relative = path.relative(resolvedWorktree, resolvedTarget);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function matchesSensitivePath(rawPath: string, homeDir: string): boolean {
  const expanded = expandHomePath(rawPath, homeDir);
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(rawPath) || re.test(expanded));
}

function extractCandidatePaths(
  toolName: string,
  input: Record<string, unknown>,
): string[] {
  const paths: string[] = [];
  for (const key of ['file_path', 'path', 'notebook_path', 'target_file', 'directory', 'Path']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  if (toolName === 'Bash' && typeof input.command === 'string') {
    // Detect explicit absolute or ~/ path tokens inside bash command
    const tokens = input.command.match(/(?:~\/|\/)[A-Za-z0-9._/-]+/g) ?? [];
    for (const tok of tokens) {
      if (!tok.startsWith('/dev/') && !tok.startsWith('/bin/') && !tok.startsWith('/usr/bin/')) {
        paths.push(tok);
      }
    }
  }
  return paths;
}

function extractQuestionPayload(
  input: Record<string, unknown>,
): { question: string; options?: string[] } | null {
  if (typeof input.question === 'string' && input.question.trim().length > 0) {
    const opts = Array.isArray(input.options)
      ? input.options
          .map((o) =>
            typeof o === 'string'
              ? o
              : o && typeof o === 'object' && typeof (o as { label?: unknown }).label === 'string'
                ? (o as { label: string }).label
                : '',
          )
          .filter(Boolean)
      : undefined;
    return {
      question: input.question.trim(),
      ...(opts && opts.length > 0 ? { options: opts } : {}),
    };
  }

  if (Array.isArray(input.questions) && input.questions.length > 0) {
    const first = input.questions[0];
    if (first && typeof first === 'object') {
      const qObj = first as Record<string, unknown>;
      if (typeof qObj.question === 'string' && qObj.question.trim().length > 0) {
        const opts = Array.isArray(qObj.options)
          ? qObj.options
              .map((o) =>
                typeof o === 'string'
                  ? o
                  : o &&
                      typeof o === 'object' &&
                      typeof (o as { label?: unknown }).label === 'string'
                    ? (o as { label: string }).label
                    : '',
              )
              .filter(Boolean)
          : undefined;
        return {
          question: qObj.question.trim(),
          ...(opts && opts.length > 0 ? { options: opts } : {}),
        };
      }
    }
  }

  return null;
}

/**
 * Evaluates a Claude Code `canUseTool` invocation against `kimino-agent`'s worktree
 * sandbox boundary and high-risk command rules.
 */
export function evaluateCcToolPermission(
  toolName: string,
  input: Record<string, unknown>,
  context: EvaluateCcToolPermissionContext,
): CcPermissionEvaluation {
  const homeDir = context.homeDir ?? os.homedir();

  if (
    toolName === 'AskUserQuestion' ||
    toolName === 'ask_question' ||
    toolName === 'ask_user'
  ) {
    const extracted = extractQuestionPayload(input);
    if (extracted) {
      return {
        kind: 'question',
        question: extracted.question,
        ...(extracted.options ? { options: extracted.options } : {}),
      };
    }
  }

  if (context.mode === 'plan') {
    if (MUTATING_FILE_TOOLS.has(toolName)) {
      return {
        kind: 'deny',
        reason: `Tool "${toolName}" is disallowed in read-only planning mode.`,
      };
    }
    if (toolName === 'Bash' && typeof input.command === 'string') {
      if (PLAN_MODE_MUTATING_BASH_RE.test(input.command)) {
        return {
          kind: 'deny',
          reason: `Mutating shell command "${input.command.slice(0, 120)}" is disallowed in read-only planning mode.`,
        };
      }
    }
  }

  const checkHighRisk = (operationSummary: string): CcPermissionEvaluation => {
    if (
      context.approvedOperations?.has(operationSummary) ||
      context.approvedOperations?.has('*')
    ) {
      return { kind: 'allow' };
    }
    return { kind: 'high_risk', operationSummary };
  };

  if (context.blockedPath) {
    const expandedBlocked = expandHomePath(context.blockedPath, homeDir);
    if (
      matchesSensitivePath(context.blockedPath, homeDir) ||
      !isPathInsideWorktree(expandedBlocked, context.cwd)
    ) {
      return checkHighRisk(
        `Out-of-worktree access via ${toolName}: ${context.blockedPath}`,
      );
    }
  }

  if (toolName === 'Bash' && typeof input.command === 'string') {
    const command = input.command.trim();
    for (const rule of HIGH_RISK_BASH_PATTERNS) {
      if (rule.pattern.test(command)) {
        return checkHighRisk(`High-risk Bash (${rule.label}): ${command.slice(0, 180)}`);
      }
    }
  }

  const candidatePaths = extractCandidatePaths(toolName, input);
  for (const candidatePath of candidatePaths) {
    if (matchesSensitivePath(candidatePath, homeDir)) {
      return checkHighRisk(
        `Sensitive path access via ${toolName}: ${candidatePath}`,
      );
    }

    const expanded = expandHomePath(candidatePath, homeDir);
    const resolved = path.resolve(context.cwd, expanded);
    if (!isPathInsideWorktree(resolved, context.cwd)) {
      // Any out-of-worktree file mutation or sensitive outside path requires explicit approval
      if (MUTATING_FILE_TOOLS.has(toolName) || toolName !== 'Bash') {
        return checkHighRisk(
          `Out-of-worktree ${toolName} path outside "${context.cwd}": ${candidatePath}`,
        );
      }
    }
  }

  return { kind: 'allow' };
}
