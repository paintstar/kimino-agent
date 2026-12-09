import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type WorkerProgressEvent,
} from '@kimino/core';
import { WorkerSupervisorPlugin } from '@kimino/worker-supervisor';
import {
  CcWorkerDriver,
  CcWorkerDriverPlugin,
  evaluateCcToolPermission,
} from '../src/index.js';

describe('@kimino/worker-driver-cc (Claude Agent SDK canUseTool, CLI stream-json fallback, Cordis lifecycle)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('probes local claude binary availability accurately', async () => {
    const realDriver = new CcWorkerDriver({ command: 'claude' });
    expect(await realDriver.isAvailable()).toBe(true);

    const missingDriver = new CcWorkerDriver({
      command: 'nonexistent-claude-binary-xyz-999',
    });
    expect(await missingDriver.isAvailable()).toBe(false);
  });

  it('enforces worktree sandbox boundaries, read-only plan mode, and destructive command checks in evaluateCcToolPermission', () => {
    const worktree = '/tmp/kimino/worktrees/proj-task1';

    // Plan mode denies mutations
    expect(
      evaluateCcToolPermission(
        'Write',
        { file_path: `${worktree}/src/a.ts`, content: 'x' },
        { cwd: worktree, mode: 'plan' },
      ).kind,
    ).toBe('deny');

    // Execute mode allows in-worktree edits
    expect(
      evaluateCcToolPermission(
        'Write',
        { file_path: `${worktree}/src/a.ts`, content: 'x' },
        { cwd: worktree, mode: 'execute' },
      ).kind,
    ).toBe('allow');

    // Out-of-worktree file access triggers high_risk
    const outOfTree = evaluateCcToolPermission(
      'Write',
      { file_path: '/etc/hosts', content: 'x' },
      { cwd: worktree, mode: 'execute' },
    );
    expect(outOfTree.kind).toBe('high_risk');

    // SOUL.md write lock defense even inside paths
    const soulAccess = evaluateCcToolPermission(
      'Edit',
      { file_path: '~/kimino-vault/soul/SOUL.md' },
      { cwd: worktree, mode: 'execute' },
    );
    expect(soulAccess.kind).toBe('high_risk');

    // Destructive git push --force triggers high_risk until explicitly approved
    const forcePush = evaluateCcToolPermission(
      'Bash',
      { command: 'git push --force origin main' },
      { cwd: worktree, mode: 'execute' },
    );
    expect(forcePush.kind).toBe('high_risk');
    if (forcePush.kind === 'high_risk') {
      const afterApproval = evaluateCcToolPermission(
        'Bash',
        { command: 'git push --force origin main' },
        {
          cwd: worktree,
          mode: 'execute',
          approvedOperations: new Set([forcePush.operationSummary]),
        },
      );
      expect(afterApproval.kind).toBe('allow');
    }
  });

  it('integrates @anthropic-ai/claude-agent-sdk query stream with canUseTool high-risk suspension and session resume', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-cc-sdk-'));
    tempDirs.push(tmpRoot);

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir: path.join(tmpRoot, 'runtime'),
        },
      },
    });

    const recordedOptions: Array<{
      cwd?: string;
      permissionMode?: string;
      resume?: string;
    }> = [];
    let callNumber = 0;

    const host = new KiminoHost({ config });
    await host.start();
    const events: WorkerProgressEvent[] = [];
    host.ctx.on('kimino/worker-progress', (ev) => events.push(ev));

    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const ccHandle = await host.registerPlugin(CcWorkerDriverPlugin, {
        useSdk: true,
        binaryChecker: async () => true,
        sdkQueryRunner: async function* ({ options }) {
          callNumber += 1;
          recordedOptions.push({
            cwd: options?.cwd,
            permissionMode: options?.permissionMode,
            resume: options?.resume,
          });

          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'cc_sdk_sess_42',
            cwd: options?.cwd,
          };

          if (callNumber === 1) {
            // Planning turn: verify Write is blocked by canUseTool in plan mode!
            const writePerm = await options!.canUseTool!(
              'Write',
              { file_path: `${options?.cwd}/src/new.ts` },
              { signal: options!.abortController!.signal, toolUseID: 'tu_1' },
            );
            expect(writePerm.behavior).toBe('deny');

            yield {
              type: 'assistant',
              session_id: 'cc_sdk_sess_42',
              message: {
                content: [
                  { type: 'thinking', thinking: 'Mapping cross-file module boundaries...' },
                  { type: 'text', text: '1. Split router.ts\n2. Update exports' },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: '1. Split router.ts\n2. Update exports',
            };
            return;
          }

          if (callNumber === 2) {
            // Execute turn 1: safe in-worktree Write succeeds, then high-risk `git push --force` interrupts!
            const safePerm = await options!.canUseTool!(
              'Write',
              { file_path: `${options?.cwd}/src/router.ts`, content: 'export const ok = 1;' },
              { signal: options!.abortController!.signal, toolUseID: 'tu_2' },
            );
            expect(safePerm.behavior).toBe('allow');

            const riskyPerm = await options!.canUseTool!(
              'Bash',
              { command: 'git push --force origin feature-branch' },
              { signal: options!.abortController!.signal, toolUseID: 'tu_3' },
            );
            expect(riskyPerm.behavior).toBe('deny');
            if (riskyPerm.behavior === 'deny') {
              expect(riskyPerm.interrupt).toBe(true);
            }

            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              result: 'Interrupted by permission hook',
            };
            return;
          }

          // Call 3 (`resumeWithInput` after user approval): `git push --force` is now allowed!
          const approvedPerm = await options!.canUseTool!(
            'Bash',
            { command: 'git push --force origin feature-branch' },
            { signal: options!.abortController!.signal, toolUseID: 'tu_4' },
          );
          expect(approvedPerm.behavior).toBe('allow');

          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'Refactoring and approved command completed cleanly',
          };
        },
      });
      expect(ccHandle).not.toBeNull();

      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      // 1. Plan turn
      const planned = await workers.delegateTask({
        driver: 'cc',
        title: 'Router refactor',
        instruction: 'Split router module',
        adHocScratch: true,
        policy: 'two_touch',
      });
      expect(planned.state).toBe('awaiting_plan_approval');
      expect(planned.remoteSessionId).toBe('cc_sdk_sess_42');
      expect(recordedOptions[0]?.permissionMode).toBe('plan');
      expect(recordedOptions[0]?.cwd).toBe(planned.worktreePath);

      // 2. Execute turn -> interrupted by canUseTool on `git push --force` -> awaiting_user_input
      const paused = await workers.submitPlanDecision({
        taskId: planned.id,
        decision: 'approve',
      });
      expect(paused.state).toBe('awaiting_user_input');
      expect(paused.pendingQuestion).toContain('git push --force');
      expect(recordedOptions[1]?.permissionMode).toBe('acceptEdits');
      expect(recordedOptions[1]?.resume).toBe('cc_sdk_sess_42');
      expect(events.some((e) => e.type === 'high_risk_approval_needed')).toBe(true);

      // 3. Approve high-risk operation -> resumes session `cc_sdk_sess_42` with approved operation unlocked!
      const completed = await workers.replyToWorker({
        taskId: planned.id,
        decision: 'approve',
        approvalToken: paused.pendingApprovalToken!,
      });
      expect(completed.state).toBe('completed');
      expect(recordedOptions[2]?.resume).toBe('cc_sdk_sess_42');

      await ccHandle!.dispose();
    } finally {
      await host.stop();
    }
  });

  it('supports claude -p --input-format stream-json --output-format stream-json CLI fallback channel', async () => {
    const cliCalls: Array<{ args: readonly string[]; cwd: string; stdin: string }> = [];

    const driver = new CcWorkerDriver({
      command: 'claude',
      useSdk: false,
      binaryChecker: async () => true,
      cliProcessRunner: async (req) => {
        cliCalls.push({ args: req.args, cwd: req.cwd, stdin: req.stdinPayload });
        req.onStdoutLine(
          JSON.stringify({
            type: 'system',
            subtype: 'init',
            session_id: 'cc_cli_sess_88',
          }),
        );
        req.onStdoutLine(
          JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', name: 'Read', input: { file_path: 'src/index.ts' } },
                { type: 'text', text: 'CLI fallback execution summary' },
              ],
            },
          }),
        );
        req.onStdoutLine(
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'CLI fallback execution summary',
          }),
        );
        return { exitCode: 0, stderr: '' };
      },
    });

    const events: WorkerProgressEvent[] = [];
    const out = await driver.resumeWithInput(
      {
        taskId: 't_cc_cli',
        cwd: '/tmp/wt-cc',
        instruction: 'Refactor index',
        remoteSessionId: 'cc_cli_sess_88',
        userInput: 'Proceed with edits',
      },
      (ev) => events.push(ev),
    );

    expect(cliCalls[0]?.args).toEqual([
      '-p',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'acceptEdits',
      '--resume',
      'cc_cli_sess_88',
    ]);
    expect(out.remoteSessionId).toBe('cc_cli_sess_88');
    expect(out.summary).toBe('CLI fallback execution summary');
    expect(events.some((e) => e.type === 'tool_activity' && e.toolName === 'Read')).toBe(true);

    await driver.dispose();
  });
});
