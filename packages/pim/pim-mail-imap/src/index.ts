import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import { ImapMailService } from './mail-service.js';
import type { ImapMailPluginOptions } from './types.js';

export const PACKAGE_NAME = '@kimino/pim-mail-imap' as const;
export const PLUGIN_NAME = 'pim-mail-imap' as const;
export const name = PLUGIN_NAME;
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.APPROVAL,
] as const;

export function apply(ctx: Context, options: ImapMailPluginOptions = {}): void {
  new ImapMailService(ctx, options);
}

/**
 * `ImapMailPlugin` — `Cordis` plugin registering `kimino.mail` (`ImapMailService`):
 * - Multi-account `imapflow` incremental sync + real-time `IDLE` listener with fault isolation
 * - `mailparser` + `<untrusted_external_content>` prompt-injection defense & `fast`-slot triage
 * - Code-level physical `ApprovalService` outbound (`mail_send`) & delete (`mail_delete`) lock
 */
export const ImapMailPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default ImapMailPlugin;

export * from './types.js';
export * from './credentials.js';
export * from './storage.js';
export * from './parser-triage.js';
export * from './clients.js';
export * from './mail-service.js';
