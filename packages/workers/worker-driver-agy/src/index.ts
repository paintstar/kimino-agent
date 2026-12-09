import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
  type KiminoConfig,
} from '@kimino/core';
import {
  AgyWorkerDriver,
  createAgyDriverOptionsFromConfig,
  type AgyWorkerDriverOptions,
} from './agy-driver.js';

export const PACKAGE_NAME = '@kimino/worker-driver-agy' as const;
export const PLUGIN_NAME = 'worker-driver-agy' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.WORKERS] as const;

export interface AgyWorkerDriverPluginOptions extends AgyWorkerDriverOptions {
  config?: KiminoConfig;
}

export function apply(ctx: Context, options: AgyWorkerDriverPluginOptions = {}): void {
  const workers = ctx.get(KIMINO_SERVICES.WORKERS);
  if (!workers) {
    throw new Error('AgyWorkerDriverPlugin requires kimino.workers service');
  }
  const cfg = options.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  const driver = new AgyWorkerDriver(createAgyDriverOptionsFromConfig(cfg, options));
  const unregister = workers.registerDriver(driver);

  ctx.effect(() => {
    return async () => {
      unregister();
      await driver.dispose();
    };
  }, 'worker-driver-agy:lifecycle');
}

/**
 * `AgyWorkerDriverPlugin` — `Cordis` plugin registering the Antigravity (`agy`)
 * coding agent driver (`stream-json`, `agy acp` JSON-RPC 2.0 `stdio`, and optional
 * Desktop `ConversationService` Connect HTTP+JSON bridge) onto `kimino.workers`.
 */
export const AgyWorkerDriverPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default AgyWorkerDriverPlugin;

export {
  buildAgyStreamJsonArgs,
  formatAgyStreamJsonUserTurn,
  defaultAgyStreamProcessRunner,
  parseAgyStreamJsonLine,
  type AgyExecutionMode,
  type BuildAgyStreamJsonArgsInput,
  type AgyStreamProcessRunRequest,
  type AgyStreamProcessRunResult,
  type AgyStreamProcessRunner,
  type ParsedAgyStreamState,
} from './stream-json.js';

export {
  encodeAcpJsonRpcFrame,
  AcpJsonRpcFrameDecoder,
  createChildProcessAcpTransport,
  AgyAcpClient,
  type AcpJsonRpcId,
  type AcpJsonRpcRequest,
  type AcpJsonRpcNotification,
  type AcpJsonRpcResponse,
  type AcpJsonRpcMessage,
  type AcpFramingMode,
  type AgyAcpTransport,
  type AgyAcpTransportFactory,
  type AgyAcpClientOptions,
} from './acp-client.js';

export {
  AgyConversationServiceBridge,
  type AgyConversationBridgeOptions,
  type CreateDesktopConversationInput,
  type AgyDesktopConversationRecord,
} from './conversation-bridge.js';

export {
  AgyWorkerDriver,
  createAgyDriverOptionsFromConfig,
  type AgyDriverProtocol,
  type AgyWorkerDriverOptions,
} from './agy-driver.js';
