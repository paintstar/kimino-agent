import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import {
  KIMINO_WEBUI_SERVICE,
  type WebUiPluginOptions,
} from './server/types.js';
import { WebUiService } from './server/webui-service.js';

declare module 'cordis' {
  interface Context {
    [KIMINO_WEBUI_SERVICE]: WebUiService;
  }
}

export const PACKAGE_NAME = '@kimino/plugin-webui' as const;
export const PLUGIN_NAME = 'plugin-webui' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export async function apply(
  ctx: Context,
  options: WebUiPluginOptions = {},
): Promise<void> {
  const cfg = ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  const health = ctx.get(KIMINO_SERVICES.HEALTH);
  const enabled = options.enabled ?? cfg?.webui.enabled ?? true;
  const host = options.host ?? cfg?.webui.host ?? '127.0.0.1';
  const port = options.port ?? cfg?.webui.port ?? 3210;

  let disposed = false;

  if (!enabled) {
    const service = new WebUiService(ctx, { host, port, options });
    ctx.effect(() => {
      health?.reportStopped(PLUGIN_NAME, 'WebUI disabled by config');
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          if (!disposed) {
            health?.reportStopped(PLUGIN_NAME, 'WebUI disabled by config');
          }
        });

      return async () => {
        disposed = true;
        await service.stopServer();
        health?.reportStopped(PLUGIN_NAME, 'WebUI unloaded');
      };
    }, 'kimino.webui:lifecycle');
    return;
  }

  const service = new WebUiService(ctx, { host, port, options });

  ctx.effect(() => {
    return async () => {
      disposed = true;
      await service.stopServer();
      health?.reportStopped(PLUGIN_NAME, 'WebUI unloaded');
    };
  }, 'kimino.webui:lifecycle');

  await service.startServer();
  health?.reportHealthy(
    PLUGIN_NAME,
    `WebUI console listening on ${service.getBaseUrl()}`,
  );
}

export const WebUiPlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  apply,
});

export default WebUiPlugin;

export * from './qr/qr-svg.js';
export * from './server/types.js';
export * from './server/security.js';
export * from './server/secrets-helper.js';
export * from './server/weixin-controller.js';
export * from './server/webui-service.js';
