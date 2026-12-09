import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import { CaldavCalendarService } from './calendar-service.js';
import type { CaldavCalendarPluginOptions } from './types.js';

export const PACKAGE_NAME = '@kimino/pim-cal-caldav' as const;
export const PLUGIN_NAME = 'pim-cal-caldav' as const;
export const name = PLUGIN_NAME;
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export function apply(
  ctx: Context,
  options: CaldavCalendarPluginOptions = {},
): void {
  new CaldavCalendarService(ctx, options);
}

/**
 * `CaldavCalendarPlugin` — `Cordis` plugin registering `kimino.calendar` (`CaldavCalendarService`):
 * - Multi-calendar `tsdav` CalDAV bidirectional `etag`-incremental sync
 * - RFC 5545 `VCALENDAR / VEVENT` (`.ics`) parser & generator with timezone normalization
 * - Cross-calendar free/busy overlap conflict detector
 * - `croner` T-15m `P0` pre-meeting reminder patrol with deterministic zero-leak disposal
 */
export const CaldavCalendarPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default CaldavCalendarPlugin;

export * from './types.js';
export * from './ics.js';
export * from './credentials.js';
export * from './storage.js';
export * from './calendar-service.js';
