import { randomUUID } from 'node:crypto';
import {
  Context,
  KIMINO_SERVICES,
  Service,
  type KiminoConfig,
  type ProactiveNotificationCandidate,
} from '@kimino/core';
import { Cron } from 'croner';
import {
  formatLocalDateYmd,
  formatPossessiveZh,
  getLocalMinutesSinceMidnight,
  truncateText,
} from './utils.js';

export const KIMINO_PROACTIVE_SERVICE = 'kimino.proactive' as const;

export interface ProactiveEngineOptions {
  config?: KiminoConfig;
  /** Enable scheduled `croner` jobs on startup (default: `true`). */
  enableSchedules?: boolean;
  /** Cron pattern for due Todo reminder sweeps (default: `'* * * * *'`). */
  todoReminderCron?: string;
  /** Cron pattern override for morning `DigestQueue` briefing. */
  morningBriefingCron?: string;
  /** Cron pattern override for evening `DigestQueue` briefing. */
  eveningBriefingCron?: string;
  /** Cron pattern override for `Nightly Dream` consolidation (default: `config.soul.nightlyDreamCron` or `'0 3 * * *'`). */
  nightlyDreamCron?: string;
  /** Max items included in a single Morning/Evening digest push (default: `30`). */
  maxBriefingItems?: number;
  now?: () => Date;
}

/**
 * `ProactiveEngine` (`kimino.proactive`) — `croner`-driven background pulse engine:
 * - Periodic due Todo reminder sweep (`kimino.todo.listDueReminders`)
 * - Morning & Evening `DigestQueue` briefing pushes
 * - Nightly `03:00` / configured `Nightly Dream` memory & `RELATIONSHIP.md` consolidation
 *
 * Every `Cron` instance is bound to a `Cordis` `ctx.effect` disposer and `.stop()`ped
 * deterministically on plugin unload so zero timers leak.
 */
export class ProactiveEngine extends Service {
  static inject = [
    KIMINO_SERVICES.CONFIG,
    KIMINO_SERVICES.HEALTH,
    KIMINO_SERVICES.SOUL,
    KIMINO_SERVICES.ATTENTION,
  ] as const;

  private readonly options: ProactiveEngineOptions;
  private readonly nowFn: () => Date;
  private readonly maxBriefingItems: number;
  private readonly cronJobs: Cron[] = [];
  private readonly remindedTodoWatermarks = new Map<string, string>();
  private activeScheduleSignature = '';

  constructor(ctx: Context, options: ProactiveEngineOptions = {}) {
    super(ctx, KIMINO_PROACTIVE_SERVICE);
    this.options = options;
    this.nowFn = options.now ?? (() => new Date());
    this.maxBriefingItems = options.maxBriefingItems ?? 30;

    ctx.effect(() => {
      let disposeConfigReload: (() => void) | undefined;
      if (this.options.enableSchedules !== false) {
        this.startCrons();
        disposeConfigReload = ctx.on('kimino/config-reloaded', () => {
          if (this.cronJobs.length === 0) {
            return;
          }
          const nextSig = this.computeScheduleSignature(this.getConfig());
          if (nextSig !== this.activeScheduleSignature) {
            this.startCrons();
          }
        });
      }
      return () => {
        disposeConfigReload?.();
        this.stop();
        this.remindedTodoWatermarks.clear();
      };
    }, 'kimino.proactive:crons');
  }

  /**
   * Number of active `croner` jobs currently managed by this engine.
   */
  getActiveJobCount(): number {
    return this.cronJobs.length;
  }

  /**
   * Deterministically stops all scheduled `croner` jobs and clears internal timers.
   */
  stop(): void {
    const jobs = this.cronJobs.splice(0, this.cronJobs.length);
    for (const job of jobs) {
      job.stop();
    }
    this.activeScheduleSignature = '';
  }

  /**
   * Sweeps `kimino.todo.listDueReminders` and emits `'kimino/proactive-candidate'`
   * for any newly due task not yet notified at its current reminder watermark.
   */
  async checkDueTodos(now: Date = this.nowFn()): Promise<ProactiveNotificationCandidate[]> {
    const todo = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todo) {
      return [];
    }

    try {
      const dueTasks = await todo.listDueReminders(now.toISOString());
      const emitted: ProactiveNotificationCandidate[] = [];

      // Prune watermarks if map grows large
      if (this.remindedTodoWatermarks.size > 1_000) {
        this.remindedTodoWatermarks.clear();
      }

      for (const task of dueTasks) {
        if (task.status !== 'todo' && task.status !== 'doing') {
          continue;
        }

        const watermark = `${task.remindAt ?? ''}|${task.snoozeUntil ?? ''}|${task.dueAt ?? ''}`;
        if (this.remindedTodoWatermarks.get(task.id) === watermark) {
          continue;
        }
        this.remindedTodoWatermarks.set(task.id, watermark);

        const dueDetail = task.dueAt ? `\n截止时间：${task.dueAt}` : '';
        const notesDetail = task.notes ? `\n备注：${truncateText(task.notes, 140)}` : '';
        const displayName = this.getDisplayName();

        const candidate: ProactiveNotificationCandidate = {
          id: `todo_due_${task.id}_${now.getTime()}`,
          priority: task.priority,
          category: 'todo',
          title: `⏰ 待办提醒：${task.title}`,
          body:
            task.priority === 'P0'
              ? `这件事是最高优 P0 紧急事项，${displayName} 赶快来提醒你啦！${dueDetail}${notesDetail}`
              : `到约定的提醒时间啰，记得顺手看看这项待办呀～${dueDetail}${notesDetail}`,
          emotionSticker: task.priority === 'P0' ? 'protest_pout' : 'ack_peace',
          pixelStateBadge: task.priority === 'P0' ? 'protest_alert' : 'idle_gaze',
          createdAt: now.toISOString(),
          metadata: {
            taskId: task.id,
          },
        };

        emitted.push(candidate);
        await this.ctx.parallel('kimino/proactive-candidate', candidate);
      }

      return emitted;
    } catch (error) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.proactive:todo-sweep', error);
      return [];
    }
  }

  /**
   * Drains pending `DigestQueue` items into a consolidated Morning or Evening briefing
   * and dispatches it via `'kimino/proactive-candidate'`.
   */
  async flushDigestBriefing(
    period: 'morning' | 'evening',
    now: Date = this.nowFn(),
  ): Promise<ProactiveNotificationCandidate | null> {
    const attention = this.ctx.get(KIMINO_SERVICES.ATTENTION);
    if (!attention) {
      return null;
    }

    try {
      // Do not drain & discard queued digest items if user is in strict DND or still inside quiet hours
      if (attention.getChattiness() === 0 || attention.isQuietHours(now)) {
        return null;
      }

      const queued = await attention.peekDigest();
      if (queued.length === 0) {
        return null;
      }

      const items = await attention.drainDigest(this.maxBriefingItems);
      if (items.length === 0) {
        return null;
      }

      const remaining = (await attention.peekDigest()).length;
      const lines = items.map((item, index) => {
        const titlePart = item.title.trim() ? `**${item.title.trim()}**：` : '';
        const linkPart = item.deeplinkUrl ? ` (${item.deeplinkUrl})` : '';
        return `${index + 1}. [${item.priority}/${item.category}] ${titlePart}${truncateText(item.body, 140)}${linkPart}`;
      });

      const displayName = this.getDisplayName();
      const possessive = formatPossessiveZh(displayName);
      if (remaining > 0) {
        lines.push(`…另外还有 ${remaining} 条次要动态留在 ${possessive}小本本里待下次汇报。`);
      }

      const greeting =
        period === 'morning'
          ? `早安呀！昨晚和你忙着的时候，${displayName} 把这些非紧急消息收进早报小本本啦：`
          : `今天辛苦啦～睡前 ${displayName} 帮你把今天攒下的动态简报轻轻捋一遍：`;

      const closing =
        period === 'morning'
          ? '今天也一起元气满满地推进吧～✦'
          : '看完早点休息不许熬太晚哦，晚安啦！';

      const briefingCandidate: ProactiveNotificationCandidate = {
        id: `briefing_${period}_${randomUUID()}`,
        priority: 'P1',
        category: 'feeds',
        title: period === 'morning' ? `☀️ ${possessive}早间汇总简报` : `🌙 ${possessive}晚间汇总小结`,
        body: `${greeting}\n\n${lines.join('\n')}\n\n${closing}`,
        emotionSticker: period === 'morning' ? 'animated_cheer' : 'gentle_goodnight',
        pixelStateBadge: 'singing_sunglasses',
        createdAt: now.toISOString(),
        metadata: {
          briefingPeriod: period,
          itemCount: items.length,
        },
      };

      await this.ctx.parallel('kimino/proactive-candidate', briefingCandidate);
      return briefingCandidate;
    } catch (error) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.proactive:briefing', error);
      return null;
    }
  }

  /**
   * Triggers `SoulService.runNightlyDream` with fault isolation so daemon uptime is protected.
   * When invoked automatically during post-midnight early morning hours (`localHour < 12`)
   * without an explicit `targetDate`, rolls back one calendar day so yesterday's `daily/<YYYY-MM-DD>.md`
   * episodic log is consolidated.
   */
  async triggerNightlyDream(
    targetDate?: string,
  ): Promise<{ summary: string; updatedRelationship: boolean } | null> {
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soul) {
      return null;
    }

    try {
      const cfg = this.getConfig();
      const dateStr = this.resolveNightlyDreamTargetDate(cfg.timezone, targetDate);
      const result = await soul.runNightlyDream(dateStr);
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportHealthy('kimino.proactive:nightly-dream');
      return result;
    } catch (error) {
      this.ctx
        .get(KIMINO_SERVICES.HEALTH)
        ?.reportDegraded('kimino.proactive:nightly-dream', error);
      return null;
    }
  }

  private resolveNightlyDreamTargetDate(timezone: string, targetDate?: string): string {
    const explicit = targetDate?.trim();
    if (explicit) {
      return explicit;
    }

    const now = this.nowFn();
    const todayYmd = formatLocalDateYmd(now, timezone);
    const localMinutes = getLocalMinutesSinceMidnight(now, timezone);
    if (localMinutes < 12 * 60) {
      const [year, month, day] = todayYmd
        .split('-')
        .map((part) => Number.parseInt(part, 10));
      if (year && month && day) {
        return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
      }
      return formatLocalDateYmd(new Date(now.getTime() - 12 * 3_600_000), timezone);
    }

    return todayYmd;
  }

  private resolveSchedulePatterns(cfg: KiminoConfig): {
    timezone: string;
    todoCronPattern: string;
    morningCronPattern: string;
    eveningCronPattern: string;
    dreamCronPattern: string;
  } {
    return {
      timezone: cfg.timezone,
      todoCronPattern: this.options.todoReminderCron ?? '* * * * *',
      morningCronPattern:
        this.options.morningBriefingCron ?? cfg.attention.morningBriefingCron ?? '35 8 * * *',
      eveningCronPattern:
        this.options.eveningBriefingCron ?? cfg.attention.eveningBriefingCron ?? '30 22 * * *',
      dreamCronPattern:
        this.options.nightlyDreamCron ?? cfg.soul.nightlyDreamCron ?? '0 3 * * *',
    };
  }

  private computeScheduleSignature(cfg: KiminoConfig): string {
    const p = this.resolveSchedulePatterns(cfg);
    return `${p.timezone}|${p.todoCronPattern}|${p.morningCronPattern}|${p.eveningCronPattern}|${p.dreamCronPattern}`;
  }

  private startCrons(): void {
    this.stop();
    const cfg = this.getConfig();
    const {
      timezone,
      todoCronPattern,
      morningCronPattern,
      eveningCronPattern,
      dreamCronPattern,
    } = this.resolveSchedulePatterns(cfg);
    this.activeScheduleSignature = this.computeScheduleSignature(cfg);

    this.cronJobs.push(
      new Cron(todoCronPattern, { timezone, protect: true }, async () => {
        await this.checkDueTodos();
      }),
    );

    this.cronJobs.push(
      new Cron(morningCronPattern, { timezone, protect: true }, async () => {
        await this.flushDigestBriefing('morning');
      }),
    );

    this.cronJobs.push(
      new Cron(eveningCronPattern, { timezone, protect: true }, async () => {
        await this.flushDigestBriefing('evening');
      }),
    );

    this.cronJobs.push(
      new Cron(dreamCronPattern, { timezone, protect: true }, async () => {
        await this.triggerNightlyDream();
      }),
    );
  }

  private getDisplayName(): string {
    return this.getConfig().soul.displayName?.trim() || 'Kimino';
  }

  private getConfig(): KiminoConfig {
    if (this.options.config) {
      return this.options.config;
    }
    const cfgSvc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgSvc) {
      throw new Error(
        'ProactiveEngine requires `kimino.config` on Context or explicit `options.config`',
      );
    }
    return cfgSvc.get();
  }
}
