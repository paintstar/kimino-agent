import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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
import {
  KIMINO_STORAGE_SERVICE_TOKEN,
  WorkerSupervisorPlugin,
  WorkerSupervisorService,
  isAsyncCapableWorkerBridge,
  type WorkerStorageServiceLike,
} from '../src/index.js';

function createSqliteStorage(): {
  sqliteDb: Database.Database;
  storageService: WorkerStorageServiceLike;
} {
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

  return { sqliteDb, storageService };
}

describe('P0-5 Fail-Closed high-risk gate & P2-2 non-blocking async task progression', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('P0-5 (1): fails closed when replyToWorker is called with decision=undefined on worker_high_risk, rejecting the pending ticket and instructing driver DENIED', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-p0-5-deny-'));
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

    const host = new KiminoHost({ config });
    await host.start();
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      const resumedInputs: string[] = [];
      let emitHighRiskCount = 0;

      const driver: WorkerDriverContract = {
        driverId: 'codex',
        async isAvailable() {
          return true;
        },
        async runPlan() {
          return { remoteSessionId: 'cdx_hr_1', planSummary: 'Plan' };
        },
        async runExecute(input, onEvent) {
          emitHighRiskCount += 1;
          onEvent({
            type: 'high_risk_approval_needed',
            taskId: input.taskId,
            driver: 'codex',
            operationSummary: 'Execute DROP TABLE users on local database',
            approvalToken: '',
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: 'cdx_hr_1',
            summary: 'Suspended waiting for high-risk authorization',
          };
        },
        async resumeWithInput(input, onEvent) {
          resumedInputs.push(input.userInput);
          if (resumedInputs.length === 1) {
            // Trigger a second high-risk request to also test undefined decision WITH pending approvalToken attached
            emitHighRiskCount += 1;
            onEvent({
              type: 'high_risk_approval_needed',
              taskId: input.taskId,
              driver: 'codex',
              operationSummary: 'Execute rm -rf /tmp/shared-cache outside sandbox',
              approvalToken: '',
              timestamp: new Date().toISOString(),
            });
            return {
              remoteSessionId: 'cdx_hr_1',
              summary: 'Suspended on second high-risk request',
            };
          }
          return {
            remoteSessionId: 'cdx_hr_1',
            summary: 'Completed safely using non-destructive migration',
          };
        },
        async abort() {},
      };

      workers.registerDriver(driver);

      const paused1 = await workers.delegateTask({
        driver: 'codex',
        title: 'Database schema update',
        instruction: 'Migrate legacy users schema',
        adHocScratch: true,
        requestedByChannel: 'feishu',
        requestedBySenderId: 'user_alpha',
      });

      expect(paused1.state).toBe('awaiting_user_input');
      const token1 = paused1.pendingApprovalToken!;
      expect(token1).toMatch(/^apr_/);
      expect(host.approval.getTicket(token1)?.status).toBe('pending');
      expect(host.approval.getTicket(token1)?.actionType).toBe('worker_high_risk');

      // Case A: User sends plain text message (`decision` is `undefined`, no `approvalToken`)
      const paused2 = await workers.replyToWorker({
        taskId: paused1.id,
        message: '不要删库，换个办法',
      });

      // Ticket 1 MUST be rejected (NEVER approved or consumed!)
      const resolvedTicket1 = host.approval.getTicket(token1)!;
      expect(resolvedTicket1.status).toBe('rejected');
      expect(resolvedTicket1.selectedOptionKey).toBe('revise');
      expect(() =>
        host.approval.consumeApprovedTicket(token1, 'worker_high_risk'),
      ).toThrow(ApprovalRequiredError);

      // Driver MUST receive explicit DENIED instruction with user feedback
      expect(resumedInputs).toHaveLength(1);
      expect(resumedInputs[0]).toContain('DENIED');
      expect(resumedInputs[0]).toContain('不要删库，换个办法');
      expect(/\b(?:deny|reject)\b/i.test(resumedInputs[0]!)).toBe(true);

      // Case B: Second high-risk pause — even if caller passes the still-pending `approvalToken`
      // without `decision: 'approve'`, it MUST still fail closed and reject!
      expect(paused2.state).toBe('awaiting_user_input');
      const token2 = paused2.pendingApprovalToken!;
      expect(token2).toMatch(/^apr_/);
      expect(token2).not.toBe(token1);
      expect(host.approval.getTicket(token2)?.status).toBe('pending');

      const completed = await workers.replyToWorker({
        taskId: paused2.id,
        approvalToken: token2,
        message: '千万别删缓存！改用本地临时目录',
      });

      expect(completed.state).toBe('completed');
      expect(completed.pendingApprovalToken).toBeNull();
      expect(emitHighRiskCount).toBe(2);

      const resolvedTicket2 = host.approval.getTicket(token2)!;
      expect(resolvedTicket2.status).toBe('rejected');
      expect(resumedInputs).toHaveLength(2);
      expect(resumedInputs[1]).toContain('DENIED');
      expect(resumedInputs[1]).toContain('千万别删缓存！改用本地临时目录');
    } finally {
      await host.stop();
    }
  });

  it('P0-5 (2) & (3): cancels immediately without resuming on decision=cancel, and consumes ticket & resumes on explicit decision=approve', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-p0-5-cancel-approve-'));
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

    const host = new KiminoHost({ config });
    await host.start();
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      const abortedCalls: Array<{ taskId: string; remoteSessionId?: string }> = [];
      const resumedTaskIds: string[] = [];

      workers.registerDriver({
        driverId: 'cc',
        async isAvailable() {
          return true;
        },
        async runPlan() {
          return { remoteSessionId: 'cc_sess', planSummary: 'Plan' };
        },
        async runExecute(input, onEvent) {
          onEvent({
            type: 'high_risk_approval_needed',
            taskId: input.taskId,
            driver: 'cc',
            operationSummary: 'Run privileged deployment script',
            approvalToken: '',
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: `cc_sess_${input.taskId}`,
            summary: 'Paused on privileged script',
          };
        },
        async resumeWithInput(input) {
          resumedTaskIds.push(input.taskId);
          return {
            remoteSessionId: input.remoteSessionId,
            summary: `Executed with input: ${input.userInput}`,
          };
        },
        async abort(taskId, remoteSessionId) {
          abortedCalls.push({ taskId, remoteSessionId });
        },
      });

      // Scenario 2: decision === 'cancel' -> rejects pending ticket, aborts driver, marks cancelled, NEVER resumes!
      const taskToCancel = await workers.delegateTask({
        driver: 'cc',
        title: 'Dangerous deploy 1',
        instruction: 'Run deploy',
        adHocScratch: true,
      });
      expect(taskToCancel.state).toBe('awaiting_user_input');
      const cancelToken = taskToCancel.pendingApprovalToken!;

      const cancelledSnap = await workers.replyToWorker({
        taskId: taskToCancel.id,
        decision: 'cancel',
        message: '终止',
      });

      expect(cancelledSnap.state).toBe('cancelled');
      expect(cancelledSnap.pendingApprovalToken).toBeNull();
      expect(cancelledSnap.pendingQuestion).toBeNull();
      expect(host.approval.getTicket(cancelToken)?.status).toBe('rejected');
      expect(host.approval.getTicket(cancelToken)?.selectedOptionKey).toBe('cancel');
      expect(abortedCalls).toEqual([
        { taskId: taskToCancel.id, remoteSessionId: `cc_sess_${taskToCancel.id}` },
      ]);
      expect(resumedTaskIds).toHaveLength(0);
      expect(fs.existsSync(taskToCancel.worktreePath)).toBe(false);

      // Scenario 3a: Forged or pre-rejected ticket MUST block decision === 'approve'
      const taskRejectedAttempt = await workers.delegateTask({
        driver: 'cc',
        title: 'Blocked approve test',
        instruction: 'Run deploy',
        adHocScratch: true,
      });
      const rejectedToken = taskRejectedAttempt.pendingApprovalToken!;

      await expect(
        workers.replyToWorker({
          taskId: taskRejectedAttempt.id,
          decision: 'approve',
          approvalToken: 'apr_forged_nonexistent',
        }),
      ).rejects.toThrow(ApprovalRequiredError);

      host.approval.resolveByCallback({
        token: rejectedToken,
        decision: 'reject',
        selectedOptionKey: 'revise',
        channel: 'cli',
        senderId: 'cli-local',
      });
      // Cancel pending auto-linkage by calling replyToWorker with decision: 'approve' on already-rejected ticket
      await expect(
        workers.replyToWorker({
          taskId: taskRejectedAttempt.id,
          decision: 'approve',
        }),
      ).rejects.toMatchObject({
        name: 'ApprovalRequiredError',
        code: 'TICKET_NOT_APPROVED',
      });
      expect(resumedTaskIds).toHaveLength(0);

      // Scenario 3b: Explicit decision === 'approve' on valid pending high-risk ticket -> consumes ticket & resumes!
      const taskToApprove = await workers.delegateTask({
        driver: 'cc',
        title: 'Authorized deploy',
        instruction: 'Run deploy',
        adHocScratch: true,
      });
      expect(taskToApprove.state).toBe('awaiting_user_input');
      const approveToken = taskToApprove.pendingApprovalToken!;

      const approvedCompleted = await workers.replyToWorker({
        taskId: taskToApprove.id,
        decision: 'approve',
      });

      expect(approvedCompleted.state).toBe('completed');
      expect(approvedCompleted.pendingApprovalToken).toBeNull();
      expect(host.approval.getTicket(approveToken)?.status).toBe('consumed');
      expect(resumedTaskIds).toEqual([taskToApprove.id]);
    } finally {
      await host.stop();
    }
  });

  it('P2-2: delegateTaskAsync, submitPlanDecisionAsync, and replyToWorkerAsync return < 20ms while slow 80ms driver runs in background, broadcast events/SQLite state, and converge cleanly on plugin unload', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-p2-2-async-'));
    tempDirs.push(tmpRoot);

    const { sqliteDb, storageService } = createSqliteStorage();

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir: path.join(tmpRoot, 'runtime'),
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    host.ctx.provide(KIMINO_STORAGE_SERVICE_TOKEN, storageService);

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const supHandle = await host.registerPlugin(WorkerSupervisorPlugin);
      expect(supHandle).not.toBeNull();

      const workersBridge = host.ctx.get(KIMINO_SERVICES.WORKERS)!;
      expect(isAsyncCapableWorkerBridge(workersBridge)).toBe(true);
      expect(workersBridge).toBeInstanceOf(WorkerSupervisorService);
      const supervisor = workersBridge as WorkerSupervisorService;

      const busEvents: WorkerProgressEvent[] = [];
      const proactiveNotifications: ProactiveNotificationCandidate[] = [];
      host.ctx.on('kimino/worker-progress', (ev) => busEvents.push(ev));
      host.ctx.on('kimino/proactive-candidate', (c) => proactiveNotifications.push(c));

      const subscribedEvents: WorkerProgressEvent[] = [];
      let resolvePlanReady!: (ev: Extract<WorkerProgressEvent, { type: 'plan_ready' }>) => void;
      const planReadyPromise = new Promise<Extract<WorkerProgressEvent, { type: 'plan_ready' }>>(
        (resolve) => {
          resolvePlanReady = resolve;
        },
      );

      let resolveHighRiskNeeded!: (
        ev: Extract<WorkerProgressEvent, { type: 'high_risk_approval_needed' }>,
      ) => void;
      const highRiskNeededPromise = new Promise<
        Extract<WorkerProgressEvent, { type: 'high_risk_approval_needed' }>
      >((resolve) => {
        resolveHighRiskNeeded = resolve;
      });

      let resolveTaskCompleted!: (ev: Extract<WorkerProgressEvent, { type: 'completed' }>) => void;
      const taskCompletedPromise = new Promise<Extract<WorkerProgressEvent, { type: 'completed' }>>(
        (resolve) => {
          resolveTaskCompleted = resolve;
        },
      );

      supervisor.subscribeEvents((ev) => {
        subscribedEvents.push(ev);
        if (ev.type === 'plan_ready') {
          resolvePlanReady(ev);
        } else if (ev.type === 'high_risk_approval_needed') {
          resolveHighRiskNeeded(ev);
        } else if (ev.type === 'completed') {
          resolveTaskCompleted(ev);
        }
      });

      const abortedTaskIds: string[] = [];
      const abortTriggers = new Map<string, () => void>();
      let blockNextPlanUntilAbort = false;
      let notifyHangingPlanStarted: (() => void) | undefined;
      const hangingPlanStartedPromise = new Promise<void>((resolve) => {
        notifyHangingPlanStarted = resolve;
      });
      let hangingPlanSettled = false;

      const resumedInputs: string[] = [];

      supervisor.registerDriver({
        driverId: 'agy',
        async isAvailable() {
          return true;
        },
        async runPlan(input, onEvent) {
          if (blockNextPlanUntilAbort) {
            notifyHangingPlanStarted?.();
            await new Promise<void>((_, reject) => {
              abortTriggers.set(input.taskId, () => {
                reject(new Error(`Aborted in-flight planning for ${input.taskId}`));
              });
            }).finally(() => {
              hangingPlanSettled = true;
            });
          }

          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          onEvent({
            type: 'thought_delta',
            taskId: input.taskId,
            driver: 'agy',
            delta: 'Finished 80ms deep analysis...',
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: `agy_async_${input.taskId}`,
            planSummary: 'Async 2-step refactoring plan',
          };
        },
        async runExecute(input, onEvent) {
          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          onEvent({
            type: 'high_risk_approval_needed',
            taskId: input.taskId,
            driver: 'agy',
            operationSummary: 'Modify global system plist',
            approvalToken: '',
            timestamp: new Date().toISOString(),
          });
          return {
            remoteSessionId: input.remoteSessionId ?? `agy_async_${input.taskId}`,
            summary: 'Paused on high-risk plist write',
          };
        },
        async resumeWithInput(input) {
          resumedInputs.push(input.userInput);
          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          return {
            remoteSessionId: input.remoteSessionId ?? `agy_async_${input.taskId}`,
            summary: 'Completed safely in local workspace',
          };
        },
        async abort(taskId) {
          abortedTaskIds.push(taskId);
          const trigger = abortTriggers.get(taskId);
          if (trigger) {
            abortTriggers.delete(taskId);
            trigger();
          }
        },
      });

      // 1. delegateTaskAsync MUST return initial 'planning' snapshot in < 20ms despite 80ms slow driver!
      const t0 = performance.now();
      const initialSnap = await supervisor.delegateTaskAsync({
        driver: 'agy',
        title: 'Async UI overhaul',
        instruction: 'Refactor layout asynchronously',
        adHocScratch: true,
        policy: 'two_touch',
        requestedByChannel: 'webui',
        requestedBySenderId: 'webui-local',
      });
      const delegateElapsedMs = performance.now() - t0;

      expect(delegateElapsedMs).toBeLessThan(20);
      expect(initialSnap.state).toBe('planning');
      expect(initialSnap.planSummary).toBeNull();

      // SQLite immediately reflects 'planning'
      const initialDbRow = sqliteDb
        .prepare('SELECT state FROM worker_tasks WHERE id = ?')
        .get(initialSnap.id) as { state: string } | undefined;
      expect(initialDbRow?.state).toBe('planning');

      // Wait for background planning turn to complete -> emits plan_ready & updates DB to 'awaiting_plan_approval'
      const planReadyEvent = await planReadyPromise;
      expect(planReadyEvent.taskId).toBe(initialSnap.id);
      expect(planReadyEvent.planSummary).toBe('Async 2-step refactoring plan');
      expect(planReadyEvent.approvalToken).toMatch(/^apr_/);

      const afterPlanSnap = await supervisor.getTask(initialSnap.id);
      expect(afterPlanSnap?.state).toBe('awaiting_plan_approval');
      expect(afterPlanSnap?.pendingApprovalToken).toBe(planReadyEvent.approvalToken);

      const planDbRow = sqliteDb
        .prepare('SELECT state, plan_summary, pending_approval_token FROM worker_tasks WHERE id = ?')
        .get(initialSnap.id) as
        | { state: string; plan_summary: string; pending_approval_token: string }
        | undefined;
      expect(planDbRow?.state).toBe('awaiting_plan_approval');
      expect(planDbRow?.plan_summary).toBe('Async 2-step refactoring plan');
      expect(planDbRow?.pending_approval_token).toBe(planReadyEvent.approvalToken);

      // 2. submitPlanDecisionAsync MUST also return 'running' in < 20ms despite 80ms execute turn!
      const t1 = performance.now();
      const runningSnap = await supervisor.submitPlanDecisionAsync({
        taskId: initialSnap.id,
        decision: 'approve',
        approvalToken: planReadyEvent.approvalToken,
      });
      const submitElapsedMs = performance.now() - t1;

      expect(submitElapsedMs).toBeLessThan(20);
      expect(runningSnap.state).toBe('running');
      expect(host.approval.getTicket(planReadyEvent.approvalToken)?.status).toBe('consumed');

      const highRiskEvent = await highRiskNeededPromise;
      expect(highRiskEvent.taskId).toBe(initialSnap.id);
      expect(highRiskEvent.approvalToken).toMatch(/^apr_/);

      // 3. replyToWorkerAsync (with decision=undefined -> P0-5 Fail-Closed!) returns 'running' in < 20ms
      const t2 = performance.now();
      const resumedSnap = await supervisor.replyToWorkerAsync({
        taskId: initialSnap.id,
        message: '不要改系统目录，改写到项目本地配置',
      });
      const replyElapsedMs = performance.now() - t2;

      expect(replyElapsedMs).toBeLessThan(20);
      expect(resumedSnap.state).toBe('running');
      expect(host.approval.getTicket(highRiskEvent.approvalToken)?.status).toBe('rejected');

      const completedEvent = await taskCompletedPromise;
      await supervisor.waitForBackgroundTasks();

      expect(completedEvent.taskId).toBe(initialSnap.id);
      expect(resumedInputs[0]).toContain('DENIED');
      expect(resumedInputs[0]).toContain('不要改系统目录，改写到项目本地配置');

      const finalDbRow = sqliteDb
        .prepare('SELECT state FROM worker_tasks WHERE id = ?')
        .get(initialSnap.id) as { state: string } | undefined;
      expect(finalDbRow?.state).toBe('completed');
      expect(busEvents.some((e) => e.type === 'plan_ready' && e.taskId === initialSnap.id)).toBe(
        true,
      );
      expect(proactiveNotifications.some((c) => c.metadata?.taskId === initialSnap.id)).toBe(true);
      expect(subscribedEvents.length).toBeGreaterThanOrEqual(5);

      // 4. Unloading plugin while background task is in-flight MUST abort & await settlement with zero leaks!
      blockNextPlanUntilAbort = true;
      const inFlightInitial = await supervisor.delegateTaskAsync({
        driver: 'agy',
        title: 'In-flight async task on unload',
        instruction: 'Long async background scan',
        adHocScratch: true,
        policy: 'two_touch',
      });
      expect(inFlightInitial.state).toBe('planning');

      await hangingPlanStartedPromise;
      expect(hangingPlanSettled).toBe(false);

      await supHandle!.dispose();

      expect(abortedTaskIds).toContain(inFlightInitial.id);
      expect(hangingPlanSettled).toBe(true);
      expect(host.ctx.get(KIMINO_SERVICES.WORKERS)).toBeUndefined();
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      await host.stop();
      sqliteDb.close();
    }
  });
});
