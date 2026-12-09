import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type KiminoConfig,
  type ProactiveNotificationCandidate,
} from '@kimino/core';
import Database from 'better-sqlite3';
import type { DAVCalendar, DAVCalendarObject } from 'tsdav';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CaldavCalendarPlugin,
  CaldavCalendarService,
  KIMINO_STORAGE_SERVICE_TOKEN,
  foldIcsLine,
  parseVCalendarEvents,
  serializeVCalendarEvent,
  type CaldavClientLike,
  type CaldavHttpResponseLike,
  type PimSqliteStorageLike,
  type ResolvedCalendarProvider,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countActiveTimeouts(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

class FakeCaldavServer {
  readonly calendarUrl: string;
  readonly calendarName: string;
  readonly objects = new Map<string, { url: string; etag: string; data: string }>();

  loginCalls = 0;
  fetchObjectsCalls = 0;
  createCalls = 0;
  updateCalls = 0;
  deleteCalls = 0;
  failNextRequest = false;
  private etagSeq = 100;

  constructor(baseUrl: string, calendarName = 'Personal') {
    this.calendarUrl = `${baseUrl.replace(/\/$/, '')}/calendars/user/${calendarName.toLowerCase()}/`;
    this.calendarName = calendarName;
  }

  seedRemoteIcs(filename: string, rawIcs: string, etag?: string): string {
    const url = `${this.calendarUrl}${filename.replace(/^\/+/, '')}`;
    const resolvedEtag = etag ?? `"etag-${++this.etagSeq}"`;
    this.objects.set(url, { url, etag: resolvedEtag, data: rawIcs });
    return url;
  }

  removeRemoteUrl(url: string): void {
    this.objects.delete(url);
  }

  createClient(): CaldavClientLike {
    const checkFail = (): void => {
      if (this.failNextRequest) {
        this.failNextRequest = false;
        throw new Error('CalDAV network timeout');
      }
    };

    const makeHeaders = (etag: string): CaldavHttpResponseLike => ({
      ok: true,
      status: 201,
      headers: {
        get(name: string): string | null {
          return name.toLowerCase() === 'etag' ? etag : null;
        },
      },
    });

    return {
      login: async () => {
        checkFail();
        this.loginCalls += 1;
      },
      fetchCalendars: async (): Promise<DAVCalendar[]> => {
        checkFail();
        return [
          {
            url: this.calendarUrl,
            displayName: this.calendarName,
            components: ['VEVENT'],
            timezone: 'Asia/Shanghai',
          },
        ];
      },
      fetchCalendarObjects: async (): Promise<DAVCalendarObject[]> => {
        checkFail();
        this.fetchObjectsCalls += 1;
        return Array.from(this.objects.values(), (obj) => ({
          url: obj.url,
          etag: obj.etag,
          data: obj.data,
        }));
      },
      createCalendarObject: async ({ calendar, filename, iCalString }) => {
        checkFail();
        this.createCalls += 1;
        const base = calendar.url.endsWith('/') ? calendar.url : `${calendar.url}/`;
        const url = `${base}${filename.replace(/^\/+/, '')}`;
        const etag = `"etag-${++this.etagSeq}"`;
        this.objects.set(url, { url, etag, data: iCalString });
        return makeHeaders(etag);
      },
      updateCalendarObject: async ({ calendarObject }) => {
        checkFail();
        this.updateCalls += 1;
        const existing = this.objects.get(calendarObject.url);
        if (existing && calendarObject.etag && existing.etag !== calendarObject.etag) {
          throw new Error(`ETag precondition failed: ${calendarObject.etag} != ${existing.etag}`);
        }
        const etag = `"etag-${++this.etagSeq}"`;
        this.objects.set(calendarObject.url, {
          url: calendarObject.url,
          etag,
          data: String(calendarObject.data ?? ''),
        });
        return makeHeaders(etag);
      },
      deleteCalendarObject: async ({ calendarObject }) => {
        checkFail();
        this.deleteCalls += 1;
        this.objects.delete(calendarObject.url);
        return { ok: true, status: 204 };
      },
    };
  }
}

function createCalendarTestConfig(
  root: string,
  options?: {
    enabled?: boolean;
    includeBrokenProvider?: boolean;
  },
): KiminoConfig {
  return loadKiminoConfig({
    homeDir: root,
    env: {
      ICLOUD_APP_PASS: 'icloud-secret-app-pass',
      FASTMAIL_CAL_PASS: 'fastmail-secret-cal-pass',
    },
    configObject: {
      timezone: 'Asia/Shanghai',
      paths: {
        vaultDir: path.join(root, 'vault'),
        runtimeDir: path.join(root, 'runtime'),
        dbPath: path.join(root, 'runtime', 'kimino.db'),
      },
      calendar: {
        enabled: options?.enabled ?? true,
        syncIntervalMinutes: 15,
        reminderLeadMinutes: 15,
        providers: [
          {
            id: 'icloud',
            label: 'Apple iCloud Calendar',
            enabled: true,
            serverUrl: 'https://caldav.icloud.example',
            username: 'owner@icloud.example',
            password: '${ICLOUD_APP_PASS}',
            defaultCalendarName: 'Personal',
          },
          {
            id: 'fastmail',
            label: 'Fastmail Work Calendar',
            enabled: true,
            serverUrl: 'https://caldav.fastmail.example',
            username: 'owner@fastmail.example',
            password: '${FASTMAIL_CAL_PASS}',
            defaultCalendarName: 'Work',
          },
          ...(options?.includeBrokenProvider
            ? [
                {
                  id: 'broken-nextcloud',
                  label: 'Unconfigured Nextcloud',
                  enabled: true,
                  serverUrl: 'https://nextcloud.example/remote.php/dav',
                  username: 'owner',
                  password: '',
                  defaultCalendarName: 'Personal',
                },
              ]
            : []),
        ],
      },
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@kimino/pim-cal-caldav — RFC 5545 ICS Engine, Bidirectional CalDAV Sync, Conflicts & T-15m Patrol', () => {
  it('parses and serializes RFC 5545 VCALENDAR / VEVENT payloads with line folding, TZID conversion, DURATION, and nested VALARM isolation', () => {
    const complexIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//iCloud CalDAV//EN',
      'BEGIN:VEVENT',
      'UID:ww-concert-2026@icloud.example',
      'DTSTART;TZID="Asia/Shanghai":20261209T180000',
      'DURATION:PT1H30M',
      'SUMMARY:鸣潮 2026 交响音乐会\\, 抢票与选座确认\\; 第一轮',
      'LOCATION:上海梅赛德斯-奔驰文化中心\\, 浦东新区',
      'DESCRIPTION:记得提前 15 分钟打开购票页面\\n不要被闹钟描述覆盖！',
      'CATEGORIES:acg-concert',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT15M',
      'SUMMARY:VALARM INTERNAL SUMMARY SHOULD BE IGNORED',
      'DESCRIPTION:VALARM INTERNAL DESCRIPTION SHOULD BE IGNORED',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:cancelled-event@icloud.example',
      'STATUS:CANCELLED',
      'DTSTART:20261210T090000Z',
      'DTEND:20261210T100000Z',
      'SUMMARY:Cancelled Meeting',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseVCalendarEvents(complexIcs, {
      defaultTimezone: 'Asia/Shanghai',
    });

    // Cancelled event is filtered out; VALARM properties did NOT overwrite VEVENT summary/description
    expect(parsed).toHaveLength(1);
    const ev = parsed[0]!;
    expect(ev.uid).toBe('ww-concert-2026@icloud.example');
    // 18:00 Asia/Shanghai (+08:00) === 10:00 UTC; +1h30m === 11:30 UTC
    expect(ev.startAt).toBe('2026-12-09T10:00:00.000Z');
    expect(ev.endAt).toBe('2026-12-09T11:30:00.000Z');
    expect(ev.title).toBe('鸣潮 2026 交响音乐会, 抢票与选座确认; 第一轮');
    expect(ev.location).toBe('上海梅赛德斯-奔驰文化中心, 浦东新区');
    expect(ev.description).toBe('记得提前 15 分钟打开购票页面\n不要被闹钟描述覆盖！');
    expect(ev.sourceTag).toBe('acg-concert');

    // Serialize round-trip with multi-byte UTF-8 75-octet folding verification
    const serialized = serializeVCalendarEvent({
      uid: ev.uid,
      title: `${ev.title} — 超长中文标题用于验证 RFC 5545 七十五字节安全折行不会截断多字节 UTF-8 字符`,
      startAt: ev.startAt,
      endAt: ev.endAt,
      location: ev.location,
      description: ev.description,
      sourceTag: ev.sourceTag,
      dtstamp: new Date('2026-12-09T08:00:00.000Z'),
    });

    for (const physicalLine of serialized.split('\r\n').filter(Boolean)) {
      expect(Buffer.byteLength(physicalLine, 'utf8')).toBeLessThanOrEqual(75);
      // Ensure zero U+FFFD replacement characters (no broken UTF-8 multibyte splits)
      expect(physicalLine).not.toContain('\uFFFD');
    }
    expect(foldIcsLine('SUMMARY:' + '爱'.repeat(40), 75)).not.toContain('\uFFFD');

    const roundTripped = parseVCalendarEvents(serialized);
    expect(roundTripped).toHaveLength(1);
    expect(roundTripped[0]?.uid).toBe(ev.uid);
    expect(roundTripped[0]?.startAt).toBe(ev.startAt);
    expect(roundTripped[0]?.endAt).toBe(ev.endAt);
    expect(roundTripped[0]?.location).toBe(ev.location);
    expect(roundTripped[0]?.description).toBe(ev.description);
    expect(roundTripped[0]?.sourceTag).toBe('acg-concert');
  });

  it('performs bidirectional CalDAV CRUD, etag incremental sync, remote deletion reconciliation, and fault isolation', async () => {
    const root = createTempDir('kimino-caldav-sync-');
    const config = createCalendarTestConfig(root, {
      enabled: true,
      includeBrokenProvider: true,
    });

    const icloudServer = new FakeCaldavServer('https://caldav.icloud.example', 'Personal');
    const fastmailServer = new FakeCaldavServer('https://caldav.fastmail.example', 'Work');

    const icloudUrl1 = icloudServer.seedRemoteIcs(
      'apple-1.ics',
      serializeVCalendarEvent({
        uid: 'icloud-ev-1',
        title: 'Dentist Appointment',
        startAt: '2026-12-09T02:00:00.000Z',
        endAt: '2026-12-09T03:00:00.000Z',
        location: 'Smile Clinic',
      }),
      '"etag-v1"',
    );

    fastmailServer.seedRemoteIcs(
      'work-1.ics',
      serializeVCalendarEvent({
        uid: 'fastmail-ev-1',
        title: 'Architecture Sync',
        startAt: '2026-12-09T06:00:00.000Z',
        endAt: '2026-12-09T07:00:00.000Z',
      }),
      '"etag-work-v1"',
    );

    const host = new KiminoHost({ config });
    await host.start();

    try {
      await host.registerPlugin(CaldavCalendarPlugin, {
        enableSchedules: false,
        caldavClientFactory: (provider: ResolvedCalendarProvider) => {
          if (provider.id === 'icloud') return icloudServer.createClient();
          if (provider.id === 'fastmail') return fastmailServer.createClient();
          throw new Error(`Unexpected client creation for ${provider.id}`);
        },
      });

      const calService = host.ctx.get(KIMINO_SERVICES.CALENDAR) as CaldavCalendarService;

      // 1. Initial sync pulls events from both healthy providers while isolating broken-nextcloud
      const firstSync = await calService.syncNow();
      expect(firstSync.synced).toBe(2);
      expect(host.health.getHealth('pim-cal-caldav:icloud')?.state).toBe('healthy');
      expect(host.health.getHealth('pim-cal-caldav:fastmail')?.state).toBe('healthy');
      expect(host.health.getHealth('pim-cal-caldav:broken-nextcloud')?.state).toBe(
        'degraded',
      );

      // 2. Second sync with unchanged ETags skips all updates (`synced: 0`)
      const secondSync = await calService.syncNow();
      expect(secondSync.synced).toBe(0);

      // 3. Remote update with new ETag updates SQLite (`synced: 1`)
      icloudServer.seedRemoteIcs(
        'apple-1.ics',
        serializeVCalendarEvent({
          uid: 'icloud-ev-1',
          title: 'Dentist Appointment (Rescheduled)',
          startAt: '2026-12-09T02:30:00.000Z',
          endAt: '2026-12-09T03:30:00.000Z',
          location: 'Smile Clinic Floor 3',
        }),
        '"etag-v2"',
      );

      const thirdSync = await calService.syncNow('icloud');
      expect(thirdSync.synced).toBe(1);

      const dayEvents = await calService.listEvents(
        '2026-12-09T00:00:00.000Z',
        '2026-12-09T23:59:59.000Z',
      );
      expect(dayEvents).toHaveLength(2);
      expect(dayEvents[0]?.title).toBe('Dentist Appointment (Rescheduled)');
      expect(dayEvents[0]?.etag).toBe('"etag-v2"');

      // 4. Local `createEvent` -> pushes `.ics` to remote CalDAV server and stores returned ETag
      const created = await calService.createEvent({
        providerId: 'fastmail',
        title: '1:1 Design Review',
        startAt: '2026-12-09T08:00:00.000Z',
        endAt: '2026-12-09T08:45:00.000Z',
        location: 'Zoom',
        sourceTag: 'work',
      });
      expect(fastmailServer.createCalls).toBe(1);
      expect(fastmailServer.objects.size).toBe(2);
      expect(created.etag).toMatch(/^"etag-/);

      // 5. Local `updateEvent` -> sends `PUT` (`updateCalendarObject`) with ETag and updates remote `.ics`
      const prevEtag = created.etag;
      const updated = await calService.updateEvent(created.id, {
        title: '1:1 Design Review (Extended)',
        endAt: '2026-12-09T09:00:00.000Z',
      });
      expect(fastmailServer.updateCalls).toBe(1);
      expect(updated.title).toBe('1:1 Design Review (Extended)');
      expect(updated.endAt).toBe('2026-12-09T09:00:00.000Z');
      expect(updated.etag).not.toBe(prevEtag);

      // 6. Local `deleteEvent` -> sends `DELETE` (`deleteCalendarObject`) to remote CalDAV server & removes locally
      await calService.deleteEvent(created.id);
      expect(fastmailServer.deleteCalls).toBe(1);
      expect(fastmailServer.objects.size).toBe(1);

      // 7. Remote deletion on iCloud reconciles locally on next `syncNow`
      icloudServer.removeRemoteUrl(icloudUrl1);
      const afterRemoteDeleteSync = await calService.syncNow('icloud');
      expect(afterRemoteDeleteSync.synced).toBe(1);
      expect(
        await calService.listEvents(
          '2026-12-09T00:00:00.000Z',
          '2026-12-09T23:59:59.000Z',
          'icloud',
        ),
      ).toHaveLength(0);

      // 8. Offline local creation resilience -> queued locally when server fails, pushed on next `syncNow`
      icloudServer.failNextRequest = true;
      const offlineCreated = await calService.createEvent({
        providerId: 'icloud',
        title: 'Created While Offline',
        startAt: '2026-12-09T12:00:00.000Z',
        endAt: '2026-12-09T13:00:00.000Z',
      });
      expect(icloudServer.objects.size).toBe(0);
      expect(host.health.getHealth('pim-cal-caldav:icloud')?.state).toBe('degraded');

      const recoverySync = await calService.syncNow('icloud');
      expect(recoverySync.synced).toBe(1);
      expect(icloudServer.objects.size).toBe(1);
      expect(host.health.getHealth('pim-cal-caldav:icloud')?.state).toBe('healthy');
      expect(
        (
          await calService.listEvents(
            '2026-12-09T11:00:00.000Z',
            '2026-12-09T14:00:00.000Z',
            'icloud',
          )
        )[0]?.id,
      ).toBe(offlineCreated.id);
    } finally {
      await host.stop();
    }
  });

  it('detects cross-calendar time conflicts accurately (boundary touching = no conflict vs partial/full overlap = conflict) and deduplicates T-15m P0 reminders', async () => {
    const root = createTempDir('kimino-caldav-conflict-t15-');
    const config = createCalendarTestConfig(root, { enabled: false });
    let clock = new Date('2026-12-09T09:30:00.000Z');

    const proactiveCandidates: ProactiveNotificationCandidate[] = [];
    const host = new KiminoHost({ config });
    await host.start();
    host.ctx.on('kimino/proactive-candidate', (c) => {
      proactiveCandidates.push(c);
    });

    try {
      await host.registerPlugin(CaldavCalendarPlugin, {
        enableSchedules: false,
        now: () => clock,
      });

      const calService = host.ctx.get(KIMINO_SERVICES.CALENDAR) as CaldavCalendarService;

      // Seed two events across DIFFERENT providers (`icloud` and `fastmail`)
      const evIcloud = await calService.createEvent({
        providerId: 'local-icloud',
        title: '鸣潮前瞻直播',
        startAt: '2026-12-09T10:00:00.000Z',
        endAt: '2026-12-09T11:00:00.000Z',
      });

      const evFastmail = await calService.createEvent({
        providerId: 'local-fastmail',
        title: 'Product Sprint Demo',
        startAt: '2026-12-09T11:30:00.000Z',
        endAt: '2026-12-09T12:30:00.000Z',
        location: 'Room 402',
      });

      // 1. Boundary-touching intervals MUST NOT conflict: [09:00, 10:00] and [11:00, 11:30]
      const beforeTouch = await calService.checkConflicts(
        '2026-12-09T09:00:00.000Z',
        '2026-12-09T10:00:00.000Z',
      );
      expect(beforeTouch.hasConflict).toBe(false);
      expect(beforeTouch.overlappingEvents).toEqual([]);

      const gapTouch = await calService.checkConflicts(
        '2026-12-09T11:00:00.000Z',
        '2026-12-09T11:30:00.000Z',
      );
      expect(gapTouch.hasConflict).toBe(false);
      expect(gapTouch.overlappingEvents).toEqual([]);

      // 2. Partial overlap (including non-UTC `+08:00` input timestamp normalization!)
      const partialOverlap = await calService.checkConflicts(
        '2026-12-09T18:30:00+08:00', // 10:30Z
        '2026-12-09T19:15:00+08:00', // 11:15Z
      );
      expect(partialOverlap.hasConflict).toBe(true);
      expect(partialOverlap.overlappingEvents.map((e) => e.id)).toEqual([evIcloud.id]);

      // 3. Spanning overlap across multiple calendars (`[10:45Z, 12:00Z]`)
      const multiCalendarOverlap = await calService.checkConflicts(
        '2026-12-09T10:45:00.000Z',
        '2026-12-09T12:00:00.000Z',
      );
      expect(multiCalendarOverlap.hasConflict).toBe(true);
      expect(multiCalendarOverlap.overlappingEvents.map((e) => e.id)).toEqual([
        evIcloud.id,
        evFastmail.id,
      ]);

      // 4. `excludeEventId` prevents self-conflict during reschedule check
      const selfExcluded = await calService.checkConflicts(
        '2026-12-09T10:00:00.000Z',
        '2026-12-09T11:00:00.000Z',
        evIcloud.id,
      );
      expect(selfExcluded.hasConflict).toBe(false);

      // 5. T-15m pre-meeting proactive patrol & deduplication
      // At 09:30Z (T-30m before 10:00Z) -> too early, 0 reminders
      expect(await calService.checkUpcomingReminders(clock)).toHaveLength(0);
      expect(proactiveCandidates).toHaveLength(0);

      // At 09:45Z (exact T-15m before `evIcloud` at 10:00Z) -> emits 1 `P0` reminder!
      clock = new Date('2026-12-09T09:45:00.000Z');
      const atT15 = await calService.checkUpcomingReminders(clock);
      expect(atT15).toHaveLength(1);
      expect(proactiveCandidates).toHaveLength(1);
      expect(proactiveCandidates[0]?.priority).toBe('P0');
      expect(proactiveCandidates[0]?.category).toBe('calendar');
      expect(proactiveCandidates[0]?.metadata?.eventId).toBe(evIcloud.id);
      expect(proactiveCandidates[0]?.metadata?.minutesUntilStart).toBe(15);

      // At 09:50Z and 09:55Z -> deduplicated, 0 repeat notifications!
      clock = new Date('2026-12-09T09:50:00.000Z');
      expect(await calService.checkUpcomingReminders(clock)).toHaveLength(0);
      clock = new Date('2026-12-09T09:55:00.000Z');
      expect(await calService.checkUpcomingReminders(clock)).toHaveLength(0);
      expect(proactiveCandidates).toHaveLength(1);

      // Rescheduling `evIcloud` to 13:00Z resets its dedup watermark for the new start time!
      await calService.updateEvent(evIcloud.id, {
        startAt: '2026-12-09T13:00:00.000Z',
        endAt: '2026-12-09T14:00:00.000Z',
      });
      clock = new Date('2026-12-09T12:48:00.000Z'); // T-12m before rescheduled 13:00Z
      const afterReschedule = await calService.checkUpcomingReminders(clock);
      expect(afterReschedule).toHaveLength(1);
      expect(proactiveCandidates).toHaveLength(2);
      expect(proactiveCandidates[1]?.metadata?.minutesUntilStart).toBe(12);
    } finally {
      await host.stop();
    }
  });

  it('releases 100% of croner timers and owned SQLite handles on plugin unload while preserving shared kimino.storage when mounted', async () => {
    const root = createTempDir('kimino-caldav-lifecycle-');
    const config = createCalendarTestConfig(root, { enabled: true });
    const icloudServer = new FakeCaldavServer('https://caldav.icloud.example', 'Personal');
    const fastmailServer = new FakeCaldavServer('https://caldav.fastmail.example', 'Work');

    const host = new KiminoHost({
      config,
      approvalOptions: { cleanupIntervalMs: 60_000 },
    });
    await host.start();

    const baselineTimeouts = countActiveTimeouts();

    // Case A: Standalone owned SQLite DB + active `croner` schedules (reminder + sync = 2 jobs)
    const standaloneDbPath = path.join(root, 'standalone-cal.db');
    const handleA = await host.registerPlugin(CaldavCalendarPlugin, {
      dbPath: standaloneDbPath,
      enableSchedules: true,
      caldavClientFactory: (p) =>
        p.id === 'icloud' ? icloudServer.createClient() : fastmailServer.createClient(),
    });
    expect(handleA).not.toBeNull();

    const calA = host.ctx.get(KIMINO_SERVICES.CALENDAR) as CaldavCalendarService;
    expect(calA.activeCronCount).toBe(2);
    expect(calA.repo.ownsConnection).toBe(true);
    expect(calA.repo.isOpen).toBe(true);

    await handleA?.dispose();

    expect(calA.isDisposed).toBe(true);
    expect(calA.activeCronCount).toBe(0);
    expect(calA.repo.isOpen).toBe(false);
    expect(host.ctx.get(KIMINO_SERVICES.CALENDAR)).toBeUndefined();

    await new Promise((r) => setTimeout(r, 20));
    expect(countActiveTimeouts()).toBeLessThanOrEqual(baselineTimeouts);

    // Case B: Mounted `kimino.storage` shared SQLite DB must stay open after `CaldavCalendarPlugin` unloads
    const sharedDb = new Database(':memory:');
    const sharedStorage: PimSqliteStorageLike = {
      db: sharedDb,
      transaction: <T>(fn: () => T): T => sharedDb.transaction(fn)(),
    };
    host.ctx.provide(KIMINO_STORAGE_SERVICE_TOKEN as never, sharedStorage as never);

    const handleB = await host.registerPlugin(CaldavCalendarPlugin, {
      enableSchedules: true,
      caldavClientFactory: (p) =>
        p.id === 'icloud' ? icloudServer.createClient() : fastmailServer.createClient(),
    });
    const calB = host.ctx.get(KIMINO_SERVICES.CALENDAR) as CaldavCalendarService;
    expect(calB.repo.ownsConnection).toBe(false);
    expect(calB.activeCronCount).toBe(2);

    await handleB?.dispose();
    expect(calB.activeCronCount).toBe(0);
    expect(sharedDb.open).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    expect(countActiveTimeouts()).toBeLessThanOrEqual(baselineTimeouts);

    sharedDb.close();
    await host.stop();
  });
});
