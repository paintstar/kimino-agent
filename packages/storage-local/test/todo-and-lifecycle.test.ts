import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type KiminoConfig,
} from '@kimino/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_STORAGE_SERVICE,
  LocalKnowledgeService,
  LocalStoragePlugin,
  LocalTodoService,
  SqliteStore,
  computeNextRecurrenceIso,
  inject as storageLocalInject,
} from '../src/index.js';

const tempDirs: string[] = [];

function createIsolatedConfig(prefix: string): { root: string; config: KiminoConfig } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);

  const vaultDir = path.join(root, 'vault');
  const runtimeDir = path.join(root, 'runtime');
  const config = loadKiminoConfig({
    homeDir: root,
    env: {},
    configObject: {
      embedding: {
        dimensions: 8,
      },
      paths: {
        vaultDir,
        runtimeDir,
        dbPath: path.join(runtimeDir, 'kimino.db'),
        statePath: path.join(runtimeDir, 'state.json'),
        sessionsDir: path.join(runtimeDir, 'sessions'),
        modelsDir: path.join(runtimeDir, 'models'),
        scratchDir: path.join(runtimeDir, 'scratch'),
        worktreesDir: path.join(runtimeDir, 'worktrees'),
      },
    },
  });

  return { root, config };
}

function countResourcesByType(typeName: string): number {
  return process.getActiveResourcesInfo().filter((name) => name === typeName).length;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('TodoService State Machine, views/TODO.md Auto-Renderer & Cordis Zero-Leak Lifecycle', () => {
  it('manages full task lifecycle, snooze, due reminders, recurring rollover, and renders views/TODO.md on every change', async () => {
    const { config } = createIsolatedConfig('kimino-todo-service-');
    let currentClock = new Date('2026-12-09T09:00:00.000Z');

    const host = new KiminoHost({ config });
    await host.start();

    try {
      await host.registerPlugin(LocalStoragePlugin, {
        watch: false,
        now: () => currentClock,
      });

      const todo = host.ctx.get(KIMINO_SERVICES.TODO) as LocalTodoService;
      expect(todo).toBeDefined();

      // 1. Create tasks across priority tiers & sources
      const p0CodeTask = await todo.create({
        title: '兑换鸣潮前瞻 300 星声礼包码',
        notes: '今晚 23:59 过期，千万别忘啦',
        priority: 'P0',
        dueAt: '2026-12-09T14:00:00.000Z',
        remindAt: '2026-12-09T12:00:00.000Z',
        sourceType: 'acg',
        sourceRef: 'ww-3.4-live',
      });

      const recurringTask = await todo.create({
        title: '检查云服务器备份与账单',
        priority: 'P1',
        dueAt: '2026-12-09T10:00:00.000Z',
        remindAt: '2026-12-09T09:30:00.000Z',
        recurrenceRule: 'RRULE:FREQ=WEEKLY;INTERVAL=1',
        sourceType: 'manual',
      });

      const p3Task = await todo.create({
        title: '整理周末想听的交响乐精选歌单',
        priority: 'P3',
      });

      // Verify priority ordering (P0 -> P1 -> P3)
      const allActive = await todo.list({ statuses: ['todo', 'doing'] });
      expect(allActive.map((t) => t.id)).toEqual([
        p0CodeTask.id,
        recurringTask.id,
        p3Task.id,
      ]);

      // Verify views/TODO.md was automatically rendered to disk
      const todoMdPath = path.join(config.paths.vaultDir, 'views', 'TODO.md');
      expect(fs.existsSync(todoMdPath)).toBe(true);
      const initialBoard = fs.readFileSync(todoMdPath, 'utf8');
      expect(initialBoard).toContain('兑换鸣潮前瞻 300 星声礼包码');
      expect(initialBoard).toContain('[P0]');
      expect(initialBoard).toContain('检查云服务器备份与账单');

      // 2. Transition p0CodeTask to 'doing' and verify views/TODO.md reflects Doing section
      const doingP0 = await todo.update(p0CodeTask.id, { status: 'doing' });
      expect(doingP0.status).toBe('doing');
      expect(fs.readFileSync(todoMdPath, 'utf8')).toContain('[/] **[P0]** 兑换鸣潮前瞻 300 星声礼包码');

      // 3. Test listDueReminders & snooze behavior
      // At 09:45Z, recurringTask (remindAt 09:30Z) is due; p0CodeTask (remindAt 12:00Z) is not yet due
      const dueAt0945 = await todo.listDueReminders('2026-12-09T09:45:00.000Z');
      expect(dueAt0945.map((t) => t.id)).toEqual([recurringTask.id]);

      // Snooze recurringTask until 11:00Z -> no longer due at 10:15Z, becomes due again at 11:05Z
      await todo.snooze(recurringTask.id, '2026-12-09T11:00:00.000Z');
      expect(await todo.listDueReminders('2026-12-09T10:15:00.000Z')).toEqual([]);
      expect((await todo.listDueReminders('2026-12-09T11:05:00.000Z')).map((t) => t.id)).toEqual([
        recurringTask.id,
      ]);

      // 4. Complete recurring task -> marks current 'done' and auto-generates next week's 'todo' task
      currentClock = new Date('2026-12-09T11:10:00.000Z');
      const completedRecurring = await todo.complete(recurringTask.id);
      expect(completedRecurring.status).toBe('done');

      const activeP1Tasks = await todo.list({ statuses: ['todo'], priorities: ['P1'] });
      expect(activeP1Tasks).toHaveLength(1);
      const rolledOver = activeP1Tasks[0]!;
      expect(rolledOver.id).not.toBe(recurringTask.id);
      expect(rolledOver.title).toBe('检查云服务器备份与账单');
      expect(rolledOver.dueAt).toBe('2026-12-16T10:00:00.000Z');
      // Preserves the 30-minute reminder lead time before dueAt!
      expect(rolledOver.remindAt).toBe('2026-12-16T09:30:00.000Z');
      expect(rolledOver.recurrenceRule).toBe('RRULE:FREQ=WEEKLY;INTERVAL=1');

      // Also verify monthly end-of-month clamping utility (Jan 31 -> Feb 28)
      expect(computeNextRecurrenceIso('2026-01-31T08:00:00.000Z', 'monthly')).toBe(
        '2026-02-28T08:00:00.000Z',
      );

      // 5. Cancel p3Task and verify cancelled group in views/TODO.md
      const cancelled = await todo.cancel(p3Task.id);
      expect(cancelled.status).toBe('cancelled');
      const finalBoard = fs.readFileSync(todoMdPath, 'utf8');
      expect(finalBoard).toContain('[-] **[P3]** 整理周末想听的交响乐精选歌单');
      expect(finalBoard).toContain('[x] **[P1]** 检查云服务器备份与账单');
    } finally {
      await host.stop();
    }
  });

  it('releases 100% of chokidar watchers, debounce timers, and SQLite DB handles on plugin unload', async () => {
    const { config } = createIsolatedConfig('kimino-lifecycle-leak-');
    const host = new KiminoHost({
      config,
      approvalOptions: { cleanupIntervalMs: 60_000 },
    });
    await host.start();

    const baselineTimeouts = countResourcesByType('Timeout');
    const baselineFsWatchers = countResourcesByType('FSEventWrap');

    const handle = await host.registerPlugin(LocalStoragePlugin, {
      watch: true,
      debounceMs: 500, // Long debounce so pending timer exists when we trigger unload
    });
    expect(handle).not.toBeNull();

    const store = host.ctx.get(KIMINO_STORAGE_SERVICE) as SqliteStore;
    const knowledge = host.ctx.get(KIMINO_SERVICES.KNOWLEDGE) as LocalKnowledgeService;

    expect(store.isOpen).toBe(true);
    expect(knowledge.isWatching).toBe(true);

    // Trigger a live file change to spawn an active debounce timer before unloading
    fs.writeFileSync(
      path.join(config.paths.vaultDir, 'inbox', 'inflight.md'),
      '# Inflight Debounce Test\nTesting clean timer cancellation on unload.\n',
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 40));

    // Unload ONLY LocalStoragePlugin while KiminoHost remains running
    await handle?.dispose();

    expect(store.isOpen).toBe(false);
    expect(knowledge.isWatching).toBe(false);
    expect(knowledge.pendingDebounceCount).toBe(0);
    expect(host.ctx.get(KIMINO_STORAGE_SERVICE)).toBeUndefined();
    expect(host.ctx.get(KIMINO_SERVICES.KNOWLEDGE)).toBeUndefined();
    expect(host.ctx.get(KIMINO_SERVICES.MEMORY)).toBeUndefined();
    expect(host.ctx.get(KIMINO_SERVICES.TODO)).toBeUndefined();
    expect(host.health.getHealth('storage-local')?.state).toBe('stopped');

    // Allow libuv 25ms on macOS to drain closed FSEventWrap C++ handles
    await new Promise((r) => setTimeout(r, 25));

    expect(countResourcesByType('Timeout')).toBeLessThanOrEqual(baselineTimeouts);
    expect(countResourcesByType('FSEventWrap')).toBe(baselineFsWatchers);

    await host.stop();
  });

  it('persists ApprovalTickets to SQLite approval_tickets, automatically restores unexpired tickets across host restarts, and declares explicit Cordis inject (P1-6, P2-6)', async () => {
    expect(storageLocalInject).toContain(KIMINO_SERVICES.CONFIG);
    expect(LocalStoragePlugin.inject).toContain(KIMINO_SERVICES.CONFIG);

    const { config } = createIsolatedConfig('kimino-approval-persist-');
    let clock = new Date('2026-12-09T10:00:00.000Z');

    // Phase 1: Start first host, mount LocalStoragePlugin, and create pending / approved / short-TTL tickets
    const host1 = new KiminoHost({
      config,
      approvalOptions: {
        now: () => clock,
        cleanupIntervalMs: 60_000,
      },
    });
    await host1.start();

    await host1.registerPlugin(LocalStoragePlugin, {
      watch: false,
      reindexOnStart: false,
      renderTodoViewOnStart: false,
      now: () => clock,
    });

    const pendingTicket = host1.approval.createTicket({
      actionType: 'mail_send',
      summary: '外发项目周报邮件',
      payload: { accountId: 'work', draftId: 'draft_42' },
      ttlSeconds: 3600,
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner',
    });

    const approvedTicket = host1.approval.createTicket({
      actionType: 'worker_merge',
      summary: '合入 Stage 2B 修复分支',
      payload: { taskId: 'wk_2b' },
      ttlSeconds: 3600,
      boundChannel: 'feishu',
      boundSenderId: 'ou_owner',
    });
    host1.approval.resolveByCallback({
      token: approvedTicket.token,
      selectedOptionKey: 'merge',
      channel: 'feishu',
      senderId: 'ou_owner',
      note: '测试通过准予合入',
    });

    const shortLivedTicket = host1.approval.createTicket({
      actionType: 'mail_delete',
      summary: '删除垃圾邮件',
      payload: { mailId: 'mail_spam_1' },
      ttlSeconds: 30,
    });

    await host1.stop();

    // Phase 2: Advance clock by 2 minutes (shortLivedTicket expired; pendingTicket & approvedTicket remain valid)
    clock = new Date('2026-12-09T10:02:00.000Z');

    const host2 = new KiminoHost({
      config,
      approvalOptions: {
        now: () => clock,
        cleanupIntervalMs: 60_000,
      },
    });
    await host2.start();

    const storageHandle2 = await host2.registerPlugin(LocalStoragePlugin, {
      watch: false,
      reindexOnStart: false,
      renderTodoViewOnStart: false,
      now: () => clock,
    });

    try {
      // Unexpired pending ticket is restored with full payload, options, and channel binding
      const restoredPending = host2.approval.getTicket(pendingTicket.token);
      expect(restoredPending).toBeDefined();
      expect(restoredPending?.status).toBe('pending');
      expect(restoredPending?.payload).toEqual({ accountId: 'work', draftId: 'draft_42' });
      expect(restoredPending?.boundChannel).toBe('feishu');
      expect(restoredPending?.boundSenderId).toBe('ou_owner');
      expect(
        host2.approval.listPendingTickets().some((t) => t.token === pendingTicket.token),
      ).toBe(true);

      // Unexpired approved ticket is restored and can still be physically consumed once
      const restoredApproved = host2.approval.getTicket(approvedTicket.token);
      expect(restoredApproved?.status).toBe('approved');
      expect(restoredApproved?.selectedOptionKey).toBe('merge');
      expect(restoredApproved?.resolutionNote).toBe('测试通过准予合入');

      const consumed = host2.approval.consumeApprovedTicket(approvedTicket.token, 'worker_merge');
      expect(consumed.status).toBe('consumed');

      // Expired ticket was NOT resurrected into active memory and was marked expired in SQLite
      expect(host2.approval.getTicket(shortLivedTicket.token)).toBeUndefined();
      const store2 = host2.ctx.get(KIMINO_STORAGE_SERVICE)!;
      const expiredRow = store2.db
        .prepare('SELECT status FROM approval_tickets WHERE token = ?')
        .get(shortLivedTicket.token) as { status: string } | undefined;
      expect(expiredRow?.status).toBe('expired');

      // Unloading LocalStoragePlugin detaches persistence cleanly so subsequent ticket creation does not touch closed DB
      await storageHandle2?.dispose();
      expect(store2.isOpen).toBe(false);
      const memoryOnlyTicket = host2.approval.createTicket({
        actionType: 'mail_send',
        summary: '卸载存储后纯内存降级票据',
        payload: { draftId: 'draft_mem' },
      });
      expect(host2.approval.getTicket(memoryOnlyTicket.token)?.status).toBe('pending');
    } finally {
      await host2.stop();
    }
  });
});
