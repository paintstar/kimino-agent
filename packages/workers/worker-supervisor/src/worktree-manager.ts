import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expandHomePath,
  type KiminoConfig,
  type WorkerDiffFileStat,
  type WorkerDiffSummary,
  type WorkerVerificationOutput,
} from '@kimino/core';
import { runProcessCapture, summarizeCommandOutput } from './process-utils.js';

export class WorkerMergeConflictError extends Error {
  readonly conflictingFiles: string[];

  constructor(message: string, conflictingFiles: string[] = []) {
    super(message);
    this.name = 'WorkerMergeConflictError';
    this.conflictingFiles = conflictingFiles;
  }
}

export interface WorktreeSandboxManagerOptions {
  config: KiminoConfig;
  worktreeRoot?: string;
  scratchRoot?: string;
  homeDir?: string;
  verifyTimeoutMs?: number;
  maxVerifySummaryChars?: number;
}

export interface GitWorktreeAllocation {
  baseRepoPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
}

const GIT_FALLBACK_IDENTITY_ARGS = [
  '-c',
  'user.name=Kimino Worker',
  '-c',
  'user.email=worker@kimino.local',
  '-c',
  'commit.gpgsign=false',
] as const;

function sanitizePathSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function inferHomeDirFromConfig(config: KiminoConfig): string | undefined {
  for (const candidate of [
    config.workers.worktreeRoot,
    config.paths.modelsDir,
    config.paths.sessionsDir,
  ]) {
    const marker = `${path.sep}.kimino${path.sep}`;
    const idx = candidate.indexOf(marker);
    if (idx > 0) {
      return candidate.slice(0, idx);
    }
  }
  return undefined;
}

function resolveEffectiveSandboxDirs(options: WorktreeSandboxManagerOptions): {
  worktreeRoot: string;
  scratchRoot: string;
} {
  const homeDir = options.homeDir ?? inferHomeDirFromConfig(options.config) ?? os.homedir();
  const defaultRuntimeDir = path.join(homeDir, '.kimino');
  const defaultWorktree = path.join(defaultRuntimeDir, 'worktrees');
  const defaultScratch = path.join(defaultRuntimeDir, 'scratch');
  const runtimeDir = expandHomePath(options.config.paths.runtimeDir, homeDir);

  let worktreeRoot: string;
  if (options.worktreeRoot) {
    worktreeRoot = expandHomePath(options.worktreeRoot, homeDir);
  } else {
    const cfgWt = expandHomePath(options.config.workers.worktreeRoot, homeDir);
    const pathsWt = expandHomePath(options.config.paths.worktreesDir, homeDir);
    if (cfgWt !== defaultWorktree) {
      worktreeRoot = cfgWt;
    } else if (pathsWt !== defaultWorktree) {
      worktreeRoot = pathsWt;
    } else {
      worktreeRoot = path.join(runtimeDir, 'worktrees');
    }
  }

  let scratchRoot: string;
  if (options.scratchRoot) {
    scratchRoot = expandHomePath(options.scratchRoot, homeDir);
  } else {
    const cfgScratch = expandHomePath(options.config.workers.scratchRoot, homeDir);
    const pathsScratch = expandHomePath(options.config.paths.scratchDir, homeDir);
    if (cfgScratch !== defaultScratch) {
      scratchRoot = cfgScratch;
    } else if (pathsScratch !== defaultScratch) {
      scratchRoot = pathsScratch;
    } else {
      scratchRoot = path.join(runtimeDir, 'scratch');
    }
  }

  return { worktreeRoot, scratchRoot };
}

function parseNameStatusZ(raw: string): Map<string, WorkerDiffFileStat['status']> {
  const map = new Map<string, WorkerDiffFileStat['status']>();
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i]?.trim();
    if (!statusToken) {
      i += 1;
      continue;
    }
    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const newPath = tokens[i + 2];
      if (newPath) {
        map.set(newPath, code === 'R' ? 'renamed' : 'added');
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath) {
        const mapped: WorkerDiffFileStat['status'] =
          code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
        map.set(filePath, mapped);
      }
      i += 2;
    }
  }
  return map;
}

function parseTouchedPathsFromNameStatusZ(raw: string): Set<string> {
  const paths = new Set<string>();
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i]?.trim();
    if (!statusToken) {
      i += 1;
      continue;
    }
    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath) paths.add(oldPath);
      if (newPath) paths.add(newPath);
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath) paths.add(filePath);
      i += 2;
    }
  }
  return paths;
}

function parseNumstatZ(
  raw: string,
  statusMap: ReadonlyMap<string, WorkerDiffFileStat['status']>,
): WorkerDiffFileStat[] {
  const files: WorkerDiffFileStat[] = [];
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry) {
      i += 1;
      continue;
    }
    const parts = entry.split('\t');
    if (parts.length < 3) {
      i += 1;
      continue;
    }
    const addRaw = parts[0] ?? '0';
    const delRaw = parts[1] ?? '0';
    const inlinePath = parts.slice(2).join('\t');

    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (inlinePath === '') {
      // Renamed or copied entry: tokens[i + 1] is oldPath, tokens[i + 2] is newPath
      const newPath = tokens[i + 2] ?? tokens[i + 1] ?? '';
      if (newPath) {
        files.push({
          path: newPath,
          status: statusMap.get(newPath) ?? 'renamed',
          additions,
          deletions,
        });
      }
      i += 3;
    } else {
      files.push({
        path: inlinePath,
        status: statusMap.get(inlinePath) ?? 'modified',
        additions,
        deletions,
      });
      i += 1;
    }
  }
  return files;
}

function parsePorcelainStatusZ(raw: string): {
  dirtyPaths: Set<string>;
  hasStagedChanges: boolean;
} {
  const dirtyPaths = new Set<string>();
  let hasStagedChanges = false;
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      i += 1;
      continue;
    }
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const pathPart = token.slice(3);
    if (pathPart) {
      dirtyPaths.add(pathPart);
    }
    if (x !== ' ' && x !== '?') {
      hasStagedChanges = true;
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) {
        dirtyPaths.add(origPath);
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return { dirtyPaths, hasStagedChanges };
}

export class WorktreeSandboxManager {
  readonly worktreeRoot: string;
  readonly scratchRoot: string;
  private readonly verifyTimeoutMs: number;
  private readonly maxVerifySummaryChars: number;

  constructor(options: WorktreeSandboxManagerOptions) {
    const dirs = resolveEffectiveSandboxDirs(options);
    this.worktreeRoot = dirs.worktreeRoot;
    this.scratchRoot = dirs.scratchRoot;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 60_000;
    this.maxVerifySummaryChars = options.maxVerifySummaryChars ?? 1200;
  }

  async isGitRepository(dirPath: string): Promise<boolean> {
    try {
      const stat = await fs.promises.stat(dirPath);
      if (!stat.isDirectory()) {
        return false;
      }
      const res = await this.git(dirPath, ['rev-parse', '--is-inside-work-tree']);
      return res.exitCode === 0 && res.stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async resolveBaseBranch(repoPath: string, preferredDefaultBranch: string): Promise<string> {
    const headCheck = await this.git(repoPath, ['rev-parse', '--verify', 'HEAD']);
    if (headCheck.exitCode !== 0) {
      throw new Error(
        `Git repository at "${repoPath}" has no commits yet; commit at least once before delegating worktree tasks`,
      );
    }

    const preferredCheck = await this.git(repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${preferredDefaultBranch}`,
    ]);
    if (preferredCheck.exitCode === 0) {
      return preferredDefaultBranch;
    }

    const currentBranch = await this.git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branchName = currentBranch.stdout.trim();
    if (currentBranch.exitCode === 0 && branchName && branchName !== 'HEAD') {
      return branchName;
    }

    return 'HEAD';
  }

  /**
   * Allocates an isolated `git worktree` at `${worktreeRoot}/${projectId}-${taskId}`
   * checked out on branch `kimino/${taskId}` without touching any uncommitted dirty
   * or untracked files in `repoPath`.
   */
  async createGitWorktree(input: {
    projectId: string;
    taskId: string;
    repoPath: string;
    defaultBranch: string;
  }): Promise<GitWorktreeAllocation> {
    const resolvedRepoPath = path.resolve(input.repoPath);
    if (!(await this.isGitRepository(resolvedRepoPath))) {
      throw new Error(`Project repository path is not a valid Git repository: ${resolvedRepoPath}`);
    }

    const baseBranch = await this.resolveBaseBranch(resolvedRepoPath, input.defaultBranch);
    const branchName = `kimino/${input.taskId}`;
    const folderName = `${sanitizePathSegment(input.projectId)}-${sanitizePathSegment(input.taskId)}`;
    const worktreePath = path.resolve(this.worktreeRoot, folderName);

    await fs.promises.mkdir(this.worktreeRoot, { recursive: true });
    if (fs.existsSync(worktreePath)) {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
      await this.git(resolvedRepoPath, ['worktree', 'prune']);
    }

    const res = await this.git(resolvedRepoPath, [
      'worktree',
      'add',
      '-B',
      branchName,
      worktreePath,
      baseBranch,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to create git worktree at "${worktreePath}": ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }

    return {
      baseRepoPath: resolvedRepoPath,
      worktreePath,
      branchName,
      baseBranch,
    };
  }

  async createScratchSandbox(taskId: string): Promise<{ worktreePath: string }> {
    const scratchPath = path.resolve(this.scratchRoot, sanitizePathSegment(taskId));
    await fs.promises.mkdir(scratchPath, { recursive: true });
    return { worktreePath: scratchPath };
  }

  async runVerifyCommands(
    cwd: string,
    commands: readonly string[],
    options?: {
      timeoutMs?: number;
      maxSummaryChars?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ checksPassed: boolean; checkOutputs: WorkerVerificationOutput[] }> {
    const timeoutMs = options?.timeoutMs ?? this.verifyTimeoutMs;
    const maxChars = options?.maxSummaryChars ?? this.maxVerifySummaryChars;
    const checkOutputs: WorkerVerificationOutput[] = [];

    for (const command of commands) {
      const trimmed = command.trim();
      if (!trimmed) continue;

      const res = await runProcessCapture('/bin/sh', ['-c', trimmed], {
        cwd,
        timeoutMs,
        signal: options?.signal,
      });
      const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
      const rawSummary = res.timedOut
        ? `[TIMEOUT after ${timeoutMs}ms]\n${combined}`
        : combined || (res.exitCode === 0 ? 'OK' : `Exited with code ${res.exitCode}`);

      checkOutputs.push({
        command: trimmed,
        exitCode: res.exitCode,
        summary: summarizeCommandOutput(rawSummary, maxChars),
      });
    }

    const checksPassed = checkOutputs.every((item) => item.exitCode === 0);
    return { checksPassed, checkOutputs };
  }

  /**
   * Commits any uncommitted edits inside the isolated `worktreePath` onto `worktreeBranch`
   * (never touching `baseRepoPath`!), so diffs, branch preservation, and merges capture
   * 100% of worker modifications.
   */
  async commitWorktreeChangesIfAny(
    worktreePath: string,
    commitMessage: string,
  ): Promise<boolean> {
    if (!fs.existsSync(worktreePath)) {
      return false;
    }
    const statusRes = await this.git(worktreePath, ['status', '--porcelain']);
    if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length === 0) {
      return false;
    }

    const addRes = await this.git(worktreePath, ['add', '-A']);
    if (addRes.exitCode !== 0) {
      throw new Error(`Failed to stage worktree changes: ${addRes.stderr.trim()}`);
    }

    const commitRes = await this.gitWithIdentity(worktreePath, [
      'commit',
      '-m',
      commitMessage,
    ]);
    if (commitRes.exitCode !== 0) {
      // Double-check if nothing remained to commit after gitignore filtering
      const recheck = await this.git(worktreePath, ['status', '--porcelain']);
      if (recheck.stdout.trim().length === 0) {
        return false;
      }
      throw new Error(
        `Failed to commit worktree changes: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
      );
    }
    return true;
  }

  async finalizeAndComputeDiff(input: {
    worktreePath: string;
    baseBranch: string;
    worktreeBranch: string;
    commitMessage: string;
    verifyCommands: readonly string[];
    signal?: AbortSignal;
  }): Promise<WorkerDiffSummary> {
    const { checksPassed, checkOutputs } = await this.runVerifyCommands(
      input.worktreePath,
      input.verifyCommands,
      { signal: input.signal },
    );

    await this.commitWorktreeChangesIfAny(input.worktreePath, input.commitMessage);

    const rangeSpec = `${input.baseBranch}...HEAD`;
    const nameStatusRes = await this.git(input.worktreePath, [
      'diff',
      '--name-status',
      '-z',
      '-M',
      rangeSpec,
    ]);
    const numstatRes = await this.git(input.worktreePath, [
      'diff',
      '--numstat',
      '-z',
      '-M',
      rangeSpec,
    ]);

    const statusMap =
      nameStatusRes.exitCode === 0 ? parseNameStatusZ(nameStatusRes.stdout) : new Map();
    const files =
      numstatRes.exitCode === 0 ? parseNumstatZ(numstatRes.stdout, statusMap) : [];

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const file of files) {
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
    }

    return {
      baseBranch: input.baseBranch,
      worktreeBranch: input.worktreeBranch,
      filesChanged: files.length,
      totalAdditions,
      totalDeletions,
      files,
      checksPassed,
      checkOutputs,
    };
  }

  /**
   * Safely merges `worktreeBranch` back into `baseRepoPath` without clobbering uncommitted
   * dirty files in `baseRepoPath`. If any conflict exists (either overlapping dirty working
   * files or 3-way merge conflict), aborts cleanly without leaving conflict markers in
   * `baseRepoPath` and throws `WorkerMergeConflictError`.
   */
  async mergeWorktreeToBase(input: {
    baseRepoPath: string;
    worktreePath: string;
    baseBranch: string;
    worktreeBranch: string;
    commitMessage: string;
  }): Promise<void> {
    if (fs.existsSync(input.worktreePath)) {
      await this.commitWorktreeChangesIfAny(input.worktreePath, input.commitMessage);
    }

    if (input.baseBranch !== 'HEAD') {
      const currentRes = await this.git(input.baseRepoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const currentBranch = currentRes.stdout.trim();
      if (currentRes.exitCode === 0 && currentBranch !== input.baseBranch) {
        throw new WorkerMergeConflictError(
          `Base repository "${input.baseRepoPath}" is currently checked out on branch "${currentBranch}", expected "${input.baseBranch}"`,
        );
      }
    }

    const diffNamesRes = await this.git(input.baseRepoPath, [
      'diff',
      '--name-status',
      '-z',
      '-M',
      `${input.baseBranch}...${input.worktreeBranch}`,
    ]);
    const touchedByWorker =
      diffNamesRes.exitCode === 0
        ? parseTouchedPathsFromNameStatusZ(diffNamesRes.stdout)
        : new Set<string>();

    const statusRes = await this.git(input.baseRepoPath, [
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
    ]);
    const { dirtyPaths, hasStagedChanges } =
      statusRes.exitCode === 0
        ? parsePorcelainStatusZ(statusRes.stdout)
        : { dirtyPaths: new Set<string>(), hasStagedChanges: false };

    const overlappingDirty: string[] = [];
    for (const filePath of touchedByWorker) {
      if (dirtyPaths.has(filePath)) {
        overlappingDirty.push(filePath);
      }
    }

    if (overlappingDirty.length > 0) {
      throw new WorkerMergeConflictError(
        `Cannot merge branch "${input.worktreeBranch}" into "${input.baseRepoPath}": uncommitted local changes in base repository conflict with worker edits (${overlappingDirty.join(', ')})`,
        overlappingDirty,
      );
    }

    if (touchedByWorker.size > 0) {
      const ffCheck = await this.git(input.baseRepoPath, [
        'merge-base',
        '--is-ancestor',
        input.baseBranch === 'HEAD' ? 'HEAD' : input.baseBranch,
        input.worktreeBranch,
      ]);

      if (ffCheck.exitCode === 0 && !hasStagedChanges) {
        const ffRes = await this.git(input.baseRepoPath, [
          'merge',
          '--ff-only',
          input.worktreeBranch,
        ]);
        if (ffRes.exitCode !== 0) {
          throw new WorkerMergeConflictError(
            `Fast-forward merge failed in "${input.baseRepoPath}": ${ffRes.stderr.trim() || ffRes.stdout.trim()}`,
          );
        }
      } else {
        if (hasStagedChanges) {
          throw new WorkerMergeConflictError(
            `Cannot perform 3-way merge into "${input.baseRepoPath}" while staged index changes exist; commit or unstage changes first`,
          );
        }
        const mergeRes = await this.gitWithIdentity(input.baseRepoPath, [
          'merge',
          '--no-edit',
          input.worktreeBranch,
        ]);
        if (mergeRes.exitCode !== 0) {
          // Ensure baseRepoPath is cleanly restored if MERGE_HEAD was created
          const mergeHeadCheck = await this.git(input.baseRepoPath, [
            'rev-parse',
            '-q',
            '--verify',
            'MERGE_HEAD',
          ]);
          if (mergeHeadCheck.exitCode === 0) {
            await this.git(input.baseRepoPath, ['merge', '--abort']);
          }
          throw new WorkerMergeConflictError(
            `Merge conflict while merging "${input.worktreeBranch}" into "${input.baseRepoPath}": ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
          );
        }
      }
    }

    // Cleanup worktree and temporary branch after clean merge
    await this.removeWorktreeCheckout(input.baseRepoPath, input.worktreePath);
    await this.git(input.baseRepoPath, ['branch', '-D', input.worktreeBranch]);
  }

  /**
   * Commits any pending worktree edits onto `worktreeBranch`, removes the temporary
   * worktree checkout directory, and keeps `worktreeBranch` intact in `baseRepoPath`
   * so the user can inspect or check out `kimino/${taskId}` in their IDE.
   */
  async keepBranchAndCleanupWorktree(input: {
    baseRepoPath: string | null;
    worktreePath: string;
    worktreeBranch: string | null;
    commitMessage: string;
  }): Promise<void> {
    if (!input.baseRepoPath || !input.worktreeBranch) {
      return;
    }
    if (fs.existsSync(input.worktreePath)) {
      await this.commitWorktreeChangesIfAny(input.worktreePath, input.commitMessage);
    }
    await this.removeWorktreeCheckout(input.baseRepoPath, input.worktreePath);
  }

  /**
   * Force-removes the isolated `git worktree` (or `scratch` directory) and deletes
   * the temporary `kimino/${taskId}` branch without affecting `baseRepoPath`.
   */
  async discardSandbox(input: {
    baseRepoPath: string | null;
    worktreePath: string;
    worktreeBranch: string | null;
  }): Promise<void> {
    if (input.baseRepoPath) {
      await this.removeWorktreeCheckout(input.baseRepoPath, input.worktreePath);
      if (input.worktreeBranch) {
        await this.git(input.baseRepoPath, ['branch', '-D', input.worktreeBranch]);
      }
    } else if (fs.existsSync(input.worktreePath)) {
      await fs.promises.rm(input.worktreePath, { recursive: true, force: true });
    }
  }

  private async removeWorktreeCheckout(
    baseRepoPath: string,
    worktreePath: string,
  ): Promise<void> {
    if (fs.existsSync(baseRepoPath)) {
      await this.git(baseRepoPath, ['worktree', 'remove', '--force', worktreePath]);
      await this.git(baseRepoPath, ['worktree', 'prune']);
    }
    if (fs.existsSync(worktreePath)) {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
      if (fs.existsSync(baseRepoPath)) {
        await this.git(baseRepoPath, ['worktree', 'prune']);
      }
    }
  }

  private git(cwd: string, args: readonly string[]) {
    return runProcessCapture('git', args, { cwd });
  }

  private gitWithIdentity(cwd: string, args: readonly string[]) {
    return runProcessCapture('git', [...GIT_FALLBACK_IDENTITY_ARGS, ...args], { cwd });
  }
}
