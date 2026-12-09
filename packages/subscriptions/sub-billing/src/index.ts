import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import { BillingSubscriptionService } from './service.js';
import {
  KIMINO_BILLING_SERVICE,
  type BillingPluginOptions,
} from './types.js';

declare module 'cordis' {
  interface Context {
    [KIMINO_BILLING_SERVICE]: BillingSubscriptionService;
  }
}

export const PACKAGE_NAME = '@kimino/sub-billing' as const;
export const PLUGIN_NAME = 'sub-billing' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export async function apply(
  ctx: Context,
  options: BillingPluginOptions = {},
): Promise<void> {
  const service = new BillingSubscriptionService(ctx, options);
  if (options.renderViewOnStart !== false) {
    await service.exportMarkdownView();
  }
}

export const BillingSubscriptionPlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  apply,
});

export default BillingSubscriptionPlugin;

export * from './types.js';
export * from './extractor.js';
export * from './storage.js';
export * from './service.js';
