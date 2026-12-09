import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import { AcgRadarService } from './service.js';
import {
  KIMINO_ACG_RADAR_SERVICE,
  type AcgRadarPluginOptions,
} from './types.js';

declare module 'cordis' {
  interface Context {
    [KIMINO_ACG_RADAR_SERVICE]: AcgRadarService;
  }
}

export const PACKAGE_NAME = '@kimino/sub-acg-radar' as const;
export const PLUGIN_NAME = 'sub-acg-radar' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export async function apply(
  ctx: Context,
  options: AcgRadarPluginOptions = {},
): Promise<void> {
  const service = new AcgRadarService(ctx, options);
  if (options.renderViewOnStart !== false) {
    await service.exportMarkdownView();
  }
}

export const AcgRadarPlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  apply,
});

export default AcgRadarPlugin;

export * from './types.js';
export * from './presets.js';
export * from './parser.js';
export * from './extractors.js';
export * from './storage.js';
export * from './service.js';
