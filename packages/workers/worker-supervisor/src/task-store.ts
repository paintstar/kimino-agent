import type {
  Context,
  WorkerDiffSummary,
  WorkerDriverId,
  WorkerSupervisionPolicy,
  WorkerTaskSnapshot,
  WorkerTaskState,
} from '@kimino/core';
import { cloneJsonSerializable } from './json-guard.js';

export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

export interface WorkerSqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface WorkerSqliteDatabaseLike {
  readonly open: boolean;
  prepare(sql: string): WorkerSqliteStatementLike;
}

export interface WorkerStorageServiceLike {
  readonly isOpen: boolean;
  readonly db: WorkerSqliteDatabaseLike;
}

interface SqliteWorkerTaskRow {
  id: string;
  project_id: string | null;
  driver: WorkerDriverId;
  state: WorkerTaskState;
  policy: WorkerSupervisionPolicy;
  title: string;
  instruction: string;
  base_repo_path: string | null;
  worktree_path: string;
  branch_name: string | null;
  remote_session_id: string | null;
  plan_summary: string | null;
  diff_summary: string | null;
  pending_approval_token: string | null;
  pending_question: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function rowToSnapshot(row: SqliteWorkerTaskRow): WorkerTaskSnapshot {
  let parsedDiff: WorkerDiffSummary | null = null;
  if (row.diff_summary) {
    try {
      parsedDiff = JSON.parse(row.diff_summary) as WorkerDiffSummary;
    } catch {
      parsedDiff = null;
    }
  }

  return {
    id: row.id,
    projectId: row.project_id,
    driver: row.driver,
    state: row.state,
    policy: row.policy,
    title: row.title,
    instruction: row.instruction,
    baseRepoPath: row.base_repo_path,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    remoteSessionId: row.remote_session_id,
    planSummary: row.plan_summary,
    diffSummary: parsedDiff,
    pendingApprovalToken: row.pending_approval_token,
    pendingQuestion: row.pending_question,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Dual-backed persistence store for `worker_tasks`:
 * - Automatically persists to SQLite (`kimino.storage` -> `worker_tasks` table) when mounted.
 * - Seamlessly falls back to an in-memory `Map` for standalone unit tests without `@kimino/storage-local`.
 */
export class WorkerTaskStore {
  private readonly ctx: Context;
  private readonly memoryTasks = new Map<string, WorkerTaskSnapshot>();
  private readonly order: string[] = [];
  private syncedStorageRef: WorkerStorageServiceLike | null = null;

  constructor(ctx: Context) {
    this.ctx = ctx;
    this.ensureStorageSynced();
  }

  save(snapshot: WorkerTaskSnapshot): WorkerTaskSnapshot {
    const clean = cloneJsonSerializable(snapshot, 'WorkerTaskSnapshot');
    if (!this.memoryTasks.has(clean.id)) {
      this.order.push(clean.id);
    }
    this.memoryTasks.set(clean.id, clean);

    const storage = this.ensureStorageSynced();
    if (storage) {
      this.upsertRow(storage, clean);
    }
    return cloneJsonSerializable(clean, 'WorkerTaskSnapshot');
  }

  get(taskId: string): WorkerTaskSnapshot | null {
    const storage = this.ensureStorageSynced();
    if (storage) {
      const row = storage.db
        .prepare('SELECT * FROM worker_tasks WHERE id = ?')
        .get(taskId) as SqliteWorkerTaskRow | undefined;
      if (row) {
        const hydrated = rowToSnapshot(row);
        if (!this.memoryTasks.has(hydrated.id)) {
          this.order.push(hydrated.id);
        }
        this.memoryTasks.set(hydrated.id, hydrated);
        return cloneJsonSerializable(hydrated, 'WorkerTaskSnapshot');
      }
      return null;
    }

    const hit = this.memoryTasks.get(taskId);
    return hit ? cloneJsonSerializable(hit, 'WorkerTaskSnapshot') : null;
  }

  list(filter?: {
    states?: WorkerTaskState[];
    projectId?: string;
  }): WorkerTaskSnapshot[] {
    const storage = this.ensureStorageSynced();
    let allTasks: WorkerTaskSnapshot[];

    if (storage) {
      const rows = storage.db
        .prepare('SELECT * FROM worker_tasks ORDER BY created_at ASC, rowid ASC')
        .all() as SqliteWorkerTaskRow[];
      allTasks = rows.map(rowToSnapshot);
      for (const snap of allTasks) {
        if (!this.memoryTasks.has(snap.id)) {
          this.order.push(snap.id);
        }
        this.memoryTasks.set(snap.id, snap);
      }
    } else {
      allTasks = [];
      for (const id of this.order) {
        const item = this.memoryTasks.get(id);
        if (item) {
          allTasks.push(item);
        }
      }
    }

    const stateSet = filter?.states && filter.states.length > 0 ? new Set(filter.states) : null;
    const results = allTasks.filter((task) => {
      if (stateSet && !stateSet.has(task.state)) {
        return false;
      }
      if (filter?.projectId !== undefined && task.projectId !== filter.projectId) {
        return false;
      }
      return true;
    });

    return cloneJsonSerializable(results, 'WorkerTaskSnapshot[]');
  }

  clearMemory(): void {
    this.memoryTasks.clear();
    this.order.length = 0;
    this.syncedStorageRef = null;
  }

  private resolveStorage(): WorkerStorageServiceLike | null {
    const candidate = (
      this.ctx as unknown as { get(name: string): WorkerStorageServiceLike | undefined }
    ).get(KIMINO_STORAGE_SERVICE_TOKEN);
    if (
      candidate &&
      typeof candidate === 'object' &&
      candidate.isOpen === true &&
      candidate.db &&
      candidate.db.open === true
    ) {
      return candidate;
    }
    return null;
  }

  private ensureStorageSynced(): WorkerStorageServiceLike | null {
    const storage = this.resolveStorage();
    if (!storage) {
      this.syncedStorageRef = null;
      return null;
    }

    if (this.syncedStorageRef === storage) {
      return storage;
    }

    this.syncedStorageRef = storage;

    // Load existing rows from SQLite first
    const existingRows = storage.db
      .prepare('SELECT * FROM worker_tasks ORDER BY created_at ASC, rowid ASC')
      .all() as SqliteWorkerTaskRow[];
    const persistedIds = new Set<string>();
    for (const row of existingRows) {
      persistedIds.add(row.id);
      if (!this.memoryTasks.has(row.id)) {
        this.order.push(row.id);
        this.memoryTasks.set(row.id, rowToSnapshot(row));
      }
    }

    // Flush any tasks created in-memory before `kimino.storage` mounted
    for (const [id, snapshot] of this.memoryTasks.entries()) {
      if (!persistedIds.has(id)) {
        this.upsertRow(storage, snapshot);
      }
    }

    return storage;
  }

  private upsertRow(storage: WorkerStorageServiceLike, snap: WorkerTaskSnapshot): void {
    storage.db
      .prepare(
        `INSERT INTO worker_tasks (
          id, project_id, driver, state, policy, title, instruction,
          base_repo_path, worktree_path, branch_name, remote_session_id,
          plan_summary, diff_summary, pending_approval_token, pending_question,
          error_message, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          project_id = excluded.project_id,
          driver = excluded.driver,
          state = excluded.state,
          policy = excluded.policy,
          title = excluded.title,
          instruction = excluded.instruction,
          base_repo_path = excluded.base_repo_path,
          worktree_path = excluded.worktree_path,
          branch_name = excluded.branch_name,
          remote_session_id = excluded.remote_session_id,
          plan_summary = excluded.plan_summary,
          diff_summary = excluded.diff_summary,
          pending_approval_token = excluded.pending_approval_token,
          pending_question = excluded.pending_question,
          error_message = excluded.error_message,
          updated_at = excluded.updated_at`,
      )
      .run(
        snap.id,
        snap.projectId,
        snap.driver,
        snap.state,
        snap.policy,
        snap.title,
        snap.instruction,
        snap.baseRepoPath,
        snap.worktreePath,
        snap.branchName,
        snap.remoteSessionId,
        snap.planSummary,
        snap.diffSummary ? JSON.stringify(snap.diffSummary) : null,
        snap.pendingApprovalToken,
        snap.pendingQuestion,
        snap.errorMessage,
        snap.createdAt,
        snap.updatedAt,
      );
  }
}
