import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PRIORITY_TIERS,
  type CreateTodoInput,
  type ListTodosFilter,
  type PriorityTier,
  type TaskSourceType,
  type TaskStatus,
  type TodoService,
  type TodoTask,
  type UpdateTodoInput,
} from '@kimino/core';
import type { SqliteStore, TaskRow } from './sqlite-store.js';

const VALID_STATUSES: ReadonlySet<TaskStatus> = new Set(['todo', 'doing', 'done', 'cancelled']);
const VALID_PRIORITIES: ReadonlySet<PriorityTier> = new Set(PRIORITY_TIERS);
const VALID_SOURCES: ReadonlySet<TaskSourceType> = new Set([
  'im',
  'mail',
  'acg',
  'worker',
  'manual',
]);

const PRIORITY_RANK: Record<PriorityTier, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

const ICAL_WEEKDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

function assertValidIsoTimestamp(value: string, fieldName: string): string {
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO timestamp for ${fieldName}: "${value}"`);
  }
  return trimmed;
}

function addMonthsClampedUtc(base: Date, monthsToAdd: number): Date {
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const day = base.getUTCDate();

  const targetMonthTotal = year * 12 + month + monthsToAdd;
  const targetYear = Math.floor(targetMonthTotal / 12);
  const targetMonth = ((targetMonthTotal % 12) + 12) % 12;

  // Last day of targetMonth
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);

  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
}

/**
 * Computes the next occurrence ISO timestamp for a recurring task rule.
 * Supports keywords (`daily`, `weekdays`, `weekly`, `biweekly`, `monthly`, `quarterly`, `yearly`, `hourly`),
 * interval shorthand (`every 3 days`, `2w`, `12h`, `1m`), and RFC 5545 `RRULE` strings
 * (`FREQ=DAILY;INTERVAL=2`, `FREQ=WEEKLY;BYDAY=MO,WE,FR`, etc.).
 */
export function computeNextRecurrenceIso(anchorIso: string, rawRule: string): string {
  const baseMs = Date.parse(anchorIso);
  if (Number.isNaN(baseMs)) {
    throw new Error(`Invalid recurrence anchor timestamp: "${anchorIso}"`);
  }
  const base = new Date(baseMs);
  const rule = rawRule.trim();
  const lower = rule.toLowerCase();

  if (lower === 'hourly') {
    return new Date(baseMs + 3_600_000).toISOString();
  }
  if (lower === 'daily') {
    return new Date(baseMs + 86_400_000).toISOString();
  }
  if (lower === 'weekdays' || lower === 'weekday') {
    const next = new Date(baseMs + 86_400_000);
    while (next.getUTCDay() === 0 || next.getUTCDay() === 6) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
    return next.toISOString();
  }
  if (lower === 'weekly') {
    return new Date(baseMs + 7 * 86_400_000).toISOString();
  }
  if (lower === 'biweekly') {
    return new Date(baseMs + 14 * 86_400_000).toISOString();
  }
  if (lower === 'monthly') {
    return addMonthsClampedUtc(base, 1).toISOString();
  }
  if (lower === 'quarterly') {
    return addMonthsClampedUtc(base, 3).toISOString();
  }
  if (lower === 'yearly' || lower === 'annually') {
    return addMonthsClampedUtc(base, 12).toISOString();
  }

  // Interval shorthand: "every 3 days", "2w", "12h", "3m", "1y"
  const shorthandMatch = lower.match(
    /^(?:every\s+)?(\d+)\s*(h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|m|mo|mos|month|months|y|yr|yrs|year|years)$/,
  );
  if (shorthandMatch?.[1] && shorthandMatch[2]) {
    const count = Math.max(1, Number(shorthandMatch[1]));
    const unit = shorthandMatch[2];
    if (unit.startsWith('h')) {
      return new Date(baseMs + count * 3_600_000).toISOString();
    }
    if (unit.startsWith('d')) {
      return new Date(baseMs + count * 86_400_000).toISOString();
    }
    if (unit.startsWith('w')) {
      return new Date(baseMs + count * 7 * 86_400_000).toISOString();
    }
    if (unit.startsWith('m')) {
      return addMonthsClampedUtc(base, count).toISOString();
    }
    if (unit.startsWith('y')) {
      return addMonthsClampedUtc(base, count * 12).toISOString();
    }
  }

  // RFC 5545 iCalendar RRULE subset
  const normalizedRrule = rule.replace(/^RRULE:/i, '').trim();
  if (/FREQ=/i.test(normalizedRrule)) {
    const parts = new Map<string, string>();
    for (const kv of normalizedRrule.split(';')) {
      const [k, v] = kv.split('=');
      if (k && v) {
        parts.set(k.trim().toUpperCase(), v.trim().toUpperCase());
      }
    }

    const freq = parts.get('FREQ');
    const interval = Math.max(1, Number(parts.get('INTERVAL') ?? '1') || 1);
    const byDayRaw = parts.get('BYDAY');

    if (byDayRaw) {
      const allowedDays = new Set<number>();
      for (const token of byDayRaw.split(',')) {
        const twoChar = token.trim().slice(-2);
        const mapped = ICAL_WEEKDAY_MAP[twoChar];
        if (mapped !== undefined) {
          allowedDays.add(mapped);
        }
      }
      if (allowedDays.size > 0) {
        const candidate = new Date(baseMs + 86_400_000);
        for (let step = 0; step < 370; step += 1) {
          if (allowedDays.has(candidate.getUTCDay())) {
            return candidate.toISOString();
          }
          candidate.setUTCDate(candidate.getUTCDate() + 1);
        }
      }
    }

    switch (freq) {
      case 'HOURLY':
        return new Date(baseMs + interval * 3_600_000).toISOString();
      case 'DAILY':
        return new Date(baseMs + interval * 86_400_000).toISOString();
      case 'WEEKLY':
        return new Date(baseMs + interval * 7 * 86_400_000).toISOString();
      case 'MONTHLY':
        return addMonthsClampedUtc(base, interval).toISOString();
      case 'YEARLY':
        return addMonthsClampedUtc(base, interval * 12).toISOString();
      default:
        break;
    }
  }

  throw new Error(`Unsupported recurrenceRule format: "${rawRule}"`);
}

function rowToTodoTask(row: TaskRow): TodoTask {
  return {
    id: row.id,
    title: row.title,
    ...(row.notes !== null ? { notes: row.notes } : {}),
    status: row.status,
    priority: row.priority,
    ...(row.due_at !== null ? { dueAt: row.due_at } : {}),
    ...(row.remind_at !== null ? { remindAt: row.remind_at } : {}),
    ...(row.snooze_until !== null ? { snoozeUntil: row.snooze_until } : {}),
    ...(row.recurrence_rule !== null ? { recurrenceRule: row.recurrence_rule } : {}),
    sourceType: row.source_type,
    ...(row.source_ref !== null ? { sourceRef: row.source_ref } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface LocalTodoServiceOptions {
  vaultDir: string;
  store: SqliteStore;
  soulDisplayName?: string;
  now?: () => Date;
}

/**
 * `LocalTodoService` (`kimino.todo`) — SQLite `tasks` state machine supporting
 * priority tiers (`P0..P3`), status transitions (`todo|doing|done|cancelled`),
 * snoozing, recurring task auto-rollover, due reminder queries, and automatic
 * one-way rendering of `views/TODO.md`.
 */
export class LocalTodoService implements TodoService {
  readonly vaultDir: string;
  readonly todoViewPath: string;
  private readonly store: SqliteStore;
  private readonly soulDisplayName: string;
  private readonly nowFn: () => Date;

  constructor(options: LocalTodoServiceOptions) {
    this.vaultDir = path.resolve(options.vaultDir);
    this.todoViewPath = path.join(this.vaultDir, 'views', 'TODO.md');
    this.store = options.store;
    this.soulDisplayName = options.soulDisplayName?.trim() || 'Kimino';
    this.nowFn = options.now ?? (() => new Date());
  }

  async create(input: CreateTodoInput): Promise<TodoTask> {
    const title = input.title.trim();
    if (!title) {
      throw new Error('Todo title cannot be empty');
    }

    const priority: PriorityTier = input.priority ?? 'P2';
    if (!VALID_PRIORITIES.has(priority)) {
      throw new Error(`Invalid priority tier: "${String(priority)}"`);
    }

    const sourceType: TaskSourceType = input.sourceType ?? 'manual';
    if (!VALID_SOURCES.has(sourceType)) {
      throw new Error(`Invalid task sourceType: "${String(sourceType)}"`);
    }

    const dueAt = input.dueAt ? assertValidIsoTimestamp(input.dueAt, 'dueAt') : null;
    const remindAt = input.remindAt ? assertValidIsoTimestamp(input.remindAt, 'remindAt') : null;
    const recurrenceRule = input.recurrenceRule?.trim() || null;
    if (recurrenceRule) {
      // Validate rule syntax upfront against current time
      computeNextRecurrenceIso(this.nowFn().toISOString(), recurrenceRule);
    }

    const nowIso = this.nowFn().toISOString();
    const id = `todo_${randomUUID()}`;

    this.store.db
      .prepare(
        `INSERT INTO tasks (
           id, title, notes, status, priority, due_at, remind_at, snooze_until,
           recurrence_rule, source_type, source_ref, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, 'todo', ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        title,
        input.notes?.trim() ?? null,
        priority,
        dueAt,
        remindAt,
        recurrenceRule,
        sourceType,
        input.sourceRef?.trim() ?? null,
        nowIso,
        nowIso,
      );

    await this.exportMarkdownView();
    const created = await this.getById(id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created task ${id}`);
    }
    return created;
  }

  async getById(id: string): Promise<TodoTask | null> {
    const row = this.store.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as TaskRow | undefined;
    return row ? rowToTodoTask(row) : null;
  }

  async list(filter: ListTodosFilter = {}): Promise<TodoTask[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => '?').join(', ');
      clauses.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    }

    if (filter.priorities && filter.priorities.length > 0) {
      const placeholders = filter.priorities.map(() => '?').join(', ');
      clauses.push(`priority IN (${placeholders})`);
      params.push(...filter.priorities);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks
         ${whereSql}
         ORDER BY
           CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
           CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC,
           due_at ASC,
           created_at ASC`,
      )
      .all(...params) as TaskRow[];

    let filteredRows = rows;
    if (filter.dueBefore) {
      const dueBeforeMs = Date.parse(assertValidIsoTimestamp(filter.dueBefore, 'dueBefore'));
      filteredRows = rows.filter(
        (r) => r.due_at !== null && Date.parse(r.due_at) <= dueBeforeMs,
      );
    }

    // Re-sort by parsed due_at epoch so mixed timezone offsets sort accurately within same priority
    filteredRows.sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pDiff !== 0) return pDiff;
      const aDue = a.due_at !== null ? Date.parse(a.due_at) : Infinity;
      const bDue = b.due_at !== null ? Date.parse(b.due_at) : Infinity;
      if (aDue !== bDue) return aDue - bDue;
      return a.created_at.localeCompare(b.created_at);
    });

    if (filter.limit !== undefined && filter.limit > 0) {
      filteredRows = filteredRows.slice(0, filter.limit);
    }

    return filteredRows.map(rowToTodoTask);
  }

  async update(id: string, patch: UpdateTodoInput): Promise<TodoTask> {
    const existing = this.getRowOrThrow(id);

    if (patch.status === 'done' && existing.status !== 'done') {
      // Apply non-status field updates first if any were supplied alongside status='done', then complete with rollover
      if (
        patch.title !== undefined ||
        patch.notes !== undefined ||
        patch.priority !== undefined ||
        patch.dueAt !== undefined ||
        patch.remindAt !== undefined ||
        patch.snoozeUntil !== undefined ||
        patch.recurrenceRule !== undefined
      ) {
        await this.applyPatchWithoutStatusDone(existing, { ...patch, status: undefined });
      }
      return this.complete(id);
    }

    const updated = await this.applyPatchWithoutStatusDone(existing, patch);
    await this.exportMarkdownView();
    return updated;
  }

  async complete(id: string): Promise<TodoTask> {
    const existing = this.getRowOrThrow(id);
    if (existing.status === 'done') {
      return rowToTodoTask(existing);
    }

    const nowIso = this.nowFn().toISOString();

    this.store.transaction(() => {
      this.store.db
        .prepare(
          `UPDATE tasks
           SET status = 'done',
               snooze_until = NULL,
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, id);

      // Automatically roll over recurring tasks into a fresh next-cycle task
      if (existing.recurrence_rule) {
        const rule = existing.recurrence_rule;
        let nextDueAt: string | null = null;
        let nextRemindAt: string | null = null;

        if (existing.due_at && existing.remind_at) {
          const leadMs = Date.parse(existing.due_at) - Date.parse(existing.remind_at);
          nextDueAt = computeNextRecurrenceIso(existing.due_at, rule);
          nextRemindAt = new Date(Date.parse(nextDueAt) - leadMs).toISOString();
        } else if (existing.due_at) {
          nextDueAt = computeNextRecurrenceIso(existing.due_at, rule);
        } else if (existing.remind_at) {
          nextRemindAt = computeNextRecurrenceIso(existing.remind_at, rule);
        } else {
          nextRemindAt = computeNextRecurrenceIso(nowIso, rule);
          nextDueAt = nextRemindAt;
        }

        const nextId = `todo_${randomUUID()}`;
        this.store.db
          .prepare(
            `INSERT INTO tasks (
               id, title, notes, status, priority, due_at, remind_at, snooze_until,
               recurrence_rule, source_type, source_ref, created_at, updated_at, completed_at
             ) VALUES (?, ?, ?, 'todo', ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            nextId,
            existing.title,
            existing.notes,
            existing.priority,
            nextDueAt,
            nextRemindAt,
            rule,
            existing.source_type,
            existing.source_ref,
            nowIso,
            nowIso,
          );
      }
    });

    await this.exportMarkdownView();
    return rowToTodoTask(this.getRowOrThrow(id));
  }

  async snooze(id: string, snoozeUntilIso: string): Promise<TodoTask> {
    const existing = this.getRowOrThrow(id);
    if (existing.status === 'done' || existing.status === 'cancelled') {
      throw new Error(`Cannot snooze a "${existing.status}" task (${id})`);
    }
    const validSnooze = assertValidIsoTimestamp(snoozeUntilIso, 'snoozeUntilIso');
    const nowIso = this.nowFn().toISOString();

    this.store.db
      .prepare('UPDATE tasks SET snooze_until = ?, updated_at = ? WHERE id = ?')
      .run(validSnooze, nowIso, id);

    await this.exportMarkdownView();
    return rowToTodoTask(this.getRowOrThrow(id));
  }

  async cancel(id: string): Promise<TodoTask> {
    this.getRowOrThrow(id);
    const nowIso = this.nowFn().toISOString();

    this.store.db
      .prepare(
        `UPDATE tasks
         SET status = 'cancelled',
             snooze_until = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nowIso, id);

    await this.exportMarkdownView();
    return rowToTodoTask(this.getRowOrThrow(id));
  }

  async listDueReminders(nowIso?: string): Promise<TodoTask[]> {
    const effectiveNowIso = nowIso
      ? assertValidIsoTimestamp(nowIso, 'nowIso')
      : this.nowFn().toISOString();
    const nowMs = Date.parse(effectiveNowIso);

    const activeRows = this.store.db
      .prepare("SELECT * FROM tasks WHERE status IN ('todo', 'doing')")
      .all() as TaskRow[];

    const dueWithTrigger: Array<{ row: TaskRow; triggerMs: number }> = [];

    for (const row of activeRows) {
      if (row.snooze_until !== null) {
        const snoozeMs = Date.parse(row.snooze_until);
        if (!Number.isNaN(snoozeMs)) {
          if (snoozeMs > nowMs) {
            // Still within snooze suppression window
            continue;
          }
          dueWithTrigger.push({ row, triggerMs: snoozeMs });
          continue;
        }
      }

      const rawTrigger = row.remind_at ?? row.due_at;
      if (!rawTrigger) {
        continue;
      }
      const triggerMs = Date.parse(rawTrigger);
      if (!Number.isNaN(triggerMs) && triggerMs <= nowMs) {
        dueWithTrigger.push({ row, triggerMs });
      }
    }

    dueWithTrigger.sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.row.priority] - PRIORITY_RANK[b.row.priority];
      if (pDiff !== 0) return pDiff;
      if (a.triggerMs !== b.triggerMs) return a.triggerMs - b.triggerMs;
      return a.row.created_at.localeCompare(b.row.created_at);
    });

    return dueWithTrigger.map((item) => rowToTodoTask(item.row));
  }

  /**
   * Renders a human-readable, Obsidian-friendly `views/TODO.md` dashboard grouped by
   * urgency and lifecycle status from SQLite `tasks` (one-way SQLite -> Markdown view).
   */
  async exportMarkdownView(): Promise<string> {
    const allRows = this.store.db
      .prepare(
        `SELECT * FROM tasks
         ORDER BY
           CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
           CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC,
           due_at ASC,
           updated_at DESC`,
      )
      .all() as TaskRow[];

    const doing = allRows.filter((r) => r.status === 'doing');
    const urgentTodo = allRows.filter(
      (r) => r.status === 'todo' && (r.priority === 'P0' || r.priority === 'P1'),
    );
    const normalTodo = allRows.filter(
      (r) => r.status === 'todo' && (r.priority === 'P2' || r.priority === 'P3'),
    );
    const done = allRows
      .filter((r) => r.status === 'done')
      .sort((a, b) => (b.completed_at ?? b.updated_at).localeCompare(a.completed_at ?? a.updated_at))
      .slice(0, 50);
    const cancelled = allRows
      .filter((r) => r.status === 'cancelled')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 25);

    const nowIso = this.nowFn().toISOString();

    const formatTaskLine = (row: TaskRow): string => {
      const checkbox =
        row.status === 'done'
          ? '[x]'
          : row.status === 'cancelled'
            ? '[-]'
            : row.status === 'doing'
              ? '[/]'
              : '[ ]';

      const metaBadges: string[] = [];
      if (row.due_at) metaBadges.push(`due: ${row.due_at}`);
      if (row.remind_at) metaBadges.push(`remind: ${row.remind_at}`);
      if (row.snooze_until) metaBadges.push(`snoozed: ${row.snooze_until}`);
      if (row.recurrence_rule) metaBadges.push(`repeat: ${row.recurrence_rule}`);
      if (row.source_type !== 'manual') metaBadges.push(`src: ${row.source_type}`);

      const suffix = metaBadges.length > 0 ? ` *(${metaBadges.join(' | ')})*` : '';
      const header = `- ${checkbox} **[${row.priority}]** ${row.title}${suffix} \`${row.id}\``;
      if (row.notes && row.notes.trim().length > 0) {
        const indentedNotes = row.notes
          .trim()
          .split(/\r?\n/)
          .map((l) => `  > ${l}`)
          .join('\n');
        return `${header}\n${indentedNotes}`;
      }
      return header;
    };

    const renderGroup = (heading: string, rows: TaskRow[], emptyText: string): string => {
      if (rows.length === 0) {
        return `## ${heading}\n\n_${emptyText}_\n`;
      }
      return `## ${heading}\n\n${rows.map(formatTaskLine).join('\n')}\n`;
    };

    const possessive = /[A-Za-z0-9]$/.test(this.soulDisplayName)
      ? `${this.soulDisplayName} 的`
      : `${this.soulDisplayName}的`;

    const sections: string[] = [
      '---',
      'title: "TODO 看板"',
      'generated_by: "@kimino/storage-local"',
      'readonly: true',
      `updated_at: "${nowIso}"`,
      '---',
      '',
      `# 📋 ${possessive}待办看板 (TODO)`,
      '',
      `> **只读视图说明**：本文件由 SQLite \`tasks\` 表自动单向渲染生成，请通过 ${this.soulDisplayName} 聊天或 \`TodoService\` 更新任务状态。`,
      '',
      renderGroup('🔥 进行中 (Doing)', doing, '暂无进行中的任务'),
      renderGroup('🚨 紧急待办 (P0 / P1)', urgentTodo, '暂无高优先级紧急待办'),
      renderGroup('📌 常规待办 (P2 / P3)', normalTodo, '暂无常规待办'),
      renderGroup('✅ 已完成 (Done)', done, '暂无已完成记录'),
    ];

    if (cancelled.length > 0) {
      sections.push(renderGroup('🚫 已取消 (Cancelled)', cancelled, ''));
    }

    const markdown = `${sections.join('\n').trimEnd()}\n`;

    const viewsDir = path.dirname(this.todoViewPath);
    fs.mkdirSync(viewsDir, { recursive: true });
    const tmpPath = `${this.todoViewPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, markdown, 'utf8');
    fs.renameSync(tmpPath, this.todoViewPath);

    return markdown;
  }

  private async applyPatchWithoutStatusDone(
    existing: TaskRow,
    patch: UpdateTodoInput,
  ): Promise<TodoTask> {
    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle) {
      throw new Error('Todo title cannot be empty');
    }

    const nextNotes =
      patch.notes !== undefined ? (patch.notes.trim() || null) : existing.notes;

    const nextStatus = patch.status ?? existing.status;
    if (!VALID_STATUSES.has(nextStatus)) {
      throw new Error(`Invalid task status: "${String(nextStatus)}"`);
    }

    const nextPriority = patch.priority ?? existing.priority;
    if (!VALID_PRIORITIES.has(nextPriority)) {
      throw new Error(`Invalid priority tier: "${String(nextPriority)}"`);
    }

    const nextDueAt =
      patch.dueAt === undefined
        ? existing.due_at
        : patch.dueAt === null
          ? null
          : assertValidIsoTimestamp(patch.dueAt, 'dueAt');

    const nextRemindAt =
      patch.remindAt === undefined
        ? existing.remind_at
        : patch.remindAt === null
          ? null
          : assertValidIsoTimestamp(patch.remindAt, 'remindAt');

    const nextSnoozeUntil =
      patch.snoozeUntil === undefined
        ? existing.snooze_until
        : patch.snoozeUntil === null
          ? null
          : assertValidIsoTimestamp(patch.snoozeUntil, 'snoozeUntil');

    const nextRecurrenceRule =
      patch.recurrenceRule === undefined
        ? existing.recurrence_rule
        : patch.recurrenceRule === null
          ? null
          : patch.recurrenceRule.trim() || null;

    if (nextRecurrenceRule) {
      computeNextRecurrenceIso(this.nowFn().toISOString(), nextRecurrenceRule);
    }

    const nowIso = this.nowFn().toISOString();
    const completedAt = nextStatus === 'done' ? (existing.completed_at ?? nowIso) : null;

    this.store.db
      .prepare(
        `UPDATE tasks
         SET title = ?,
             notes = ?,
             status = ?,
             priority = ?,
             due_at = ?,
             remind_at = ?,
             snooze_until = ?,
             recurrence_rule = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextNotes,
        nextStatus,
        nextPriority,
        nextDueAt,
        nextRemindAt,
        nextSnoozeUntil,
        nextRecurrenceRule,
        completedAt,
        nowIso,
        existing.id,
      );

    return rowToTodoTask(this.getRowOrThrow(existing.id));
  }

  private getRowOrThrow(id: string): TaskRow {
    const row = this.store.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as TaskRow | undefined;
    if (!row) {
      throw new Error(`Todo task not found: ${id}`);
    }
    return row;
  }
}
