import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import { FeedsSubscriptionService } from './service.js';
import {
  KIMINO_FEEDS_SERVICE,
  type FeedsPluginOptions,
} from './types.js';

declare module 'cordis' {
  interface Context {
    [KIMINO_FEEDS_SERVICE]: FeedsSubscriptionService;
  }
}

export const PACKAGE_NAME = '@kimino/sub-feeds' as const;
export const PLUGIN_NAME = 'sub-feeds' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export function apply(ctx: Context, options: FeedsPluginOptions = {}): void {
  new FeedsSubscriptionService(ctx, options);
}

export const FeedsSubscriptionPlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  apply,
});

export default FeedsSubscriptionPlugin;

export * from './types.js';
export * from './storage.js';
export * from './service.js';
