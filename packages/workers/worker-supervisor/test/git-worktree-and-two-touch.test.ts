import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequiredError,
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type ProactiveNotificationCandidate,
  type WorkerDriverContract,
  type WorkerProgressEvent,
} from '@kimino/core';
import { ButlerToolset } from '../../../soul/dist/butler-tools.js';
import {
  KIMINO_STORAGE_SERVICE_TOKEN,
  WorkerMergeConflictError,
  WorkerSupervisorPlugin,
  type WorkerStorageServiceLike,
} from '../src/index.js';

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test Author',
      '-c',
      'user.email=test@kimino.local',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
}

function initDirtyGitRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'notes'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);

  fs.writeFileSync(
    path.join(repoDir, 'src/math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'src/obsolete.ts'), 'export const OLD = true;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'notes/dirty.txt'), 'committed-baseline\n', 'utf8');

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'Initial commit']);

  // Leave uncommitted dirty modification + untracked file in base repo!
  fs.writeFileSync(
    path.join(repoDir, 'notes/dirty.txt'),
    'UNCOMMITTED_USER_WIP_DO_NOT_TOUCH\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'notes/untracked-draft.md'),
    '# Local draft\nKeep safe!\n',
    'utf8',
  );
}

async function flushAsyncLinkage(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
}

describe('Real Git worktree isolation, physical merge gate, Two-Touch state machine & lifecycle', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('isolates edits in git worktree without polluting dirty base repo, blocks unauthorized merges, and cleanly merges after ApprovalTicket verification', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-worktree-e2e-'));
    tempDirs.push(tmpRoot);

    const repoDir = path.join(tmpRoot, 'demo-repo');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    initDirtyGitRepo(repoDir);

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir,
        },
        workers: {
          projects: [
            {
              id: 'demo',
              name: 'Demo TypeScript Repo',
              repoPath: repoDir,
              defaultBranch: 'main',
              preferredDriver: 'codex',
              policy: 'two_touch',
              verifyCommands: [
                'test -f src/multiply.ts && grep -q "multiply" src/multiply.ts',
                'node -e "console.log(\'VERIFY_OK \' + \'x\'.repeat(1600))"',
              ],
            },
          ],
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();

    const progressEvents: WorkerProgressEvent[] = [];
    const proactiveCandidates: ProactiveNotificationCandidate[] = [];
    host.ctx.on('kimino/worker-progress', (ev) => progressEvents.push(ev));
    host.ctx.on('kimino/proactive-candidate', (c) => proactiveCandidates.push(c));

    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      let planCalls = 0;
      const driver: WorkerDriverContract = {
        driverId: 'codex',
        async isAvailable() {
          return true;
        },
        async runPlan(input, onEvent) {
          planCalls += 1;
          onEvent({
            type: 'thought_delta',
            taskId: input.taskId,
            driver: 'codex',
            delta: 'Scanning repository in read-only mode...',
            timestamp: new Date().toISOString(),
          });
          // Verify planning runs inside the isolated worktree (without base repo's dirty edits!)
          expect(input.cwd).toContain(path.join(runtimeDir, 'worktrees', `demo-${input.taskId}`));
          expect(fs.readFileSync(path.join(input.cwd, 'notes/dirty.txt'), 'utf8')).toBe(
            'committed-baseline\n',
          );
          expect(fs.existsSync(path.join(input.cwd, 'notes/untracked-draft.md'))).toBe(false);

          return {
            remoteSessionId: `cdx_plan_${planCalls}`,
            planSummary:
              planCalls === 1
                ? '1. Add src/multiply.ts\n2. Update src/math.ts\n3. Remove src/obsolete.ts'
                : 'Revised plan with edge-case comments included',
          };
        },
        async runExecute(input, onEvent) {
          // Ask a question on first execute pass to exercise awaiting_user_input!
          onEvent({
            type: 'question_asked',
            taskId: input.taskId,
            driver: 'codex',
            question: 'Should multiply support variadic arguments or binary (a, b)?',
            options: ['Binary (a, b)', 'Variadic (...nums)'],
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: input.remoteSessionId ?? 'cdx_exec_1',
            summary: 'Paused waiting for signature clarification',
          };
        },
        async resumeWithInput(input, onEvent) {
          onEvent({
            type: 'tool_activity',
            taskId: input.taskId,
            driver: 'codex',
            toolName: 'file_change',
            summary: 'Writing src/multiply.ts and updating src/math.ts',
            timestamp: new Date().toISOString(),
          });

          fs.writeFileSync(
            path.join(input.cwd, 'src/multiply.ts'),
            `// Answer: ${input.userInput}\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n`,
            'utf8',
          );
          fs.writeFileSync(
            path.join(input.cwd, 'src/math.ts'),
            'export function add(a: number, b: number): number {\n  return a + b;\n}\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n',
            'utf8',
          );
          fs.rmSync(path.join(input.cwd, 'src/obsolete.ts'));

          return {
            remoteSessionId: input.remoteSessionId ?? 'cdx_exec_1',
            summary: 'Implemented multiply, sub, and removed obsolete.ts',
          };
        },
        async abort() {
          // no-op
        },
      };

      workers.registerDriver(driver);

      // Also verify ButlerToolset compatibility (`packages/soul/src/butler-tools.ts`)
      const butlerTools = new ButlerToolset(host.ctx);
      const listProjectsRes = (await butlerTools.execute(
        { id: 'tc1', name: 'worker_list_projects', arguments: {} },
        { channel: 'feishu', senderId: 'user_1', chatId: 'chat_1' },
      )) as { ok: boolean; projects: Array<{ id: string }> };
      expect(listProjectsRes.ok).toBe(true);
      expect(listProjectsRes.projects[0]?.id).toBe('demo');

      // Step 1: Delegate Two-Touch task -> enters planning -> awaiting_plan_approval
      const planned = await workers.delegateTask({
        projectId: 'demo',
        title: 'Add multiply helper',
        instruction: 'Add multiply.ts, sub in math.ts, delete obsolete.ts',
        requestedByChannel: 'feishu',
        requestedBySenderId: 'user_1',
      });

      expect(planned.state).toBe('awaiting_plan_approval');
      expect(planned.driver).toBe('codex');
      expect(planned.branchName).toBe(`kimino/${planned.id}`);
      expect(planned.worktreePath).toBe(path.join(runtimeDir, 'worktrees', `demo-${planned.id}`));
      expect(planned.pendingApprovalToken).toMatch(/^apr_/);
      expect(progressEvents.some((e) => e.type === 'plan_ready')).toBe(true);
      expect(proactiveCandidates.some((c) => c.category === 'worker')).toBe(true);

      // Step 2: Request plan revision -> re-enters planning -> fresh plan_ready ticket
      const revised = await workers.submitPlanDecision({
        taskId: planned.id,
        decision: 'revise',
        feedback: 'Add JSDoc / comments',
      });
      expect(planCalls).toBe(2);
      expect(revised.state).toBe('awaiting_plan_approval');
      expect(revised.planSummary).toContain('Revised plan');
      expect(revised.pendingApprovalToken).not.toBe(planned.pendingApprovalToken);

      // Step 3: Approve plan -> runs execute -> pauses on question_asked (`awaiting_user_input`)
      const pausedOnQuestion = await workers.submitPlanDecision({
        taskId: revised.id,
        decision: 'approve',
        approvalToken: revised.pendingApprovalToken!,
      });
      expect(pausedOnQuestion.state).toBe('awaiting_user_input');
      expect(pausedOnQuestion.pendingQuestion).toContain('variadic');

      // Base repo still has ONLY its original files + untouched dirty edits!
      expect(fs.existsSync(path.join(repoDir, 'src/multiply.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(repoDir, 'notes/dirty.txt'), 'utf8')).toBe(
        'UNCOMMITTED_USER_WIP_DO_NOT_TOUCH\n',
      );

      // Step 4: Reply to worker question -> resumes execution, runs verifyCommands, computes diffSummary -> awaiting_merge
      const readyToMerge = await workers.replyToWorker({
        taskId: revised.id,
        message: 'Binary (a, b)',
      });
      expect(readyToMerge.state).toBe('awaiting_merge');
      expect(readyToMerge.diffSummary).not.toBeNull();
      expect(readyToMerge.diffSummary?.checksPassed).toBe(true);
      expect(readyToMerge.diffSummary?.checkOutputs).toHaveLength(2);
      expect(readyToMerge.diffSummary?.checkOutputs[1]?.summary).toContain('[truncated]');
      expect(readyToMerge.diffSummary?.filesChanged).toBe(3);
      expect(readyToMerge.diffSummary?.totalAdditions).toBeGreaterThanOrEqual(7);
      expect(readyToMerge.diffSummary?.totalDeletions).toBe(1);

      const mergeToken = readyToMerge.pendingApprovalToken!;
      expect(mergeToken).toMatch(/^apr_/);

      // Step 5: PHYSICAL SECURITY GATE — unauthorized mergeWorktree calls MUST be blocked!
      await expect(
        workers.mergeWorktree({ taskId: readyToMerge.id, approvalToken: 'apr_forged_token' }),
      ).rejects.toThrow(ApprovalRequiredError);

      // Unapproved (still pending) real merge ticket MUST be blocked!
      await expect(
        workers.mergeWorktree({ taskId: readyToMerge.id, approvalToken: mergeToken }),
      ).rejects.toThrow(ApprovalRequiredError);

      // Approved ticket with WRONG actionType (`worker_plan`) MUST be blocked!
      const wrongActionTicket = host.approval.createTicket({
        actionType: 'worker_plan',
        summary: 'Wrong action ticket',
        payload: { taskId: readyToMerge.id },
      });
      host.approval.resolveByCallback({
        token: wrongActionTicket.token,
        decision: 'approve',
        channel: 'feishu',
        senderId: 'user_1',
      });
      await expect(
        workers.mergeWorktree({
          taskId: readyToMerge.id,
          approvalToken: wrongActionTicket.token,
        }),
      ).rejects.toThrow(ApprovalRequiredError);

      // Approved `worker_merge` ticket with unbound empty payload (`{}`) MUST be blocked!
      const unboundMergeTicket = host.approval.createTicket({
        actionType: 'worker_merge',
        summary: 'Unbound worker_merge ticket',
        payload: {},
      });
      host.approval.resolveByCallback({
        token: unboundMergeTicket.token,
        selectedOptionKey: 'merge',
        channel: 'feishu',
        senderId: 'user_1',
      });
      await expect(
        workers.mergeWorktree({
          taskId: readyToMerge.id,
          approvalToken: unboundMergeTicket.token,
        }),
      ).rejects.toMatchObject({
        name: 'ApprovalRequiredError',
        code: 'ACTION_MISMATCH',
      });

      // Approved `worker_merge` ticket resolved with `keep_branch` (do NOT merge!) MUST be blocked from merging!
      const keepOnlyTicket = host.approval.createTicket({
        actionType: 'worker_merge',
        summary: 'Keep branch only ticket',
        payload: { taskId: readyToMerge.id },
      });
      host.approval.resolveByCallback({
        token: keepOnlyTicket.token,
        selectedOptionKey: 'keep_branch',
        channel: 'feishu',
        senderId: 'user_1',
      });
      await expect(
        workers.mergeWorktree({
          taskId: readyToMerge.id,
          approvalToken: keepOnlyTicket.token,
        }),
      ).rejects.toMatchObject({
        name: 'ApprovalRequiredError',
        code: 'ACTION_MISMATCH',
      });

      // Confirm base repo was still NOT touched after all 5 blocked merge attempts
      expect(fs.existsSync(path.join(repoDir, 'src/multiply.ts'))).toBe(false);

      // Step 6: Authenticate & approve the `worker_merge` ticket, then merge!
      host.approval.resolveByCallback({
        token: mergeToken,
        selectedOptionKey: 'merge',
        channel: 'feishu',
        senderId: 'user_1',
      });

      const merged = await workers.mergeWorktree({
        taskId: readyToMerge.id,
        approvalToken: mergeToken,
      });

      expect(merged.state).toBe('completed');
      expect(merged.pendingApprovalToken).toBeNull();

      // Replay of consumed merge ticket MUST be physically rejected
      await expect(
        workers.mergeWorktree({ taskId: readyToMerge.id, approvalToken: mergeToken }),
      ).rejects.toThrow(ApprovalRequiredError);

      // Verify base repo received worker changes AND preserved dirty + untracked local files untouched!
      expect(fs.existsSync(path.join(repoDir, 'src/multiply.ts'))).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, 'src/multiply.ts'), 'utf8')).toContain(
        'Binary (a, b)',
      );
      expect(fs.existsSync(path.join(repoDir, 'src/obsolete.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(repoDir, 'notes/dirty.txt'), 'utf8')).toBe(
        'UNCOMMITTED_USER_WIP_DO_NOT_TOUCH\n',
      );
      expect(fs.readFileSync(path.join(repoDir, 'notes/untracked-draft.md'), 'utf8')).toContain(
        'Keep safe!',
      );

      // Worktree folder & temporary branch were cleaned up
      expect(fs.existsSync(readyToMerge.worktreePath)).toBe(false);
      const branchesAfterMerge = git(repoDir, ['branch', '--list', `kimino/${readyToMerge.id}`]);
      expect(branchesAfterMerge.trim()).toBe('');
    } finally {
      await host.stop();
    }
  });

  it('protects dirty base repo when worker edits conflict with uncommitted dirty files, and supports discardWorktree & keepWorktreeBranch', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-worktree-conflict-'));
    tempDirs.push(tmpRoot);

    const repoDir = path.join(tmpRoot, 'conflict-repo');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    initDirtyGitRepo(repoDir);

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir,
        },
        workers: {
          projects: [
            {
              id: 'conflict-proj',
              name: 'Conflict Test Repo',
              repoPath: repoDir,
              defaultBranch: 'main',
              preferredDriver: 'agy',
              policy: 'direct_edit',
              verifyCommands: [],
            },
          ],
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      let modifyDirtyFile = true;
      workers.registerDriver({
        driverId: 'agy',
        async isAvailable() {
          return true;
        },
        async runPlan() {
          return { planSummary: 'unused in direct_edit' };
        },
        async runExecute(input) {
          if (modifyDirtyFile) {
            // Edit the exact file (`notes/dirty.txt`) that has uncommitted edits in baseRepoPath!
            fs.writeFileSync(
              path.join(input.cwd, 'notes/dirty.txt'),
              'WORKER_CONFLICTING_EDIT\n',
              'utf8',
            );
          } else {
            fs.writeFileSync(path.join(input.cwd, 'src/safe-keep.ts'), 'export const KEEP = 1;\n');
          }
          return { summary: 'Done' };
        },
        async resumeWithInput() {
          return { summary: 'Resumed' };
        },
        async abort() {},
      });

      // Task 1: Conflicting edit with dirty file in baseRepoPath
      const conflictTask = await workers.delegateTask({
        projectId: 'conflict-proj',
        title: 'Touch dirty file',
        instruction: 'Edit notes/dirty.txt',
      });
      expect(conflictTask.state).toBe('awaiting_merge');

      host.approval.resolveByCallback({
        token: conflictTask.pendingApprovalToken!,
        selectedOptionKey: 'merge',
        channel: 'cli',
        senderId: 'u1',
      });

      await expect(
        workers.mergeWorktree({
          taskId: conflictTask.id,
          approvalToken: conflictTask.pendingApprovalToken!,
        }),
      ).rejects.toThrow(WorkerMergeConflictError);

      // Verify base repo's dirty file was NOT overwritten or polluted with conflict markers!
      expect(fs.readFileSync(path.join(repoDir, 'notes/dirty.txt'), 'utf8')).toBe(
        'UNCOMMITTED_USER_WIP_DO_NOT_TOUCH\n',
      );

      // Now discardWorktree -> removes worktree folder and deletes kimino/<id> branch
      const discarded = await workers.discardWorktree(conflictTask.id);
      expect(discarded.state).toBe('cancelled');
      expect(fs.existsSync(conflictTask.worktreePath)).toBe(false);
      expect(git(repoDir, ['branch', '--list', conflictTask.branchName!]).trim()).toBe('');

      // Task 2: keepWorktreeBranch -> removes worktree checkout dir while preserving branch in baseRepoPath
      modifyDirtyFile = false;
      const keepTask = await workers.delegateTask({
        projectId: 'conflict-proj',
        title: 'Keep branch feature',
        instruction: 'Add safe-keep.ts',
      });
      expect(keepTask.state).toBe('awaiting_merge');

      const kept = await workers.keepWorktreeBranch(keepTask.id);
      expect(kept.state).toBe('completed');
      expect(fs.existsSync(keepTask.worktreePath)).toBe(false);
      expect(git(repoDir, ['branch', '--list', keepTask.branchName!]).trim()).toContain(
        keepTask.branchName!,
      );
    } finally {
      await host.stop();
    }
  });

  it('auto-drives Two-Touch state transitions via kimino/approval-resolved events, persists to SQLite kimino.storage, and aborts cleanly on plugin unload', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-linkage-sqlite-'));
    tempDirs.push(tmpRoot);

    const repoDir = path.join(tmpRoot, 'auto-repo');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    initDirtyGitRepo(repoDir);

    // Set up a real SQLite database matching `SqliteStore` `worker_tasks` schema
    const sqliteDb = new Database(':memory:');
    sqliteDb.exec(`
      CREATE TABLE worker_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        driver TEXT NOT NULL,
        state TEXT NOT NULL,
        policy TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        base_repo_path TEXT,
        worktree_path TEXT NOT NULL,
        branch_name TEXT,
        remote_session_id TEXT,
        plan_summary TEXT,
        diff_summary TEXT,
        pending_approval_token TEXT,
        pending_question TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const storageService: WorkerStorageServiceLike = {
      get isOpen() {
        return sqliteDb.open;
      },
      db: sqliteDb,
    };

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir,
        },
        workers: {
          projects: [
            {
              id: 'auto-proj',
              name: 'Auto Linkage Repo',
              repoPath: repoDir,
              defaultBranch: 'main',
              preferredDriver: 'cc',
              policy: 'two_touch',
              verifyCommands: [],
            },
          ],
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    host.ctx.provide(KIMINO_STORAGE_SERVICE_TOKEN, storageService);

    try {
      const supHandle = await host.registerPlugin(WorkerSupervisorPlugin);
      expect(supHandle).not.toBeNull();
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      const abortedTaskIds: string[] = [];
      let hangNextPlan = false;
      let notifyPlanEntered: (() => void) | undefined;
      const planEnteredPromise = new Promise<void>((resolve) => {
        notifyPlanEntered = resolve;
      });

      workers.registerDriver({
        driverId: 'cc',
        async isAvailable() {
          return true;
        },
        async runPlan(input) {
          if (hangNextPlan) {
            notifyPlanEntered?.();
            await new Promise<void>((resolve) => {
              const check = setInterval(() => {
                if (abortedTaskIds.includes(input.taskId)) {
                  clearInterval(check);
                  resolve();
                }
              }, 10);
            });
          }
          return {
            remoteSessionId: `cc_${input.taskId}`,
            planSummary: 'Auto-linked plan',
          };
        },
        async runExecute(input, onEvent) {
          onEvent({
            type: 'high_risk_approval_needed',
            taskId: input.taskId,
            driver: 'cc',
            operationSummary: 'Access external staging config',
            approvalToken: '',
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: `cc_${input.taskId}`,
            summary: 'Paused on high-risk operation',
          };
        },
        async resumeWithInput(input) {
          fs.writeFileSync(
            path.join(input.cwd, 'src/auto-linked.ts'),
            'export const AUTO_LINKED = true;\n',
            'utf8',
          );
          return {
            remoteSessionId: `cc_${input.taskId}`,
            summary: 'Finished after high-risk approval',
          };
        },
        async abort(taskId) {
          abortedTaskIds.push(taskId);
        },
      });

      // 1. Delegate -> awaiting_plan_approval
      const task = await workers.delegateTask({
        projectId: 'auto-proj',
        title: 'Auto linkage test',
        instruction: 'Create auto-linked.ts',
        requestedByChannel: 'weixin-official',
        requestedBySenderId: 'wx_user_1',
      });
      expect(task.state).toBe('awaiting_plan_approval');

      // 2. User replies numeric '1' (Approve plan) on WeChat -> triggers 'kimino/approval-resolved' -> auto-runs execute -> pauses at high_risk_approval_needed!
      host.approval.resolveByNumericReply({
        channel: 'weixin-official',
        senderId: 'wx_user_1',
        code: '1',
      });
      await flushAsyncLinkage();

      const afterPlanApprove = await workers.getTask(task.id);
      expect(afterPlanApprove?.state).toBe('awaiting_user_input');
      expect(afterPlanApprove?.pendingQuestion).toContain('Access external staging config');

      // 3. User replies numeric '1' (Approve high-risk op) -> auto-resumes -> finishes & enters awaiting_merge!
      host.approval.resolveByNumericReply({
        channel: 'weixin-official',
        senderId: 'wx_user_1',
        code: '1',
      });
      await flushAsyncLinkage();

      const afterHighRiskApprove = await workers.getTask(task.id);
      expect(afterHighRiskApprove?.state).toBe('awaiting_merge');
      expect(afterHighRiskApprove?.diffSummary?.filesChanged).toBe(1);

      // 4. User replies numeric '1' (Merge to base branch) -> auto-consumes worker_merge ticket & merges into baseRepoPath!
      host.approval.resolveByNumericReply({
        channel: 'weixin-official',
        senderId: 'wx_user_1',
        code: '1',
      });
      await flushAsyncLinkage();

      const completed = await workers.getTask(task.id);
      expect(completed?.state).toBe('completed');
      expect(fs.existsSync(path.join(repoDir, 'src/auto-linked.ts'))).toBe(true);

      // Verify SQLite `worker_tasks` row persisted every state update accurately
      const dbRow = sqliteDb
        .prepare('SELECT state, driver, diff_summary FROM worker_tasks WHERE id = ?')
        .get(task.id) as { state: string; driver: string; diff_summary: string } | undefined;
      expect(dbRow?.state).toBe('completed');
      expect(dbRow?.driver).toBe('cc');
      expect(JSON.parse(dbRow!.diff_summary).filesChanged).toBe(1);

      // 5. Verify unloading WorkerSupervisorPlugin aborts in-flight tasks with zero leaks
      hangNextPlan = true;
      const inFlightPromise = workers.delegateTask({
        projectId: 'auto-proj',
        title: 'In-flight task during unload',
        instruction: 'Long scan',
      });
      await planEnteredPromise;

      await supHandle!.dispose();
      expect(abortedTaskIds.length).toBe(1);
      expect(host.ctx.get(KIMINO_SERVICES.WORKERS)).toBeUndefined();
      await inFlightPromise.catch(() => undefined);
    } finally {
      await host.stop();
      sqliteDb.close();
    }
  });
});
