import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
  type KiminoConfig,
} from '@kimino/core';
import {
  CodexWorkerDriver,
  createCodexDriverOptionsFromConfig,
  type CodexWorkerDriverOptions,
} from './codex-driver.js';

export const PACKAGE_NAME = '@kimino/worker-driver-codex' as const;
export const PLUGIN_NAME = 'worker-driver-codex' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.WORKERS] as const;

export interface CodexWorkerDriverPluginOptions extends CodexWorkerDriverOptions {
  config?: KiminoConfig;
}

export function apply(ctx: Context, options: CodexWorkerDriverPluginOptions = {}): void {
  const workers = ctx.get(KIMINO_SERVICES.WORKERS);
  if (!workers) {
    throw new Error('CodexWorkerDriverPlugin requires kimino.workers service');
  }
  const cfg = options.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  const driver = new CodexWorkerDriver(createCodexDriverOptionsFromConfig(cfg, options));
  const unregister = workers.registerDriver(driver);

  ctx.effect(() => {
    return async () => {
      unregister();
      await driver.dispose();
    };
  }, 'worker-driver-codex:lifecycle');
}

/**
 * `CodexWorkerDriverPlugin` — `Cordis` plugin registering the OpenAI Codex (`codex`)
 * coding agent driver (`codex app-server` stateful JSON-RPC 2.0 + `codex exec --json`
 * fast JSONL stream) onto `kimino.workers`.
 */
export const CodexWorkerDriverPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default CodexWorkerDriverPlugin;

export {
  buildCodexExecArgs,
  defaultCodexExecProcessRunner,
  parseCodexExecJsonlLine,
  type CodexSandboxMode,
  type BuildCodexExecArgsInput,
  type CodexExecProcessRequest,
  type CodexExecProcessResult,
  type CodexExecProcessRunner,
  type ParsedCodexExecState,
} from './exec-runner.js';

export {
  createChildProcessCodexAppServerTransport,
  CodexAppServerClient,
  type CodexRpcId,
  type CodexJsonRpcMessage,
  type CodexAppServerTransport,
  type CodexAppServerTransportFactory,
  type CodexAppServerClientOptions,
} from './app-server-client.js';

export {
  CodexWorkerDriver,
  createCodexDriverOptionsFromConfig,
  type CodexDriverProtocol,
  type CodexWorkerDriverOptions,
} from './codex-driver.js';
