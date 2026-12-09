import type { JsonObject } from './common.js';

/**
 * External coding agent drivers (`agy` / `codex` / `cc`).
 * Everything crossing `WorkerBridgeService` MUST remain pure JSON-serializable
 * (`AGENTS.md` Section 5 & `ARCHITECTURE.md` Section 1.5 / 4.5).
 */
export const WORKER_DRIVER_IDS = ['agy', 'codex', 'cc'] as const;
export type WorkerDriverId = (typeof WORKER_DRIVER_IDS)[number];

export const WORKER_TASK_STATES = [
  'planning',
  'awaiting_plan_approval',
  'running',
  'awaiting_user_input',
  'awaiting_merge',
  'completed',
  'failed',
  'cancelled',
] as const;

export type WorkerTaskState = (typeof WORKER_TASK_STATES)[number];

export const WORKER_SUPERVISION_POLICIES = [
  'two_touch',
  'strict_relay',
  'direct_edit',
] as const;

export type WorkerSupervisionPolicy = (typeof WORKER_SUPERVISION_POLICIES)[number];

export interface WorkerProjectDescriptor {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  preferredDriver: WorkerDriverId;
  policy: WorkerSupervisionPolicy;
  verifyCommands: string[];
}

export interface WorkerDelegateRequest {
  projectId?: string;
  adHocScratch?: boolean;
  driver?: WorkerDriverId;
  title: string;
  instruction: string;
  policy?: WorkerSupervisionPolicy;
  requestedByChannel?: string;
  requestedBySenderId?: string;
  metadata?: JsonObject;
}

export interface WorkerDiffFileStat {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

export interface WorkerVerificationOutput {
  command: string;
  exitCode: number;
  summary: string;
}

export interface WorkerDiffSummary {
  baseBranch: string;
  worktreeBranch: string;
  filesChanged: number;
  totalAdditions: number;
  totalDeletions: number;
  files: WorkerDiffFileStat[];
  checksPassed: boolean;
  checkOutputs: WorkerVerificationOutput[];
}

export interface WorkerTaskSnapshot {
  id: string;
  projectId: string | null;
  driver: WorkerDriverId;
  state: WorkerTaskState;
  policy: WorkerSupervisionPolicy;
  title: string;
  instruction: string;
  baseRepoPath: string | null;
  worktreePath: string;
  branchName: string | null;
  remoteSessionId: string | null;
  planSummary: string | null;
  diffSummary: WorkerDiffSummary | null;
  pendingApprovalToken: string | null;
  pendingQuestion: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerUserReplyPayload {
  taskId: string;
  message?: string;
  approvalToken?: string;
  decision?: 'approve' | 'revise' | 'keep_branch' | 'merge' | 'cancel';
}

export type WorkerProgressEvent =
  | {
      type: 'state_changed';
      taskId: string;
      driver: WorkerDriverId;
      previousState: WorkerTaskState | null;
      state: WorkerTaskState;
      timestamp: string;
    }
  | {
      type: 'thought_delta';
      taskId: string;
      driver: WorkerDriverId;
      delta: string;
      timestamp: string;
    }
  | {
      type: 'tool_activity';
      taskId: string;
      driver: WorkerDriverId;
      toolName: string;
      summary: string;
      timestamp: string;
    }
  | {
      type: 'plan_ready';
      taskId: string;
      driver: WorkerDriverId;
      planSummary: string;
      approvalToken: string;
      timestamp: string;
    }
  | {
      type: 'question_asked';
      taskId: string;
      driver: WorkerDriverId;
      question: string;
      options?: string[];
      approvalToken?: string;
      timestamp: string;
    }
  | {
      type: 'high_risk_approval_needed';
      taskId: string;
      driver: WorkerDriverId;
      operationSummary: string;
      approvalToken: string;
      timestamp: string;
    }
  | {
      type: 'merge_ready';
      taskId: string;
      driver: WorkerDriverId;
      diffSummary: WorkerDiffSummary;
      approvalToken: string;
      timestamp: string;
    }
  | {
      type: 'completed';
      taskId: string;
      driver: WorkerDriverId;
      summary: string;
      timestamp: string;
    }
  | {
      type: 'failed';
      taskId: string;
      driver: WorkerDriverId;
      errorMessage: string;
      timestamp: string;
    };

export interface WorkerDriverExecutionInput {
  taskId: string;
  cwd: string;
  instruction: string;
  remoteSessionId?: string;
  planSummary?: string;
  metadata?: JsonObject;
}

export interface WorkerDriverExecutionOutput {
  remoteSessionId?: string;
  summary: string;
}

/**
 * Pluggable driver contract implemented by `@kimino/worker-driver-agy`,
 * `@kimino/worker-driver-codex`, and `@kimino/worker-driver-cc`.
 */
export interface WorkerDriverContract {
  readonly driverId: WorkerDriverId;
  isAvailable(): Promise<boolean>;
  runPlan(
    input: WorkerDriverExecutionInput,
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<{ remoteSessionId?: string; planSummary: string }>;
  runExecute(
    input: WorkerDriverExecutionInput,
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<WorkerDriverExecutionOutput>;
  resumeWithInput(
    input: WorkerDriverExecutionInput & { userInput: string },
    onEvent: (event: WorkerProgressEvent) => void,
  ): Promise<WorkerDriverExecutionOutput>;
  abort(taskId: string, remoteSessionId?: string): Promise<void>;
}

/**
 * `kimino.workers` — Pure JSON-serializable RPC boundary for heavy coding agent supervision.
 */
export interface WorkerBridgeService {
  registerDriver(driver: WorkerDriverContract): () => void;
  unregisterDriver(driverId: WorkerDriverId): boolean;
  listProjects(): Promise<WorkerProjectDescriptor[]>;
  delegateTask(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot>;
  getTask(taskId: string): Promise<WorkerTaskSnapshot | null>;
  listTasks(filter?: {
    states?: WorkerTaskState[];
    projectId?: string;
  }): Promise<WorkerTaskSnapshot[]>;
  submitPlanDecision(input: {
    taskId: string;
    decision: 'approve' | 'revise' | 'cancel';
    feedback?: string;
    approvalToken?: string;
  }): Promise<WorkerTaskSnapshot>;
  replyToWorker(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot>;
  /** Hard safety boundary: MUST consume an approved `'worker_merge'` `ApprovalTicket`. */
  mergeWorktree(input: {
    taskId: string;
    approvalToken: string;
  }): Promise<WorkerTaskSnapshot>;
  keepWorktreeBranch(taskId: string): Promise<WorkerTaskSnapshot>;
  discardWorktree(taskId: string): Promise<WorkerTaskSnapshot>;
  subscribeEvents(listener: (event: WorkerProgressEvent) => void): () => void;
}
