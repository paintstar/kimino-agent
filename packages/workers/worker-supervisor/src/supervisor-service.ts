import { randomUUID } from 'node:crypto';
import {
  ApprovalRequiredError,
  Context,
  KIMINO_SERVICES,
  Service,
  loadKiminoConfig,
  type ApprovalServiceContract,
  type ApprovalTicket,
  type ChannelId,
  type JsonObject,
  type KiminoConfig,
  type ProactiveNotificationCandidate,
  type WorkerBridgeService,
  type WorkerDelegateRequest,
  type WorkerDriverContract,
  type WorkerDriverId,
  type WorkerProgressEvent,
  type WorkerProjectDescriptor,
  type WorkerTaskSnapshot,
  type WorkerTaskState,
  type WorkerUserReplyPayload,
} from '@kimino/core';
import { assertJsonSerializable, cloneJsonSerializable } from './json-guard.js';
import { ProjectRegistry } from './project-registry.js';
import { WorkerTaskStore } from './task-store.js';
import { WorktreeSandboxManager } from './worktree-manager.js';

export interface WorkerSupervisorOptions {
  config?: KiminoConfig;
  homeDir?: string;
  worktreeRoot?: string;
  scratchRoot?: string;
  projectsRegistryPath?: string;
  verifyTimeoutMs?: number;
  maxVerifySummaryChars?: number;
  backgroundDrainTimeoutMs?: number;
  now?: () => Date;
}

export interface WorkerPlanDecisionInput {
  taskId: string;
  decision: 'approve' | 'revise' | 'cancel';
  feedback?: string;
  approvalToken?: string;
}

export interface WorkerSupervisorAsyncMethods {
  delegateTaskAsync(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot>;
  submitPlanDecisionAsync(input: WorkerPlanDecisionInput): Promise<WorkerTaskSnapshot>;
  replyToWorkerAsync(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot>;
  waitForBackgroundTasks(): Promise<void>;
}

export type AsyncCapableWorkerBridgeService = WorkerBridgeService &
  WorkerSupervisorAsyncMethods;

export function isAsyncCapableWorkerBridge(
  service: WorkerBridgeService | undefined | null,
): service is AsyncCapableWorkerBridgeService {
  return (
    Boolean(service) &&
    typeof (service as Partial<WorkerSupervisorAsyncMethods>).delegateTaskAsync === 'function' &&
    typeof (service as Partial<WorkerSupervisorAsyncMethods>).submitPlanDecisionAsync ===
      'function' &&
    typeof (service as Partial<WorkerSupervisorAsyncMethods>).replyToWorkerAsync === 'function'
  );
}

interface TaskRuntimeContext {
  requestedByChannel?: ChannelId;
  requestedBySenderId?: string;
  metadata?: JsonObject;
  baseBranch: string;
  verifyCommands: string[];
}

function truncateText(text: string, maxLen = 240): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 1)}…`;
}

export class WorkerSupervisorService
  extends Service
  implements WorkerBridgeService, WorkerSupervisorAsyncMethods
{
  static inject = [KIMINO_SERVICES.APPROVAL] as const;

  readonly projectRegistry: ProjectRegistry;
  readonly sandboxManager: WorktreeSandboxManager;
  readonly taskStore: WorkerTaskStore;

  private readonly config: KiminoConfig;
  private readonly nowFn: () => Date;
  private readonly backgroundDrainTimeoutMs: number;
  private readonly drivers = new Map<WorkerDriverId, WorkerDriverContract>();
  private readonly runtimeMeta = new Map<string, TaskRuntimeContext>();
  private readonly eventListeners = new Set<(event: WorkerProgressEvent) => void>();
  private readonly activeTaskIds = new Set<string>();
  private readonly inFlightBackgroundTasks = new Set<Promise<void>>();
  private readonly pendingLinkage = new Map<string, { token: string; cancelled: boolean }>();
  private readonly suppressAutoLinkageTokens = new Set<string>();
  private disposed = false;

  constructor(ctx: Context, options: WorkerSupervisorOptions = {}) {
    super(ctx, KIMINO_SERVICES.WORKERS);

    this.config =
      options.config ??
      ctx.get(KIMINO_SERVICES.CONFIG)?.get() ??
      loadKiminoConfig({ allowMissingConfigFile: true });
    this.nowFn = options.now ?? (() => new Date());
    this.backgroundDrainTimeoutMs = options.backgroundDrainTimeoutMs ?? 5_000;

    this.projectRegistry = new ProjectRegistry({
      config: this.config,
      projectsRegistryPath: options.projectsRegistryPath,
      homeDir: options.homeDir,
    });

    this.sandboxManager = new WorktreeSandboxManager({
      config: this.config,
      worktreeRoot: options.worktreeRoot,
      scratchRoot: options.scratchRoot,
      homeDir: options.homeDir,
      verifyTimeoutMs: options.verifyTimeoutMs,
      maxVerifySummaryChars: options.maxVerifySummaryChars,
    });

    this.taskStore = new WorkerTaskStore(ctx);

    const disposeApprovalListener = ctx.on('kimino/approval-resolved', (ticket) => {
      this.onApprovalResolved(ticket);
    });

    ctx.effect(() => {
      return async () => {
        disposeApprovalListener();
        await this.disposeService();
      };
    }, 'kimino.workers:supervisor-lifecycle');
  }

  registerDriver(driver: WorkerDriverContract): () => void {
    this.assertNotDisposed();
    this.drivers.set(driver.driverId, driver);
    return () => {
      if (this.drivers.get(driver.driverId) === driver) {
        this.drivers.delete(driver.driverId);
      }
    };
  }

  unregisterDriver(driverId: WorkerDriverId): boolean {
    return this.drivers.delete(driverId);
  }

  async listProjects(): Promise<WorkerProjectDescriptor[]> {
    this.assertNotDisposed();
    const projects = this.projectRegistry.listProjects();
    return cloneJsonSerializable(projects, 'listProjects.return');
  }

  async delegateTask(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot> {
    const { initialSnapshot, driver, shouldSkipPlanning, instruction } =
      await this.prepareDelegatedTask(request);

    if (shouldSkipPlanning) {
      return await this.executeRunningTurn(initialSnapshot.id, driver, 'runExecute');
    }

    return await this.executePlanningTurn(initialSnapshot.id, driver, instruction);
  }

  async delegateTaskAsync(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot> {
    const { initialSnapshot, driver, shouldSkipPlanning, instruction } =
      await this.prepareDelegatedTask(request);

    const immediateSnapshot = cloneJsonSerializable(
      initialSnapshot,
      'delegateTaskAsync.return',
    );

    this.scheduleBackgroundDriverTurn(initialSnapshot.id, async () => {
      if (shouldSkipPlanning) {
        await this.executeRunningTurn(initialSnapshot.id, driver, 'runExecute');
      } else {
        await this.executePlanningTurn(initialSnapshot.id, driver, instruction);
      }
    });

    return immediateSnapshot;
  }

  private async prepareDelegatedTask(request: WorkerDelegateRequest): Promise<{
    initialSnapshot: WorkerTaskSnapshot;
    driver: WorkerDriverContract;
    shouldSkipPlanning: boolean;
    instruction: string;
  }> {
    this.assertNotDisposed();
    const cleanReq = cloneJsonSerializable(request, 'delegateTask.request');

    const title = cleanReq.title?.trim();
    const instruction = cleanReq.instruction?.trim();
    if (!title) {
      throw new Error('delegateTask requires a non-empty title');
    }
    if (!instruction) {
      throw new Error('delegateTask requires a non-empty instruction');
    }

    let project: WorkerProjectDescriptor | undefined;
    if (cleanReq.projectId) {
      project = this.projectRegistry.getProject(cleanReq.projectId);
      if (!project) {
        throw new Error(`Unknown worker project ID "${cleanReq.projectId}"`);
      }
    }

    const driver = await this.projectRegistry.selectDriverForRequest(
      cleanReq,
      project,
      this.drivers,
    );

    const policy =
      cleanReq.policy ?? project?.policy ?? this.config.workers.defaultPolicy;
    const isScratch = Boolean(cleanReq.adHocScratch) || !project;
    const shouldSkipPlanning =
      policy === 'direct_edit' || (isScratch && cleanReq.policy === undefined);

    const taskId = `wrk_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = this.nowIso();

    let baseRepoPath: string | null = null;
    let worktreePath: string;
    let branchName: string | null = null;
    let baseBranch = project?.defaultBranch ?? 'main';

    if (!isScratch && project) {
      const allocated = await this.sandboxManager.createGitWorktree({
        projectId: project.id,
        taskId,
        repoPath: project.repoPath,
        defaultBranch: project.defaultBranch,
      });
      baseRepoPath = allocated.baseRepoPath;
      worktreePath = allocated.worktreePath;
      branchName = allocated.branchName;
      baseBranch = allocated.baseBranch;
    } else {
      const scratch = await this.sandboxManager.createScratchSandbox(taskId);
      worktreePath = scratch.worktreePath;
    }

    if (this.disposed) {
      await this.sandboxManager
        .discardSandbox({
          baseRepoPath,
          worktreePath,
          worktreeBranch: branchName,
        })
        .catch(() => undefined);
      this.assertNotDisposed();
    }

    this.runtimeMeta.set(taskId, {
      requestedByChannel: cleanReq.requestedByChannel,
      requestedBySenderId: cleanReq.requestedBySenderId,
      metadata: cleanReq.metadata,
      baseBranch,
      verifyCommands: project ? [...project.verifyCommands] : [],
    });

    const initialState: WorkerTaskState = shouldSkipPlanning ? 'running' : 'planning';
    const initialSnapshot: WorkerTaskSnapshot = {
      id: taskId,
      projectId: project?.id ?? null,
      driver: driver.driverId,
      state: initialState,
      policy,
      title,
      instruction,
      baseRepoPath,
      worktreePath,
      branchName,
      remoteSessionId: null,
      planSummary: null,
      diffSummary: null,
      pendingApprovalToken: null,
      pendingQuestion: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.taskStore.save(initialSnapshot);
    this.emitStateChanged(taskId, driver.driverId, null, initialState);

    return {
      initialSnapshot,
      driver,
      shouldSkipPlanning,
      instruction,
    };
  }

  async getTask(taskId: string): Promise<WorkerTaskSnapshot | null> {
    this.assertNotDisposed();
    assertJsonSerializable(taskId, 'getTask.taskId');
    const snap = this.taskStore.get(taskId);
    return snap ? cloneJsonSerializable(snap, 'getTask.return') : null;
  }

  async listTasks(filter?: {
    states?: WorkerTaskState[];
    projectId?: string;
  }): Promise<WorkerTaskSnapshot[]> {
    this.assertNotDisposed();
    if (filter !== undefined) {
      assertJsonSerializable(filter, 'listTasks.filter');
    }
    const list = this.taskStore.list(filter);
    return cloneJsonSerializable(list, 'listTasks.return');
  }

  async submitPlanDecision(input: WorkerPlanDecisionInput): Promise<WorkerTaskSnapshot> {
    const prepared = await this.preparePlanDecision(input);
    if (prepared.kind === 'completed') {
      return prepared.snapshot;
    }
    if (prepared.kind === 'plan') {
      return await this.executePlanningTurn(
        prepared.snapshot.id,
        prepared.driver,
        prepared.instruction,
      );
    }
    return await this.executeRunningTurn(
      prepared.snapshot.id,
      prepared.driver,
      'runExecute',
    );
  }

  async submitPlanDecisionAsync(input: WorkerPlanDecisionInput): Promise<WorkerTaskSnapshot> {
    const prepared = await this.preparePlanDecision(input);
    if (prepared.kind === 'completed') {
      return prepared.snapshot;
    }

    const immediateSnapshot = cloneJsonSerializable(
      prepared.snapshot,
      'submitPlanDecisionAsync.return',
    );

    if (prepared.kind === 'plan') {
      this.scheduleBackgroundDriverTurn(prepared.snapshot.id, async () => {
        await this.executePlanningTurn(
          prepared.snapshot.id,
          prepared.driver,
          prepared.instruction,
        );
      });
      return immediateSnapshot;
    }

    this.scheduleBackgroundDriverTurn(prepared.snapshot.id, async () => {
      await this.executeRunningTurn(
        prepared.snapshot.id,
        prepared.driver,
        'runExecute',
      );
    });
    return immediateSnapshot;
  }

  private async preparePlanDecision(
    input: WorkerPlanDecisionInput,
  ): Promise<
    | { kind: 'completed'; snapshot: WorkerTaskSnapshot }
    | {
        kind: 'plan';
        snapshot: WorkerTaskSnapshot;
        driver: WorkerDriverContract;
        instruction: string;
      }
    | {
        kind: 'execute';
        snapshot: WorkerTaskSnapshot;
        driver: WorkerDriverContract;
      }
  > {
    this.assertNotDisposed();
    const cleanInput = cloneJsonSerializable(input, 'submitPlanDecision.input');
    this.cancelPendingLinkage(cleanInput.taskId);

    const snap = this.requireTask(cleanInput.taskId);
    if (snap.state !== 'awaiting_plan_approval') {
      throw new Error(
        `Task "${snap.id}" is in state "${snap.state}", expected "awaiting_plan_approval"`,
      );
    }

    const driver =
      cleanInput.decision === 'cancel' ? undefined : this.requireDriver(snap.driver);
    const meta = this.getRuntimeMeta(snap);
    const approval = this.getApprovalService();

    if (cleanInput.approvalToken) {
      const ticket = approval.getTicket(cleanInput.approvalToken);
      if (!ticket) {
        throw new ApprovalRequiredError(
          'TICKET_NOT_FOUND',
          `Plan approval ticket not found: ${cleanInput.approvalToken}`,
          { expectedAction: 'worker_plan', token: cleanInput.approvalToken },
        );
      }
      if (ticket.actionType !== 'worker_plan') {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `Expected "worker_plan" ticket, got "${ticket.actionType}"`,
          { expectedAction: 'worker_plan', token: cleanInput.approvalToken },
        );
      }
      if (
        typeof ticket.payload.taskId === 'string' &&
        ticket.payload.taskId !== cleanInput.taskId
      ) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `Ticket "${cleanInput.approvalToken}" belongs to task "${ticket.payload.taskId}", not "${cleanInput.taskId}"`,
          { expectedAction: 'worker_plan', token: cleanInput.approvalToken },
        );
      }

      if (ticket.status === 'pending') {
        this.resolveTicketSilently(approval, {
          token: ticket.token,
          selectedOptionKey: cleanInput.decision,
          channel: meta.requestedByChannel ?? ticket.boundChannel ?? 'cli',
          senderId: meta.requestedBySenderId ?? ticket.boundSenderId ?? 'cli-local',
          note: cleanInput.feedback,
        });
      }

      if (cleanInput.decision === 'approve') {
        approval.consumeApprovedTicket(cleanInput.approvalToken, 'worker_plan');
      }
    } else if (snap.pendingApprovalToken) {
      const existingTicket = approval.getTicket(snap.pendingApprovalToken);
      if (existingTicket && existingTicket.status === 'pending') {
        this.resolveTicketSilently(approval, {
          token: existingTicket.token,
          selectedOptionKey: cleanInput.decision,
          channel: meta.requestedByChannel ?? existingTicket.boundChannel ?? 'cli',
          senderId: meta.requestedBySenderId ?? existingTicket.boundSenderId ?? 'cli-local',
          note: cleanInput.feedback,
        });
        if (cleanInput.decision === 'approve') {
          approval.consumeApprovedTicket(existingTicket.token, 'worker_plan');
        }
      } else if (
        existingTicket &&
        existingTicket.status === 'approved' &&
        cleanInput.decision === 'approve'
      ) {
        approval.consumeApprovedTicket(existingTicket.token, 'worker_plan');
      }
    }

    if (cleanInput.decision === 'cancel') {
      return {
        kind: 'completed',
        snapshot: await this.discardWorktree(cleanInput.taskId),
      };
    }

    if (cleanInput.decision === 'revise') {
      const feedbackNote = cleanInput.feedback?.trim() || 'Please refine the implementation plan.';
      const revisedInstruction = `${snap.instruction}\n\n[Plan Revision Feedback]: ${feedbackNote}`;
      const updated = this.updateTaskSnapshot(snap.id, {
        state: 'planning',
        instruction: revisedInstruction,
        pendingApprovalToken: null,
        pendingQuestion: null,
      });
      this.emitStateChanged(snap.id, snap.driver, 'awaiting_plan_approval', 'planning');
      return {
        kind: 'plan',
        snapshot: updated,
        driver: driver!,
        instruction: revisedInstruction,
      };
    }

    // decision === 'approve'
    const approvedInstruction = cleanInput.feedback?.trim()
      ? `${snap.instruction}\n\n[Approval Note]: ${cleanInput.feedback.trim()}`
      : snap.instruction;
    const updated = this.updateTaskSnapshot(snap.id, {
      state: 'running',
      instruction: approvedInstruction,
      pendingApprovalToken: null,
      pendingQuestion: null,
    });
    this.emitStateChanged(snap.id, snap.driver, 'awaiting_plan_approval', 'running');
    return {
      kind: 'execute',
      snapshot: updated,
      driver: driver!,
    };
  }

  async replyToWorker(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot> {
    return await this.handleReplyToWorker(payload, false);
  }

  async replyToWorkerAsync(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot> {
    return await this.handleReplyToWorker(payload, true);
  }

  private async handleReplyToWorker(
    payload: WorkerUserReplyPayload,
    asyncMode: boolean,
  ): Promise<WorkerTaskSnapshot> {
    this.assertNotDisposed();
    const cleanPayload = cloneJsonSerializable(payload, 'replyToWorker.payload');
    this.cancelPendingLinkage(cleanPayload.taskId);

    const snap = this.requireTask(cleanPayload.taskId);

    if (snap.state === 'awaiting_plan_approval') {
      const planDecision =
        cleanPayload.decision === 'revise'
          ? 'revise'
          : cleanPayload.decision === 'cancel'
            ? 'cancel'
            : 'approve';
      const planInput: WorkerPlanDecisionInput = {
        taskId: snap.id,
        decision: planDecision,
        feedback: cleanPayload.message,
        approvalToken: cleanPayload.approvalToken,
      };
      return asyncMode
        ? await this.submitPlanDecisionAsync(planInput)
        : await this.submitPlanDecision(planInput);
    }

    if (snap.state === 'awaiting_merge') {
      if (cleanPayload.decision === 'merge') {
        if (!cleanPayload.approvalToken) {
          throw new ApprovalRequiredError(
            'TICKET_NOT_FOUND',
            'Merging worktree via replyToWorker requires an approvalToken',
            { expectedAction: 'worker_merge' },
          );
        }
        return await this.mergeWorktree({
          taskId: snap.id,
          approvalToken: cleanPayload.approvalToken,
        });
      }
      if (cleanPayload.decision === 'keep_branch') {
        return await this.keepWorktreeBranch(snap.id);
      }
      if (cleanPayload.decision === 'cancel') {
        return await this.discardWorktree(snap.id);
      }
      // Follow-up revision in worktree
      const driver = this.requireDriver(snap.driver);
      const revisionInput =
        cleanPayload.message?.trim() || 'Please revise the changes based on review feedback.';
      const updated = this.updateTaskSnapshot(snap.id, {
        state: 'running',
        pendingApprovalToken: null,
        pendingQuestion: null,
      });
      this.emitStateChanged(snap.id, snap.driver, 'awaiting_merge', 'running');
      if (asyncMode) {
        const immediateSnapshot = cloneJsonSerializable(updated, 'replyToWorkerAsync.return');
        this.scheduleBackgroundDriverTurn(snap.id, async () => {
          await this.executeRunningTurn(snap.id, driver, 'resumeWithInput', revisionInput);
        });
        return immediateSnapshot;
      }
      return await this.executeRunningTurn(snap.id, driver, 'resumeWithInput', revisionInput);
    }

    if (snap.state !== 'awaiting_user_input') {
      throw new Error(
        `Task "${snap.id}" is in state "${snap.state}", cannot replyToWorker`,
      );
    }

    const meta = this.getRuntimeMeta(snap);
    const approval = this.getApprovalService();
    const taskTicket = snap.pendingApprovalToken
      ? approval.getTicket(snap.pendingApprovalToken)
      : undefined;
    const suppliedTicket = cleanPayload.approvalToken
      ? approval.getTicket(cleanPayload.approvalToken)
      : undefined;

    if (cleanPayload.approvalToken && !suppliedTicket) {
      throw new ApprovalRequiredError(
        'TICKET_NOT_FOUND',
        `Approval ticket not found: ${cleanPayload.approvalToken}`,
        { expectedAction: 'worker_high_risk', token: cleanPayload.approvalToken },
      );
    }

    if (suppliedTicket) {
      if (suppliedTicket.actionType !== 'worker_high_risk') {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `Expected "worker_high_risk" ticket, got "${suppliedTicket.actionType}"`,
          { expectedAction: 'worker_high_risk', token: suppliedTicket.token },
        );
      }
      const boundTaskId =
        typeof suppliedTicket.payload.taskId === 'string'
          ? suppliedTicket.payload.taskId.trim()
          : '';
      if (!boundTaskId || boundTaskId !== snap.id) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `Ticket "${suppliedTicket.token}" belongs to task "${boundTaskId || 'unbound'}", not "${snap.id}"`,
          { expectedAction: 'worker_high_risk', token: suppliedTicket.token },
        );
      }
      if (
        taskTicket?.actionType === 'worker_high_risk' &&
        suppliedTicket.token !== taskTicket.token
      ) {
        throw new ApprovalRequiredError(
          'ACTION_MISMATCH',
          `Ticket "${suppliedTicket.token}" does not match active high-risk ticket "${taskTicket.token}" for task "${snap.id}"`,
          { expectedAction: 'worker_high_risk', token: suppliedTicket.token },
        );
      }
    }

    const highRiskTicket =
      taskTicket?.actionType === 'worker_high_risk' ? taskTicket : suppliedTicket;
    const isHighRiskGate =
      Boolean(highRiskTicket) || Boolean(snap.pendingApprovalToken && !taskTicket);

    if (cleanPayload.decision === 'cancel') {
      if (highRiskTicket && highRiskTicket.status === 'pending') {
        this.resolveTicketSilently(approval, {
          token: highRiskTicket.token,
          decision: 'reject',
          selectedOptionKey: 'cancel',
          channel: meta.requestedByChannel ?? highRiskTicket.boundChannel ?? 'cli',
          senderId: meta.requestedBySenderId ?? highRiskTicket.boundSenderId ?? 'cli-local',
          note: cleanPayload.message,
        });
      }
      return await this.discardWorktree(snap.id);
    }

    const driver = this.requireDriver(snap.driver);
    let userInput: string;

    if (isHighRiskGate) {
      // PHYSICAL SAFETY GATE (P0-5 Fail-Closed):
      // NEVER silently approve a pending high-risk ticket when `decision` is `undefined` or `'revise'`.
      // High-risk consumption is permitted ONLY when `decision === 'approve'`, OR when the caller
      // explicitly passed an `approvalToken` already pre-approved in IM/WebUI (`status === 'approved'`)
      // without passing `decision: 'revise' | 'cancel'`.
      const explicitlyPreApprovedViaSuppliedToken =
        cleanPayload.decision === undefined &&
        Boolean(cleanPayload.approvalToken) &&
        suppliedTicket?.status === 'approved' &&
        (suppliedTicket.selectedOptionKey === undefined ||
          suppliedTicket.selectedOptionKey === 'approve');

      const shouldApproveHighRisk =
        cleanPayload.decision === 'approve' || explicitlyPreApprovedViaSuppliedToken;

      if (shouldApproveHighRisk) {
        if (!highRiskTicket) {
          const missingToken = cleanPayload.approvalToken ?? snap.pendingApprovalToken ?? '';
          approval.consumeApprovedTicket(missingToken, 'worker_high_risk');
          throw new ApprovalRequiredError(
            'TICKET_NOT_FOUND',
            `High-risk approval ticket not found for task "${snap.id}"`,
            { expectedAction: 'worker_high_risk', token: missingToken },
          );
        }

        const boundTaskId =
          typeof highRiskTicket.payload.taskId === 'string'
            ? highRiskTicket.payload.taskId.trim()
            : '';
        if (!boundTaskId || boundTaskId !== snap.id) {
          throw new ApprovalRequiredError(
            'ACTION_MISMATCH',
            `Approval ticket "${highRiskTicket.token}" is bound to task "${boundTaskId || 'unbound'}", not "${snap.id}"`,
            { expectedAction: 'worker_high_risk', token: highRiskTicket.token },
          );
        }

        if (highRiskTicket.status === 'pending') {
          this.resolveTicketSilently(approval, {
            token: highRiskTicket.token,
            decision: 'approve',
            selectedOptionKey: 'approve',
            channel: meta.requestedByChannel ?? highRiskTicket.boundChannel ?? 'cli',
            senderId: meta.requestedBySenderId ?? highRiskTicket.boundSenderId ?? 'cli-local',
            note: cleanPayload.message,
          });
        }

        const consumedTicket = approval.consumeApprovedTicket(
          highRiskTicket.token,
          'worker_high_risk',
        );
        if (
          consumedTicket.selectedOptionKey !== undefined &&
          consumedTicket.selectedOptionKey !== 'approve'
        ) {
          throw new ApprovalRequiredError(
            'ACTION_MISMATCH',
            `Approval ticket "${highRiskTicket.token}" was resolved with option "${consumedTicket.selectedOptionKey}", which does not authorize high-risk execution`,
            { expectedAction: 'worker_high_risk', token: highRiskTicket.token },
          );
        }

        userInput = cleanPayload.message?.trim() || 'Approved: proceed with the operation.';
      } else {
        if (highRiskTicket && highRiskTicket.status === 'pending') {
          this.resolveTicketSilently(approval, {
            token: highRiskTicket.token,
            decision: 'reject',
            selectedOptionKey: 'revise',
            channel: meta.requestedByChannel ?? highRiskTicket.boundChannel ?? 'cli',
            senderId: meta.requestedBySenderId ?? highRiskTicket.boundSenderId ?? 'cli-local',
            note: cleanPayload.message,
          });
        }

        const userMsg = cleanPayload.message?.trim();
        userInput = `User DENIED high-risk operation (decision: reject / deny).${
          userMsg
            ? ` Feedback: ${userMsg}`
            : ' Choose a safe alternative without destructive/out-of-sandbox actions.'
        }`;
      }
    } else {
      userInput =
        cleanPayload.message?.trim() ||
        (cleanPayload.decision === 'revise'
          ? 'Denied: do not execute that operation; take a safer alternative.'
          : 'Approved: proceed with the operation.');
    }

    const updated = this.updateTaskSnapshot(snap.id, {
      state: 'running',
      pendingApprovalToken: null,
      pendingQuestion: null,
    });
    this.emitStateChanged(snap.id, snap.driver, 'awaiting_user_input', 'running');

    if (asyncMode) {
      const immediateSnapshot = cloneJsonSerializable(updated, 'replyToWorkerAsync.return');
      this.scheduleBackgroundDriverTurn(snap.id, async () => {
        await this.executeRunningTurn(snap.id, driver, 'resumeWithInput', userInput);
      });
      return immediateSnapshot;
    }

    return await this.executeRunningTurn(snap.id, driver, 'resumeWithInput', userInput);
  }

  async mergeWorktree(input: {
    taskId: string;
    approvalToken: string;
  }): Promise<WorkerTaskSnapshot> {
    this.assertNotDisposed();
    const cleanInput = cloneJsonSerializable(input, 'mergeWorktree.input');
    this.cancelPendingLinkage(cleanInput.taskId);

    // PHYSICAL SAFETY GATE (`AGENTS.md` §6.1): MUST consume an approved `'worker_merge'` ticket FIRST!
    const approval = this.getApprovalService();
    const consumedTicket = approval.consumeApprovedTicket(
      cleanInput.approvalToken,
      'worker_merge',
    );

    if (
      consumedTicket.selectedOptionKey !== undefined &&
      consumedTicket.selectedOptionKey !== 'merge' &&
      consumedTicket.selectedOptionKey !== 'approve'
    ) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket "${cleanInput.approvalToken}" was resolved with option "${consumedTicket.selectedOptionKey}", which does not authorize merging into base branch`,
        { expectedAction: 'worker_merge', token: cleanInput.approvalToken },
      );
    }

    const boundTaskId =
      typeof consumedTicket.payload.taskId === 'string'
        ? consumedTicket.payload.taskId.trim()
        : '';
    if (!boundTaskId || boundTaskId !== cleanInput.taskId) {
      throw new ApprovalRequiredError(
        'ACTION_MISMATCH',
        `Approval ticket "${cleanInput.approvalToken}" is bound to task "${boundTaskId || 'unbound'}", cannot merge task "${cleanInput.taskId}"`,
        { expectedAction: 'worker_merge', token: cleanInput.approvalToken },
      );
    }

    const snap = this.requireTask(cleanInput.taskId);
    if (!snap.baseRepoPath || !snap.branchName) {
      throw new Error(`Task "${snap.id}" is a non-Git scratch task and has no worktree branch to merge`);
    }
    if (snap.state !== 'awaiting_merge') {
      throw new Error(
        `Task "${snap.id}" is in state "${snap.state}", expected "awaiting_merge"`,
      );
    }

    const meta = this.getRuntimeMeta(snap);
    const baseBranch = snap.diffSummary?.baseBranch ?? meta.baseBranch;

    await this.sandboxManager.mergeWorktreeToBase({
      baseRepoPath: snap.baseRepoPath,
      worktreePath: snap.worktreePath,
      baseBranch,
      worktreeBranch: snap.branchName,
      commitMessage: `kimino(${snap.id}): ${snap.title}`,
    });

    const completed = this.updateTaskSnapshot(snap.id, {
      state: 'completed',
      pendingApprovalToken: null,
      pendingQuestion: null,
      errorMessage: null,
    });

    this.emitStateChanged(snap.id, snap.driver, 'awaiting_merge', 'completed');
    this.emitProgressEvent({
      type: 'completed',
      taskId: snap.id,
      driver: snap.driver,
      summary: `Merged branch ${snap.branchName} into ${baseBranch}`,
      timestamp: this.nowIso(),
    });

    return cloneJsonSerializable(completed, 'mergeWorktree.return');
  }

  async keepWorktreeBranch(taskId: string): Promise<WorkerTaskSnapshot> {
    this.assertNotDisposed();
    assertJsonSerializable(taskId, 'keepWorktreeBranch.taskId');
    this.cancelPendingLinkage(taskId);

    const snap = this.requireTask(taskId);
    const previousState = snap.state;

    await this.sandboxManager.keepBranchAndCleanupWorktree({
      baseRepoPath: snap.baseRepoPath,
      worktreePath: snap.worktreePath,
      worktreeBranch: snap.branchName,
      commitMessage: `kimino(${snap.id}): ${snap.title}`,
    });

    const completed = this.updateTaskSnapshot(snap.id, {
      state: 'completed',
      pendingApprovalToken: null,
      pendingQuestion: null,
    });

    this.emitStateChanged(snap.id, snap.driver, previousState, 'completed');
    this.emitProgressEvent({
      type: 'completed',
      taskId: snap.id,
      driver: snap.driver,
      summary: snap.branchName
        ? `Kept branch ${snap.branchName} for IDE review`
        : `Kept scratch workspace ${snap.worktreePath}`,
      timestamp: this.nowIso(),
    });

    return cloneJsonSerializable(completed, 'keepWorktreeBranch.return');
  }

  async discardWorktree(taskId: string): Promise<WorkerTaskSnapshot> {
    this.assertNotDisposed();
    assertJsonSerializable(taskId, 'discardWorktree.taskId');
    this.cancelPendingLinkage(taskId);

    const snap = this.requireTask(taskId);
    const previousState = snap.state;

    if (snap.pendingApprovalToken) {
      const approval = this.ctx.get(KIMINO_SERVICES.APPROVAL);
      const pendingTicket = approval?.getTicket(snap.pendingApprovalToken);
      if (approval && pendingTicket && pendingTicket.status === 'pending') {
        const meta = this.getRuntimeMeta(snap);
        this.resolveTicketSilently(approval, {
          token: pendingTicket.token,
          decision: 'reject',
          selectedOptionKey: 'cancel',
          channel: meta.requestedByChannel ?? pendingTicket.boundChannel ?? 'cli',
          senderId: meta.requestedBySenderId ?? pendingTicket.boundSenderId ?? 'cli-local',
        });
      }
    }

    if (this.activeTaskIds.has(snap.id) || previousState === 'awaiting_user_input') {
      const driver = this.drivers.get(snap.driver);
      if (driver) {
        await driver.abort(snap.id, snap.remoteSessionId ?? undefined).catch(() => undefined);
      }
      this.activeTaskIds.delete(snap.id);
    }

    await this.sandboxManager.discardSandbox({
      baseRepoPath: snap.baseRepoPath,
      worktreePath: snap.worktreePath,
      worktreeBranch: snap.branchName,
    });

    const cancelled = this.updateTaskSnapshot(snap.id, {
      state: 'cancelled',
      pendingApprovalToken: null,
      pendingQuestion: null,
    });

    if (previousState !== 'cancelled') {
      this.emitStateChanged(snap.id, snap.driver, previousState, 'cancelled');
    }

    return cloneJsonSerializable(cancelled, 'discardWorktree.return');
  }

  subscribeEvents(listener: (event: WorkerProgressEvent) => void): () => void {
    this.assertNotDisposed();
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async waitForBackgroundTasks(): Promise<void> {
    await this.drainBackgroundTasks(this.backgroundDrainTimeoutMs);
  }

  private async executePlanningTurn(
    taskId: string,
    driver: WorkerDriverContract,
    instructionToPlan: string,
  ): Promise<WorkerTaskSnapshot> {
    const snap = this.requireTask(taskId);
    const meta = this.getRuntimeMeta(snap);
    this.activeTaskIds.add(taskId);

    try {
      const planResult = await driver.runPlan(
        {
          taskId,
          cwd: snap.worktreePath,
          instruction: instructionToPlan,
          ...(snap.remoteSessionId ? { remoteSessionId: snap.remoteSessionId } : {}),
          ...(meta.metadata ? { metadata: meta.metadata } : {}),
        },
        (event) => {
          this.handleDriverProgressEvent(taskId, driver.driverId, event, meta);
        },
      );

      const latest = this.taskStore.get(taskId);
      if (!latest || latest.state === 'cancelled' || this.disposed) {
        return cloneJsonSerializable(latest ?? snap, 'executePlanningTurn.cancelled');
      }

      const planSummary = planResult.planSummary?.trim() || 'Read-only planning scan completed.';
      const ticket = this.getApprovalService().createTicket({
        actionType: 'worker_plan',
        summary: `[${driver.driverId}] ${latest.title} 方案待拍板：${truncateText(planSummary, 180)}`,
        payload: {
          taskId,
          projectId: latest.projectId,
          driver: driver.driverId,
          title: latest.title,
        },
        boundChannel: meta.requestedByChannel,
        boundSenderId: meta.requestedBySenderId,
      });

      const updated = this.updateTaskSnapshot(taskId, {
        state: 'awaiting_plan_approval',
        planSummary,
        remoteSessionId: planResult.remoteSessionId ?? latest.remoteSessionId,
        pendingApprovalToken: ticket.token,
        pendingQuestion: null,
        errorMessage: null,
      });

      this.emitStateChanged(taskId, driver.driverId, 'planning', 'awaiting_plan_approval');
      this.emitProgressEvent({
        type: 'plan_ready',
        taskId,
        driver: driver.driverId,
        planSummary,
        approvalToken: ticket.token,
        timestamp: this.nowIso(),
      });
      this.emitProactiveNotification({
        taskId,
        priority: 'P1',
        title: `方案就绪待确认：${latest.title}`,
        body: planSummary,
        preferredChannel: meta.requestedByChannel,
        emotionSticker: 'question_chin',
        pixelStateBadge: 'thinking_question',
        metadata: {
          taskId,
          driver: driver.driverId,
          approvalToken: ticket.token,
          stage: 'plan_ready',
        },
      });

      return cloneJsonSerializable(updated, 'executePlanningTurn.return');
    } catch (error) {
      const latest = this.taskStore.get(taskId);
      if (this.disposed || !latest || latest.state === 'cancelled') {
        return cloneJsonSerializable(latest ?? snap, 'executePlanningTurn.cancelledCatch');
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      const failed = this.updateTaskSnapshot(taskId, {
        state: 'failed',
        pendingApprovalToken: null,
        errorMessage,
      });
      this.emitStateChanged(taskId, driver.driverId, latest?.state ?? 'planning', 'failed');
      this.emitProgressEvent({
        type: 'failed',
        taskId,
        driver: driver.driverId,
        errorMessage,
        timestamp: this.nowIso(),
      });
      return cloneJsonSerializable(failed, 'executePlanningTurn.failed');
    } finally {
      this.activeTaskIds.delete(taskId);
    }
  }

  private async executeRunningTurn(
    taskId: string,
    driver: WorkerDriverContract,
    mode: 'runExecute' | 'resumeWithInput',
    userInput?: string,
  ): Promise<WorkerTaskSnapshot> {
    const snap = this.requireTask(taskId);
    const meta = this.getRuntimeMeta(snap);
    this.activeTaskIds.add(taskId);
    let suspendedForInput = false;

    const onDriverEvent = (event: WorkerProgressEvent): void => {
      if (event.type === 'question_asked' || event.type === 'high_risk_approval_needed') {
        suspendedForInput = true;
      }
      this.handleDriverProgressEvent(taskId, driver.driverId, event, meta);
    };

    try {
      const execInput = {
        taskId,
        cwd: snap.worktreePath,
        instruction: snap.instruction,
        ...(snap.remoteSessionId ? { remoteSessionId: snap.remoteSessionId } : {}),
        ...(snap.planSummary ? { planSummary: snap.planSummary } : {}),
        ...(meta.metadata ? { metadata: meta.metadata } : {}),
      };

      const execResult =
        mode === 'resumeWithInput'
          ? await driver.resumeWithInput(
              { ...execInput, userInput: userInput ?? '' },
              onDriverEvent,
            )
          : await driver.runExecute(execInput, onDriverEvent);

      const latest = this.taskStore.get(taskId);
      if (!latest || latest.state === 'cancelled' || this.disposed) {
        return cloneJsonSerializable(latest ?? snap, 'executeRunningTurn.cancelled');
      }

      const resolvedSessionId = execResult.remoteSessionId ?? latest.remoteSessionId;

      if (suspendedForInput || latest.state === 'awaiting_user_input') {
        const paused = this.updateTaskSnapshot(taskId, {
          remoteSessionId: resolvedSessionId,
        });
        return cloneJsonSerializable(paused, 'executeRunningTurn.suspended');
      }

      if (latest.baseRepoPath && latest.branchName) {
        const diffSummary = await this.sandboxManager.finalizeAndComputeDiff({
          worktreePath: latest.worktreePath,
          baseBranch: meta.baseBranch,
          worktreeBranch: latest.branchName,
          commitMessage: `kimino(${taskId}): ${latest.title}`,
          verifyCommands: meta.verifyCommands,
        });

        const mergeSummaryText = `[${driver.driverId}] ${latest.title} 完工（${diffSummary.filesChanged} 个文件变更，+${diffSummary.totalAdditions}/-${diffSummary.totalDeletions}，校验${diffSummary.checksPassed ? '通过' : '失败'}）`;
        const mergeTicket = this.getApprovalService().createTicket({
          actionType: 'worker_merge',
          summary: mergeSummaryText,
          payload: {
            taskId,
            projectId: latest.projectId,
            driver: driver.driverId,
            worktreeBranch: latest.branchName,
            baseBranch: diffSummary.baseBranch,
            filesChanged: diffSummary.filesChanged,
            checksPassed: diffSummary.checksPassed,
          },
          boundChannel: meta.requestedByChannel,
          boundSenderId: meta.requestedBySenderId,
        });

        const awaitingMerge = this.updateTaskSnapshot(taskId, {
          state: 'awaiting_merge',
          remoteSessionId: resolvedSessionId,
          diffSummary,
          pendingApprovalToken: mergeTicket.token,
          pendingQuestion: null,
          errorMessage: null,
        });

        this.emitStateChanged(taskId, driver.driverId, 'running', 'awaiting_merge');
        this.emitProgressEvent({
          type: 'merge_ready',
          taskId,
          driver: driver.driverId,
          diffSummary,
          approvalToken: mergeTicket.token,
          timestamp: this.nowIso(),
        });
        this.emitProactiveNotification({
          taskId,
          priority: 'P1',
          title: `编码完工待合入：${latest.title}`,
          body: `${execResult.summary || mergeSummaryText}\n分支：${latest.branchName} (+${diffSummary.totalAdditions}/-${diffSummary.totalDeletions})`,
          preferredChannel: meta.requestedByChannel,
          emotionSticker: diffSummary.checksPassed ? 'happy_clap' : 'question_chin',
          pixelStateBadge: diffSummary.checksPassed ? 'jumping_celebrate' : 'thinking_question',
          metadata: {
            taskId,
            driver: driver.driverId,
            approvalToken: mergeTicket.token,
            checksPassed: diffSummary.checksPassed,
            stage: 'merge_ready',
          },
        });

        return cloneJsonSerializable(awaitingMerge, 'executeRunningTurn.awaitingMerge');
      }

      // Scratch / non-git execution completes directly
      if (meta.verifyCommands.length > 0) {
        await this.sandboxManager.runVerifyCommands(latest.worktreePath, meta.verifyCommands);
      }

      const summaryText = execResult.summary?.trim() || `Completed task "${latest.title}".`;
      const completed = this.updateTaskSnapshot(taskId, {
        state: 'completed',
        remoteSessionId: resolvedSessionId,
        pendingApprovalToken: null,
        pendingQuestion: null,
        errorMessage: null,
      });

      this.emitStateChanged(taskId, driver.driverId, 'running', 'completed');
      this.emitProgressEvent({
        type: 'completed',
        taskId,
        driver: driver.driverId,
        summary: summaryText,
        timestamp: this.nowIso(),
      });
      this.emitProactiveNotification({
        taskId,
        priority: 'P1',
        title: `任务已完成：${latest.title}`,
        body: summaryText,
        preferredChannel: meta.requestedByChannel,
        emotionSticker: 'happy_clap',
        pixelStateBadge: 'jumping_celebrate',
        metadata: {
          taskId,
          driver: driver.driverId,
          stage: 'completed',
        },
      });

      return cloneJsonSerializable(completed, 'executeRunningTurn.completed');
    } catch (error) {
      const latest = this.taskStore.get(taskId);
      if (this.disposed || !latest || latest.state === 'cancelled') {
        return cloneJsonSerializable(latest ?? snap, 'executeRunningTurn.cancelledCatch');
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      const failed = this.updateTaskSnapshot(taskId, {
        state: 'failed',
        pendingApprovalToken: null,
        errorMessage,
      });
      this.emitStateChanged(taskId, driver.driverId, latest?.state ?? 'running', 'failed');
      this.emitProgressEvent({
        type: 'failed',
        taskId,
        driver: driver.driverId,
        errorMessage,
        timestamp: this.nowIso(),
      });
      return cloneJsonSerializable(failed, 'executeRunningTurn.failed');
    } finally {
      this.activeTaskIds.delete(taskId);
    }
  }

  private handleDriverProgressEvent(
    taskId: string,
    driverId: WorkerDriverId,
    rawEvent: WorkerProgressEvent,
    meta: TaskRuntimeContext,
  ): void {
    if (this.disposed) {
      return;
    }
    const cleanEvent = cloneJsonSerializable(rawEvent, 'driver.progressEvent');
    const current = this.taskStore.get(taskId);
    if (!current || current.state === 'cancelled') {
      return;
    }

    if (cleanEvent.type === 'question_asked') {
      const previousState = current.state;
      this.updateTaskSnapshot(taskId, {
        state: 'awaiting_user_input',
        pendingQuestion: cleanEvent.question,
        pendingApprovalToken: cleanEvent.approvalToken ?? null,
      });
      if (previousState !== 'awaiting_user_input') {
        this.emitStateChanged(taskId, driverId, previousState, 'awaiting_user_input');
      }
      this.emitProgressEvent(cleanEvent);
      this.emitProactiveNotification({
        taskId,
        priority: 'P0',
        title: `编码代理提问：${current.title}`,
        body: cleanEvent.question,
        preferredChannel: meta.requestedByChannel,
        emotionSticker: 'question_chin',
        pixelStateBadge: 'thinking_question',
        metadata: {
          taskId,
          driver: driverId,
          ...(cleanEvent.options ? { options: cleanEvent.options } : {}),
          stage: 'question_asked',
        },
      });
      return;
    }

    if (cleanEvent.type === 'high_risk_approval_needed') {
      const approval = this.getApprovalService();
      let ticketToken = cleanEvent.approvalToken;
      const existingTicket = ticketToken ? approval.getTicket(ticketToken) : undefined;
      if (!existingTicket) {
        const createdTicket = approval.createTicket({
          actionType: 'worker_high_risk',
          summary: `[${driverId}] ${current.title} 申请执行高危操作：${truncateText(cleanEvent.operationSummary, 180)}`,
          payload: {
            taskId,
            driver: driverId,
            operationSummary: cleanEvent.operationSummary,
          },
          boundChannel: meta.requestedByChannel,
          boundSenderId: meta.requestedBySenderId,
        });
        ticketToken = createdTicket.token;
      }

      const previousState = current.state;
      this.updateTaskSnapshot(taskId, {
        state: 'awaiting_user_input',
        pendingQuestion: cleanEvent.operationSummary,
        pendingApprovalToken: ticketToken,
      });
      if (previousState !== 'awaiting_user_input') {
        this.emitStateChanged(taskId, driverId, previousState, 'awaiting_user_input');
      }

      const enrichedEvent: WorkerProgressEvent = {
        ...cleanEvent,
        approvalToken: ticketToken,
      };
      this.emitProgressEvent(enrichedEvent);
      this.emitProactiveNotification({
        taskId,
        priority: 'P0',
        title: `高危操作需授权：${current.title}`,
        body: cleanEvent.operationSummary,
        preferredChannel: meta.requestedByChannel,
        emotionSticker: 'protest_pout',
        pixelStateBadge: 'protest_alert',
        metadata: {
          taskId,
          driver: driverId,
          approvalToken: ticketToken,
          stage: 'high_risk_approval_needed',
        },
      });
      return;
    }

    this.emitProgressEvent(cleanEvent);
  }

  private onApprovalResolved(ticket: ApprovalTicket): void {
    if (this.disposed || this.suppressAutoLinkageTokens.has(ticket.token)) {
      return;
    }
    if (
      ticket.actionType !== 'worker_plan' &&
      ticket.actionType !== 'worker_high_risk' &&
      ticket.actionType !== 'worker_merge'
    ) {
      return;
    }

    const payloadTaskId =
      typeof ticket.payload.taskId === 'string' ? ticket.payload.taskId : undefined;
    if (!payloadTaskId) {
      return;
    }

    const snap = this.taskStore.get(payloadTaskId);
    if (!snap || snap.pendingApprovalToken !== ticket.token) {
      return;
    }

    const entry = { token: ticket.token, cancelled: false };
    this.pendingLinkage.set(payloadTaskId, entry);

    queueMicrotask(() => {
      if (this.disposed || entry.cancelled) {
        return;
      }
      if (this.pendingLinkage.get(payloadTaskId) === entry) {
        this.pendingLinkage.delete(payloadTaskId);
      }
      this.enqueueBackgroundExecution('approval-linkage', () =>
        this.runResolvedApprovalLinkage(payloadTaskId, ticket),
      );
    });
  }

  private async runResolvedApprovalLinkage(
    taskId: string,
    ticket: ApprovalTicket,
  ): Promise<void> {
    const snap = this.taskStore.get(taskId);
    if (!snap || snap.pendingApprovalToken !== ticket.token) {
      return;
    }

    if (ticket.actionType === 'worker_plan' && snap.state === 'awaiting_plan_approval') {
      const optionKey = ticket.selectedOptionKey;
      const decision: 'approve' | 'revise' | 'cancel' =
        ticket.status === 'approved' || optionKey === 'approve'
          ? 'approve'
          : optionKey === 'revise'
            ? 'revise'
            : 'cancel';
      await this.submitPlanDecision({
        taskId,
        decision,
        feedback: ticket.resolutionNote,
        approvalToken: ticket.token,
      });
      return;
    }

    if (ticket.actionType === 'worker_high_risk' && snap.state === 'awaiting_user_input') {
      const optionKey = ticket.selectedOptionKey;
      if (optionKey === 'cancel') {
        await this.discardWorktree(taskId);
        return;
      }
      const decision = ticket.status === 'approved' ? 'approve' : 'revise';
      await this.replyToWorker({
        taskId,
        decision,
        approvalToken: ticket.token,
        message: ticket.resolutionNote,
      });
      return;
    }

    if (ticket.actionType === 'worker_merge' && snap.state === 'awaiting_merge') {
      const optionKey = ticket.selectedOptionKey;
      if (ticket.status === 'approved' && optionKey === 'keep_branch') {
        this.getApprovalService().consumeApprovedTicket(ticket.token, 'worker_merge');
        await this.keepWorktreeBranch(taskId);
        return;
      }
      if (ticket.status === 'approved') {
        await this.mergeWorktree({
          taskId,
          approvalToken: ticket.token,
        });
        return;
      }
      await this.discardWorktree(taskId);
    }
  }

  private cancelPendingLinkage(taskId: string): void {
    const entry = this.pendingLinkage.get(taskId);
    if (entry) {
      entry.cancelled = true;
      this.pendingLinkage.delete(taskId);
    }
  }

  private resolveTicketSilently(
    approval: ApprovalServiceContract,
    input: {
      token: string;
      decision?: 'approve' | 'reject';
      selectedOptionKey: string;
      channel: ChannelId;
      senderId: string;
      note?: string;
    },
  ): void {
    this.suppressAutoLinkageTokens.add(input.token);
    try {
      approval.resolveByCallback(input);
    } finally {
      this.suppressAutoLinkageTokens.delete(input.token);
    }
  }

  private scheduleBackgroundDriverTurn(
    taskId: string,
    turnRunner: () => Promise<unknown>,
  ): void {
    this.activeTaskIds.add(taskId);
    this.enqueueBackgroundExecution(`task:${taskId}`, async () => {
      await Promise.resolve();
      const latest = this.taskStore.get(taskId);
      if (this.disposed || !latest || latest.state === 'cancelled') {
        this.activeTaskIds.delete(taskId);
        return;
      }
      await turnRunner();
    });
  }

  private enqueueBackgroundExecution(
    label: string,
    runner: () => Promise<unknown>,
  ): void {
    let trackedPromise!: Promise<void>;
    trackedPromise = (async () => {
      try {
        await runner();
      } catch (err) {
        if (!this.disposed) {
          this.ctx
            .get(KIMINO_SERVICES.HEALTH)
            ?.reportDegraded(`worker-supervisor:${label}`, err);
        }
      }
    })().finally(() => {
      this.inFlightBackgroundTasks.delete(trackedPromise);
    });
    this.inFlightBackgroundTasks.add(trackedPromise);
  }

  private async drainBackgroundTasks(timeoutMs: number): Promise<void> {
    if (this.inFlightBackgroundTasks.size === 0) {
      return;
    }

    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.inFlightBackgroundTasks.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      const snapshot = Array.from(this.inFlightBackgroundTasks);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(snapshot),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  }

  private updateTaskSnapshot(
    taskId: string,
    patch: Partial<Omit<WorkerTaskSnapshot, 'id' | 'createdAt'>>,
  ): WorkerTaskSnapshot {
    const existing = this.requireTask(taskId);
    const merged: WorkerTaskSnapshot = {
      ...existing,
      ...patch,
      updatedAt: this.nowIso(),
    };
    return this.taskStore.save(merged);
  }

  private emitStateChanged(
    taskId: string,
    driver: WorkerDriverId,
    previousState: WorkerTaskState | null,
    state: WorkerTaskState,
  ): void {
    this.emitProgressEvent({
      type: 'state_changed',
      taskId,
      driver,
      previousState,
      state,
      timestamp: this.nowIso(),
    });
  }

  private emitProgressEvent(event: WorkerProgressEvent): void {
    if (this.disposed) {
      return;
    }
    const validated = cloneJsonSerializable(event, 'WorkerProgressEvent');
    this.ctx.emit('kimino/worker-progress', validated);
    for (const listener of this.eventListeners) {
      try {
        listener(cloneJsonSerializable(validated, 'WorkerProgressEvent.listener'));
      } catch (err) {
        this.ctx
          .get(KIMINO_SERVICES.HEALTH)
          ?.reportDegraded('worker-supervisor:event-listener', err);
      }
    }
  }

  private emitProactiveNotification(input: {
    taskId: string;
    priority: ProactiveNotificationCandidate['priority'];
    title: string;
    body: string;
    preferredChannel?: ChannelId;
    emotionSticker?: ProactiveNotificationCandidate['emotionSticker'];
    pixelStateBadge?: ProactiveNotificationCandidate['pixelStateBadge'];
    metadata?: JsonObject;
  }): void {
    if (this.disposed) {
      return;
    }
    const candidate: ProactiveNotificationCandidate = {
      id: `pro_wrk_${input.taskId}_${Date.now()}`,
      priority: input.priority,
      category: 'worker',
      title: input.title,
      body: input.body,
      ...(input.preferredChannel ? { preferredChannel: input.preferredChannel } : {}),
      ...(input.emotionSticker ? { emotionSticker: input.emotionSticker } : {}),
      ...(input.pixelStateBadge ? { pixelStateBadge: input.pixelStateBadge } : {}),
      createdAt: this.nowIso(),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    const clean = cloneJsonSerializable(candidate, 'ProactiveNotificationCandidate');
    this.ctx.emit('kimino/proactive-candidate', clean);
  }

  private getRuntimeMeta(snap: WorkerTaskSnapshot): TaskRuntimeContext {
    const cached = this.runtimeMeta.get(snap.id);
    if (cached) {
      return cached;
    }
    const project = snap.projectId ? this.projectRegistry.getProject(snap.projectId) : undefined;
    const hydrated: TaskRuntimeContext = {
      baseBranch: snap.diffSummary?.baseBranch ?? project?.defaultBranch ?? 'main',
      verifyCommands: project ? [...project.verifyCommands] : [],
    };
    this.runtimeMeta.set(snap.id, hydrated);
    return hydrated;
  }

  private requireTask(taskId: string): WorkerTaskSnapshot {
    const snap = this.taskStore.get(taskId);
    if (!snap) {
      throw new Error(`Worker task not found: "${taskId}"`);
    }
    return snap;
  }

  private requireDriver(driverId: WorkerDriverId): WorkerDriverContract {
    const driver = this.drivers.get(driverId);
    if (!driver) {
      throw new Error(`Worker driver "${driverId}" is not currently registered`);
    }
    return driver;
  }

  private getApprovalService(): ApprovalServiceContract {
    const approval = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    if (!approval) {
      throw new Error('kimino.approval service is required by WorkerSupervisorService');
    }
    return approval;
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('WorkerSupervisorService has been disposed');
    }
  }

  private async disposeService(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const entry of this.pendingLinkage.values()) {
      entry.cancelled = true;
    }
    this.pendingLinkage.clear();
    this.eventListeners.clear();

    const activeIds = Array.from(this.activeTaskIds);
    this.activeTaskIds.clear();

    await Promise.all(
      activeIds.map(async (taskId) => {
        const snap = this.taskStore.get(taskId);
        const driver = snap ? this.drivers.get(snap.driver) : undefined;
        if (driver) {
          await driver.abort(taskId, snap?.remoteSessionId ?? undefined).catch(() => undefined);
        }
      }),
    );

    await this.drainBackgroundTasks(this.backgroundDrainTimeoutMs);

    this.drivers.clear();
    this.runtimeMeta.clear();
    this.taskStore.clearMemory();
  }
}
