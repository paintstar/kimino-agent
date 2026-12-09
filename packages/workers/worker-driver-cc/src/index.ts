import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
  type KiminoConfig,
} from '@kimino/core';
import {
  CcWorkerDriver,
  createCcDriverOptionsFromConfig,
  type CcWorkerDriverOptions,
} from './cc-driver.js';

export const PACKAGE_NAME = '@kimino/worker-driver-cc' as const;
export const PLUGIN_NAME = 'worker-driver-cc' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.WORKERS] as const;

export interface CcWorkerDriverPluginOptions extends CcWorkerDriverOptions {
  config?: KiminoConfig;
}

export function apply(ctx: Context, options: CcWorkerDriverPluginOptions = {}): void {
  const workers = ctx.get(KIMINO_SERVICES.WORKERS);
  if (!workers) {
    throw new Error('CcWorkerDriverPlugin requires kimino.workers service');
  }
  const cfg = options.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  const driver = new CcWorkerDriver(createCcDriverOptionsFromConfig(cfg, options));
  const unregister = workers.registerDriver(driver);

  ctx.effect(() => {
    return async () => {
      unregister();
      await driver.dispose();
    };
  }, 'worker-driver-cc:lifecycle');
}

/**
 * `CcWorkerDriverPlugin` — `Cordis` plugin registering the Claude Code (`cc`)
 * coding agent driver (`@anthropic-ai/claude-agent-sdk` with `canUseTool` permission
 * relay + `claude -p --input-format stream-json --output-format stream-json` CLI fallback)
 * onto `kimino.workers`.
 */
export const CcWorkerDriverPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default CcWorkerDriverPlugin;

export {
  evaluateCcToolPermission,
  type CcPermissionEvaluation,
  type EvaluateCcToolPermissionContext,
} from './policy-guard.js';

export {
  buildClaudeCliStreamJsonArgs,
  formatClaudeStreamJsonUserTurn,
  defaultClaudeCliProcessRunner,
  processClaudeMessageObject,
  type ClaudeCliPermissionMode,
  type BuildClaudeCliArgsInput,
  type ClaudeCliProcessRequest,
  type ClaudeCliProcessResult,
  type ClaudeCliProcessRunner,
  type ParsedClaudeMessageState,
} from './cli-runner.js';

export {
  CcWorkerDriver,
  createCcDriverOptionsFromConfig,
  type ClaudeSdkQueryRunner,
  type CcWorkerDriverOptions,
} from './cc-driver.js';
