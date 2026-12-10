import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import {
  WorkerSupervisorService,
  type WorkerSupervisorOptions,
} from './supervisor-service.js';

export const PACKAGE_NAME = '@kimino/worker-supervisor' as const;
export const PLUGIN_NAME = 'worker-supervisor' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.APPROVAL] as const;

export type WorkerSupervisorPluginOptions = WorkerSupervisorOptions;

export function apply(ctx: Context, options: WorkerSupervisorPluginOptions = {}): void {
  new WorkerSupervisorService(ctx, options);
}

/**
 * `WorkerSupervisorPlugin` — `Cordis` plugin registering `kimino.workers`
 * (`WorkerBridgeService`): pure JSON-serializable boundary enforcement,
 * project registry & smart driver routing, `git worktree` / `scratch` sandbox
 * isolation, physical `worker_merge` approval gate, and Two-Touch state machine.
 */
export const WorkerSupervisorPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default WorkerSupervisorPlugin;

export {
  WorkerSerializationError,
  assertJsonSerializable,
  cloneJsonSerializable,
  isJsonSerializable,
} from './json-guard.js';

export {
  checkBinaryAvailable,
  terminateChildProcess,
  runProcessCapture,
  summarizeCommandOutput,
  type ExecCommandOptions,
  type ExecCommandResult,
} from './process-utils.js';

export {
  ProjectRegistry,
  inferDriverFromSemantics,
  type ProjectRegistryOptions,
} from './project-registry.js';

export {
  WorkerMergeConflictError,
  WorktreeSandboxManager,
  type WorktreeSandboxManagerOptions,
  type GitWorktreeAllocation,
} from './worktree-manager.js';

export {
  KIMINO_STORAGE_SERVICE_TOKEN,
  WorkerTaskStore,
  type WorkerSqliteStatementLike,
  type WorkerSqliteDatabaseLike,
  type WorkerStorageServiceLike,
} from './task-store.js';

export {
  WorkerSupervisorService,
  isAsyncCapableWorkerBridge,
  type AsyncCapableWorkerBridgeService,
  type WorkerPlanDecisionInput,
  type WorkerSupervisorAsyncMethods,
  type WorkerSupervisorOptions,
} from './supervisor-service.js';
