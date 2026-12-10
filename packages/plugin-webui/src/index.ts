import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';

export const PACKAGE_NAME = '@kimino/plugin-webui' as const;
export const PLUGIN_NAME = 'plugin-webui' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export interface WebUiPluginOptions {
  enabled?: boolean;
  host?: string;
  port?: number;
}

export function apply(ctx: Context, options: WebUiPluginOptions = {}): void {
  const cfg = ctx.get(KIMINO_SERVICES.CONFIG)?.get();
  const enabled = options.enabled ?? cfg?.webui.enabled ?? true;
  const host = options.host ?? cfg?.webui.host ?? '127.0.0.1';
  const port = options.port ?? cfg?.webui.port ?? 3210;

  ctx.effect(() => {
    if (enabled) {
      ctx
        .get(KIMINO_SERVICES.HEALTH)
        ?.reportHealthy(PLUGIN_NAME, `WebUI scaffold ready (${host}:${port})`);
    } else {
      ctx.get(KIMINO_SERVICES.HEALTH)?.reportStopped(PLUGIN_NAME, 'WebUI disabled by config');
    }

    return () => {
      ctx.get(KIMINO_SERVICES.HEALTH)?.reportStopped(PLUGIN_NAME, 'WebUI unloaded');
    };
  }, 'kimino.webui:lifecycle');
}

export const WebUiPlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  apply,
});

export default WebUiPlugin;
