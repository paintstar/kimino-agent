import { randomUUID } from 'node:crypto';
import {
  Context,
  KIMINO_SERVICES,
  Service,
  type CalendarConflictReport,
  type CalendarEventRecord,
  type CalendarSyncService,
  type CreateCalendarEventInput,
  type KiminoConfig,
  type ProactiveNotificationCandidate,
} from '@kimino/core';
import { Cron } from 'croner';
import type { DAVCalendar } from 'tsdav';
import {
  defaultCaldavClientFactory,
  resolveCalendarProviderConfig,
  validateCaldavProviderCredentials,
} from './credentials.js';
import {
  normalizeIsoTimestamp,
  parseVCalendarEvents,
  serializeVCalendarEvent,
} from './ics.js';
import {
  CalendarSqliteRepository,
  type StoredCalendarEventWithMeta,
} from './storage.js';
import type {
  CaldavCalendarServiceOptions,
  CaldavClientFactory,
  CaldavClientLike,
  CaldavHttpResponseLike,
  ResolvedCalendarProvider,
} from './types.js';

function joinCalendarObjectUrl(calendarUrl: string, filename: string): string {
  const base = calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`;
  const cleanFile = filename.replace(/^\/+/, '');
  return `${base}${cleanFile}`;
}

function sanitizeIdFragment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.:@-]+/g, '_').slice(0, 120);
}

function extractResponseEtag(resp: CaldavHttpResponseLike | undefined): string | undefined {
  const raw =
    resp?.headers?.get?.('etag') ??
    resp?.headers?.get?.('ETag') ??
    undefined;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

function resolveCalendarDisplayName(cal: DAVCalendar): string {
  if (typeof cal.displayName === 'string') {
    return cal.displayName.trim();
  }
  if (cal.displayName && typeof cal.displayName === 'object') {
    const textVal = (cal.displayName as Record<string, unknown>)._text;
    if (typeof textVal === 'string') {
      return textVal.trim();
    }
  }
  return '';
}

function supportsVevent(cal: DAVCalendar): boolean {
  if (!cal.components || cal.components.length === 0) {
    return true;
  }
  return cal.components.some((c) => c.toUpperCase() === 'VEVENT');
}

function minutesToCronExpression(intervalMinutes: number): string {
  const clamped = Math.max(1, Math.min(Math.floor(intervalMinutes), 59));
  return `*/${clamped} * * * *`;
}

/**
 * `CaldavCalendarService` (`kimino.calendar`) — Multi-provider bidirectional `tsdav` CalDAV
 * synchronization engine (`etag`-incremental), RFC 5545 `VCALENDAR / VEVENT` normalization,
 * cross-calendar conflict detector, and `croner`-scheduled T-15m `P0` pre-meeting reminder patrol.
 */
export class CaldavCalendarService extends Service implements CalendarSyncService {
  static inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

  readonly repo: CalendarSqliteRepository;

  private readonly options: CaldavCalendarServiceOptions;
  private readonly config: KiminoConfig;
  private readonly env: Record<string, string | undefined>;
  private readonly clientFactory: CaldavClientFactory;
  private readonly nowFn: () => Date;
  private readonly enableSchedules: boolean;
  private readonly reminderLeadMinutes: number;
  private readonly reminderCronPattern: string;
  private readonly syncCronPattern: string;

  private readonly providers = new Map<string, ResolvedCalendarProvider>();
  private readonly clients = new Map<string, CaldavClientLike>();
  private readonly defaultCalendars = new Map<string, DAVCalendar>();
  private readonly cronJobs: Cron[] = [];
  private readonly remindedEventKeys = new Set<string>();
  private readonly providerQueues = new Map<string, Promise<unknown>>();

  private disposed = false;

  constructor(ctx: Context, options: CaldavCalendarServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.CALENDAR);
    this.options = options;

    const cfg = options.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    if (!cfg) {
      throw new Error(
        'CaldavCalendarService requires `kimino.config` on Context or explicit `options.config`',
      );
    }

    this.config = cfg;
    this.env = options.env ?? process.env;
    this.clientFactory = options.caldavClientFactory ?? defaultCaldavClientFactory;
    this.nowFn = options.now ?? (() => new Date());
    this.enableSchedules = options.enableSchedules ?? true;
    this.reminderLeadMinutes =
      options.reminderLeadMinutes ?? this.config.calendar.reminderLeadMinutes;
    this.reminderCronPattern = options.reminderCron ?? '* * * * *';
    this.syncCronPattern =
      options.syncCron ??
      minutesToCronExpression(this.config.calendar.syncIntervalMinutes);

    for (const rawProvider of this.config.calendar.providers) {
      const resolved = resolveCalendarProviderConfig(rawProvider, this.env);
      this.providers.set(resolved.id, resolved);
    }

    this.repo = new CalendarSqliteRepository({
      ctx,
      dbPath: options.dbPath,
      config: this.config,
    });

    ctx.effect(() => {
      if (this.enableSchedules) {
        this.startCronJobs();
      }
      if (this.config.calendar.enabled && options.syncOnStart) {
        void this.syncNow();
      }
      return async () => {
        await this.disposeService();
      };
    }, 'pim-cal-caldav:lifecycle');
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get activeCronCount(): number {
    return this.cronJobs.length;
  }

  /**
   * Runs bidirectional `etag`-incremental CalDAV sync across a specific `providerId`
   * or all enabled CalDAV providers, fault-isolating credential/network failures.
   */
  async syncNow(providerId?: string): Promise<{ synced: number }> {
    if (this.disposed) {
      return { synced: 0 };
    }

    let targets: ResolvedCalendarProvider[];
    if (providerId) {
      if (providerId === 'local' && !this.providers.has('local')) {
        return { synced: 0 };
      }
      targets = [this.getRequiredProvider(providerId)];
    } else {
      targets = Array.from(this.providers.values()).filter((p) => p.enabled);
    }

    let totalSynced = 0;

    for (const provider of targets) {
      const credErr = validateCaldavProviderCredentials(provider);
      if (credErr) {
        this.reportProviderDegraded(provider.id, new Error(credErr));
        continue;
      }

      try {
        const syncedForProvider = await this.runProviderSerialized(
          provider.id,
          async () => {
            return await this.syncSingleProvider(provider);
          },
        );
        totalSynced += syncedForProvider;
        this.reportProviderHealthy(
          provider.id,
          `CalDAV sync succeeded (${syncedForProvider} change(s))`,
        );
      } catch (error) {
        // Evict stale client session so subsequent retry establishes a fresh login
        this.clients.delete(provider.id);
        this.defaultCalendars.delete(provider.id);
        this.reportProviderDegraded(provider.id, error);
      }
    }

    return { synced: totalSynced };
  }

  async listEvents(
    rangeStartIso: string,
    rangeEndIso: string,
    providerId?: string,
  ): Promise<CalendarEventRecord[]> {
    const startNorm = normalizeIsoTimestamp(rangeStartIso, 'rangeStartIso');
    const endNorm = normalizeIsoTimestamp(rangeEndIso, 'rangeEndIso');
    if (Date.parse(endNorm) < Date.parse(startNorm)) {
      throw new RangeError(
        `listEvents rangeEndIso (${rangeEndIso}) must not be earlier than rangeStartIso (${rangeStartIso})`,
      );
    }
    return this.repo.listEventsInRange(startNorm, endNorm, providerId);
  }

  /**
   * Checks across ALL synced calendars for overlapping events satisfying:
   * `event.startAt < endIso && event.endAt > startIso`
   * (adjacent boundary-touching intervals `[09:00, 10:00]` & `[10:00, 11:00]` do NOT conflict).
   */
  async checkConflicts(
    startIso: string,
    endIso: string,
    excludeEventId?: string,
  ): Promise<CalendarConflictReport> {
    const startNorm = normalizeIsoTimestamp(startIso, 'startIso');
    const endNorm = normalizeIsoTimestamp(endIso, 'endIso');
    if (Date.parse(endNorm) < Date.parse(startNorm)) {
      throw new RangeError(
        `checkConflicts endIso (${endIso}) must not be earlier than startIso (${startIso})`,
      );
    }
    if (startNorm === endNorm) {
      return { hasConflict: false, overlappingEvents: [] };
    }

    const overlappingEvents = this.repo.findOverlappingEvents(
      startNorm,
      endNorm,
      excludeEventId,
    );

    return {
      hasConflict: overlappingEvents.length > 0,
      overlappingEvents,
    };
  }

  async createEvent(input: CreateCalendarEventInput): Promise<CalendarEventRecord> {
    const title = input.title.trim();
    if (!title) {
      throw new Error('createEvent requires a non-empty `title`');
    }

    const startAt = normalizeIsoTimestamp(input.startAt, 'startAt');
    const endAt = normalizeIsoTimestamp(input.endAt, 'endAt');
    if (Date.parse(endAt) < Date.parse(startAt)) {
      throw new RangeError(
        `createEvent endAt (${input.endAt}) must not be earlier than startAt (${input.startAt})`,
      );
    }

    const providerId = input.providerId?.trim() || this.resolveDefaultProviderId();
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const id = `cal_${randomUUID()}`;
    const remoteUid = `${id}@kimino.local`;

    const rawIcs = serializeVCalendarEvent({
      uid: remoteUid,
      title,
      startAt,
      endAt,
      location: input.location,
      description: input.description,
      sourceTag: input.sourceTag,
      dtstamp: now,
    });

    const provider = this.providers.get(providerId);
    if (
      provider &&
      provider.enabled &&
      validateCaldavProviderCredentials(provider) === null
    ) {
      try {
        return await this.runProviderSerialized(provider.id, async () => {
          const { client, primaryCalendar } =
            await this.getClientAndPrimaryCalendar(provider);

          if (!primaryCalendar) {
            return this.repo.upsertEvent({
              id,
              providerId,
              remoteUid,
              title,
              startAt,
              endAt,
              location: input.location ?? null,
              description: input.description ?? null,
              sourceTag: input.sourceTag ?? null,
              rawIcs,
              syncedOnRemote: false,
              nowIso,
            });
          }

          const filename = `${encodeURIComponent(remoteUid)}.ics`;
          const objectUrl = joinCalendarObjectUrl(primaryCalendar.url, filename);
          const resp = await client.createCalendarObject({
            calendar: primaryCalendar,
            filename,
            iCalString: rawIcs,
          });
          const etag = extractResponseEtag(resp) ?? null;

          return this.repo.upsertEvent({
            id,
            providerId,
            remoteUid,
            etag,
            title,
            startAt,
            endAt,
            location: input.location ?? null,
            description: input.description ?? null,
            sourceTag: input.sourceTag ?? null,
            rawIcs,
            calendarUrl: primaryCalendar.url,
            objectUrl,
            syncedOnRemote: true,
            nowIso,
          });
        });
      } catch (error) {
        this.reportProviderDegraded(provider.id, error);
        // Offline-resilient fallback: persist locally with `syncedOnRemote: false` so next `syncNow()` pushes it
      }
    }

    return this.repo.upsertEvent({
      id,
      providerId,
      remoteUid,
      title,
      startAt,
      endAt,
      location: input.location ?? null,
      description: input.description ?? null,
      sourceTag: input.sourceTag ?? null,
      rawIcs,
      syncedOnRemote: false,
      nowIso,
    });
  }

  async updateEvent(
    id: string,
    patch: Partial<CreateCalendarEventInput>,
  ): Promise<CalendarEventRecord> {
    const existing = this.repo.getEventWithMetaById(id);
    if (!existing) {
      throw new Error(`Calendar event not found: ${id}`);
    }

    const title =
      patch.title !== undefined ? patch.title.trim() : existing.record.title;
    if (!title) {
      throw new Error('updateEvent `title` cannot be empty');
    }

    const startAt =
      patch.startAt !== undefined
        ? normalizeIsoTimestamp(patch.startAt, 'startAt')
        : existing.record.startAt;
    const endAt =
      patch.endAt !== undefined
        ? normalizeIsoTimestamp(patch.endAt, 'endAt')
        : existing.record.endAt;

    if (Date.parse(endAt) < Date.parse(startAt)) {
      throw new RangeError(
        `updateEvent endAt (${endAt}) must not be earlier than startAt (${startAt})`,
      );
    }

    const providerId = patch.providerId?.trim() || existing.record.providerId;
    const location =
      patch.location !== undefined ? patch.location : existing.record.location;
    const description =
      patch.description !== undefined
        ? patch.description
        : existing.record.description;
    const sourceTag =
      patch.sourceTag !== undefined ? patch.sourceTag : existing.record.sourceTag;

    const remoteUid = existing.record.remoteUid ?? `${id}@kimino.local`;
    const now = this.nowFn();
    const nowIso = now.toISOString();

    const rawIcs = serializeVCalendarEvent({
      uid: remoteUid,
      title,
      startAt,
      endAt,
      location,
      description,
      sourceTag,
      dtstamp: now,
    });

    const provider = this.providers.get(providerId);
    if (
      provider &&
      provider.enabled &&
      validateCaldavProviderCredentials(provider) === null
    ) {
      try {
        return await this.runProviderSerialized(provider.id, async () => {
          const { client, primaryCalendar } =
            await this.getClientAndPrimaryCalendar(provider);
          const calendarUrl = existing.calendarUrl ?? primaryCalendar?.url ?? null;
          const objectUrl =
            existing.objectUrl ??
            (calendarUrl
              ? joinCalendarObjectUrl(
                  calendarUrl,
                  `${encodeURIComponent(remoteUid)}.ics`,
                )
              : null);

          if (objectUrl && existing.syncedOnRemote) {
            const resp = await client.updateCalendarObject({
              calendarObject: {
                url: objectUrl,
                data: rawIcs,
                ...(existing.record.etag ? { etag: existing.record.etag } : {}),
              },
            });
            const updatedEtag =
              extractResponseEtag(resp) ?? existing.record.etag ?? null;

            return this.repo.upsertEvent({
              id,
              providerId,
              remoteUid,
              etag: updatedEtag,
              title,
              startAt,
              endAt,
              location: location ?? null,
              description: description ?? null,
              sourceTag: sourceTag ?? null,
              rawIcs,
              calendarUrl,
              objectUrl,
              syncedOnRemote: true,
              nowIso,
            });
          }

          if (primaryCalendar) {
            const filename = `${encodeURIComponent(remoteUid)}.ics`;
            const createdUrl = joinCalendarObjectUrl(primaryCalendar.url, filename);
            const resp = await client.createCalendarObject({
              calendar: primaryCalendar,
              filename,
              iCalString: rawIcs,
            });
            const createdEtag = extractResponseEtag(resp) ?? null;

            return this.repo.upsertEvent({
              id,
              providerId,
              remoteUid,
              etag: createdEtag,
              title,
              startAt,
              endAt,
              location: location ?? null,
              description: description ?? null,
              sourceTag: sourceTag ?? null,
              rawIcs,
              calendarUrl: primaryCalendar.url,
              objectUrl: createdUrl,
              syncedOnRemote: true,
              nowIso,
            });
          }

          return this.repo.upsertEvent({
            id,
            providerId,
            remoteUid,
            etag: existing.record.etag ?? null,
            title,
            startAt,
            endAt,
            location: location ?? null,
            description: description ?? null,
            sourceTag: sourceTag ?? null,
            rawIcs,
            syncedOnRemote: false,
            nowIso,
          });
        });
      } catch (error) {
        this.reportProviderDegraded(provider.id, error);
      }
    }

    return this.repo.upsertEvent({
      id,
      providerId,
      remoteUid,
      etag: existing.record.etag ?? null,
      title,
      startAt,
      endAt,
      location: location ?? null,
      description: description ?? null,
      sourceTag: sourceTag ?? null,
      rawIcs,
      calendarUrl: existing.calendarUrl,
      objectUrl: existing.objectUrl,
      syncedOnRemote: existing.syncedOnRemote,
      nowIso,
    });
  }

  async deleteEvent(id: string): Promise<void> {
    const existing = this.repo.getEventWithMetaById(id);
    if (!existing) {
      return;
    }

    const provider = this.providers.get(existing.record.providerId);
    if (
      existing.syncedOnRemote &&
      provider &&
      provider.enabled &&
      validateCaldavProviderCredentials(provider) === null
    ) {
      try {
        await this.runProviderSerialized(provider.id, async () => {
          const { client, primaryCalendar } =
            await this.getClientAndPrimaryCalendar(provider);
          const calendarUrl = existing.calendarUrl ?? primaryCalendar?.url;
          const remoteUid = existing.record.remoteUid ?? `${id}@kimino.local`;
          const objectUrl =
            existing.objectUrl ??
            (calendarUrl
              ? joinCalendarObjectUrl(
                  calendarUrl,
                  `${encodeURIComponent(remoteUid)}.ics`,
                )
              : undefined);

          if (objectUrl) {
            await client.deleteCalendarObject({
              calendarObject: {
                url: objectUrl,
                ...(existing.record.etag ? { etag: existing.record.etag } : {}),
              },
            });
          }
        });
      } catch (error) {
        this.reportProviderDegraded(provider.id, error);
      }
    }

    this.repo.deleteEventById(id);

    for (const key of this.remindedEventKeys) {
      if (key.startsWith(`${id}|`)) {
        this.remindedEventKeys.delete(key);
      }
    }
  }

  /**
   * Patrols upcoming calendar events within `[now, now + reminderLeadMinutes]`
   * and emits deduplicated `P0` `'kimino/proactive-candidate'` alerts.
   */
  async checkUpcomingReminders(
    now: Date = this.nowFn(),
  ): Promise<ProactiveNotificationCandidate[]> {
    if (this.disposed) {
      return [];
    }

    try {
      const nowMs = now.getTime();
      const windowEndMs = nowMs + this.reminderLeadMinutes * 60_000;
      const upcoming = this.repo.listEventsStartingBetween(
        new Date(nowMs).toISOString(),
        new Date(windowEndMs).toISOString(),
      );

      if (this.remindedEventKeys.size > 2_000) {
        this.remindedEventKeys.clear();
      }

      const emitted: ProactiveNotificationCandidate[] = [];

      for (const event of upcoming) {
        const dedupKey = `${event.id}|${event.startAt}`;
        if (this.remindedEventKeys.has(dedupKey)) {
          continue;
        }
        this.remindedEventKeys.add(dedupKey);

        const diffMs = Math.max(0, Date.parse(event.startAt) - nowMs);
        const minutesUntilStart = Math.round(diffMs / 60_000);
        const locationLine = event.location ? `\n地点：${event.location}` : '';

        const candidate: ProactiveNotificationCandidate = {
          id: `calendar_t15_${event.id}_${Date.parse(event.startAt)}`,
          priority: 'P0',
          category: 'calendar',
          title:
            minutesUntilStart === 0
              ? `📅 日程现在开始：${event.title}`
              : `📅 日程提醒（${minutesUntilStart} 分钟后开始）：${event.title}`,
          body: `开始时间：${event.startAt}\n结束时间：${event.endAt}${locationLine}`,
          emotionSticker: 'ack_peace',
          pixelStateBadge: 'protest_alert',
          createdAt: now.toISOString(),
          metadata: {
            eventId: event.id,
            providerId: event.providerId,
            startAt: event.startAt,
            endAt: event.endAt,
            minutesUntilStart,
          },
        };

        emitted.push(candidate);
        try {
          await this.ctx.parallel('kimino/proactive-candidate', candidate);
        } catch {
          // Isolate downstream proactive subscriber errors
        }
      }

      return emitted;
    } catch (error) {
      this.ctx
        .get(KIMINO_SERVICES.HEALTH)
        ?.reportDegraded('pim-cal-caldav:reminder-patrol', error);
      return [];
    }
  }

  private async syncSingleProvider(
    provider: ResolvedCalendarProvider,
  ): Promise<number> {
    const { client, veventCalendars, primaryCalendar } =
      await this.getClientAndCalendars(provider);

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const existingLocal = this.repo.listProviderEventsWithMeta(provider.id);

    const byRemoteUid = new Map<string, StoredCalendarEventWithMeta>();
    const byObjectUrl = new Map<string, StoredCalendarEventWithMeta>();

    for (const entry of existingLocal) {
      if (entry.record.remoteUid) {
        byRemoteUid.set(entry.record.remoteUid, entry);
      }
      if (entry.objectUrl) {
        byObjectUrl.set(entry.objectUrl, entry);
      }
    }

    const seenEventIds = new Set<string>();
    let syncedChanges = 0;

    // 1. Push any offline-created local events (`!entry.syncedOnRemote`) to primary remote calendar
    if (primaryCalendar) {
      for (const entry of existingLocal) {
        if (entry.syncedOnRemote) {
          continue;
        }
        const remoteUid =
          entry.record.remoteUid ?? `${entry.record.id}@kimino.local`;
        const rawIcs =
          entry.rawIcs ??
          serializeVCalendarEvent({
            uid: remoteUid,
            title: entry.record.title,
            startAt: entry.record.startAt,
            endAt: entry.record.endAt,
            location: entry.record.location,
            description: entry.record.description,
            sourceTag: entry.record.sourceTag,
            dtstamp: now,
          });
        const filename = `${encodeURIComponent(remoteUid)}.ics`;
        const objectUrl = joinCalendarObjectUrl(primaryCalendar.url, filename);

        const resp = await client.createCalendarObject({
          calendar: primaryCalendar,
          filename,
          iCalString: rawIcs,
        });
        const etag = extractResponseEtag(resp) ?? null;

        this.repo.upsertEvent({
          id: entry.record.id,
          providerId: provider.id,
          remoteUid,
          etag,
          title: entry.record.title,
          startAt: entry.record.startAt,
          endAt: entry.record.endAt,
          location: entry.record.location ?? null,
          description: entry.record.description ?? null,
          sourceTag: entry.record.sourceTag ?? null,
          rawIcs,
          calendarUrl: primaryCalendar.url,
          objectUrl,
          syncedOnRemote: true,
          nowIso,
        });

        const updatedSnapshot = this.repo.getEventWithMetaById(entry.record.id);
        if (updatedSnapshot) {
          byRemoteUid.set(remoteUid, updatedSnapshot);
          byObjectUrl.set(objectUrl, updatedSnapshot);
        }

        seenEventIds.add(entry.record.id);
        syncedChanges += 1;
      }
    }

    // 2. Pull remote calendar objects with `etag` incremental skip
    for (const cal of veventCalendars) {
      const remoteObjects = await client.fetchCalendarObjects({ calendar: cal });

      for (const obj of remoteObjects) {
        const remoteEtag =
          typeof obj.etag === 'string' && obj.etag.trim().length > 0
            ? obj.etag.trim()
            : undefined;
        const existingByUrl = obj.url ? byObjectUrl.get(obj.url) : undefined;

        // Fast-path incremental skip: identical ETag on single-event object URL
        if (
          existingByUrl &&
          remoteEtag &&
          existingByUrl.record.etag === remoteEtag
        ) {
          seenEventIds.add(existingByUrl.record.id);
          continue;
        }

        const rawIcs = typeof obj.data === 'string' ? obj.data : '';
        if (!rawIcs.trim()) {
          continue;
        }

        const parsedEvents = parseVCalendarEvents(rawIcs, {
          defaultTimezone: cal.timezone || this.config.timezone,
        });

        for (const vevent of parsedEvents) {
          const existingMatch =
            byRemoteUid.get(vevent.uid) ??
            (parsedEvents.length === 1 ? existingByUrl : undefined);

          if (
            existingMatch &&
            remoteEtag &&
            existingMatch.record.etag === remoteEtag
          ) {
            seenEventIds.add(existingMatch.record.id);
            continue;
          }

          const eventId =
            existingMatch?.record.id ??
            `cal_${provider.id}_${sanitizeIdFragment(vevent.uid)}`;

          seenEventIds.add(eventId);

          this.repo.upsertEvent({
            id: eventId,
            providerId: provider.id,
            remoteUid: vevent.uid,
            etag: remoteEtag ?? null,
            title: vevent.title,
            startAt: vevent.startAt,
            endAt: vevent.endAt,
            location: vevent.location ?? null,
            description: vevent.description ?? null,
            sourceTag: vevent.sourceTag ?? null,
            rawIcs,
            calendarUrl: cal.url,
            objectUrl: obj.url ?? null,
            syncedOnRemote: true,
            nowIso,
          });

          syncedChanges += 1;
        }
      }
    }

    // 3. Reconcile remote deletions for previously synced rows missing on server
    for (const entry of existingLocal) {
      if (entry.syncedOnRemote && !seenEventIds.has(entry.record.id)) {
        this.repo.deleteEventById(entry.record.id);
        syncedChanges += 1;
      }
    }

    return syncedChanges;
  }

  private async getClientAndCalendars(provider: ResolvedCalendarProvider): Promise<{
    client: CaldavClientLike;
    veventCalendars: DAVCalendar[];
    primaryCalendar: DAVCalendar | undefined;
  }> {
    let client = this.clients.get(provider.id);
    if (!client) {
      client = await this.clientFactory(provider);
      await client.login();
      this.clients.set(provider.id, client);
    }

    const allCalendars = await client.fetchCalendars();
    const veventCalendars = allCalendars.filter(supportsVevent);

    const targetNameLower = provider.defaultCalendarName.toLowerCase();
    const primaryCalendar =
      veventCalendars.find(
        (cal) => resolveCalendarDisplayName(cal).toLowerCase() === targetNameLower,
      ) ?? veventCalendars[0];

    if (primaryCalendar) {
      this.defaultCalendars.set(provider.id, primaryCalendar);
    }

    return { client, veventCalendars, primaryCalendar };
  }

  private async getClientAndPrimaryCalendar(
    provider: ResolvedCalendarProvider,
  ): Promise<{
    client: CaldavClientLike;
    primaryCalendar: DAVCalendar | undefined;
  }> {
    const cachedClient = this.clients.get(provider.id);
    const cachedCal = this.defaultCalendars.get(provider.id);
    if (cachedClient && cachedCal) {
      return { client: cachedClient, primaryCalendar: cachedCal };
    }
    const { client, primaryCalendar } = await this.getClientAndCalendars(provider);
    return { client, primaryCalendar };
  }

  private startCronJobs(): void {
    const cronOptions = { timezone: this.config.timezone };

    this.cronJobs.push(
      new Cron(this.reminderCronPattern, cronOptions, () => {
        void this.checkUpcomingReminders();
      }),
    );

    if (this.config.calendar.enabled) {
      this.cronJobs.push(
        new Cron(this.syncCronPattern, cronOptions, () => {
          void this.syncNow();
        }),
      );
    }
  }

  private resolveDefaultProviderId(): string {
    for (const provider of this.providers.values()) {
      if (provider.enabled) {
        return provider.id;
      }
    }
    const first = this.providers.values().next().value as
      | ResolvedCalendarProvider
      | undefined;
    return first?.id ?? 'local';
  }

  private getRequiredProvider(providerId: string): ResolvedCalendarProvider {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Unknown CalDAV provider "${providerId}"`);
    }
    return provider;
  }

  private runProviderSerialized<T>(
    providerId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.providerQueues.get(providerId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.providerQueues.set(
      providerId,
      next.finally(() => {
        if (this.providerQueues.get(providerId) === next) {
          this.providerQueues.delete(providerId);
        }
      }),
    );
    return next;
  }

  private providerHealthId(providerId: string): string {
    return `pim-cal-caldav:${providerId}`;
  }

  private reportProviderHealthy(providerId: string, message?: string): void {
    this.ctx
      .get(KIMINO_SERVICES.HEALTH)
      ?.reportHealthy(this.providerHealthId(providerId), message);
  }

  private reportProviderDegraded(providerId: string, error: unknown): void {
    this.ctx
      .get(KIMINO_SERVICES.HEALTH)
      ?.reportDegraded(
        this.providerHealthId(providerId),
        error,
        this.options.backoffOptions,
      );
  }

  private async disposeService(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    const jobs = this.cronJobs.splice(0, this.cronJobs.length);
    for (const job of jobs) {
      job.stop();
    }

    this.clients.clear();
    this.defaultCalendars.clear();
    this.remindedEventKeys.clear();

    const pendingQueues = Array.from(this.providerQueues.values());
    this.providerQueues.clear();
    if (pendingQueues.length > 0) {
      await Promise.allSettled(pendingQueues);
    }

    this.repo.close();
  }
}
