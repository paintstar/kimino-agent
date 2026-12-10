import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  Service,
  type Context,
  type CreateTodoInput,
  type KnowledgeDocumentMeta,
  type KnowledgeSearchHit,
  type KnowledgeService,
  type LLMGenerateRequest,
  type LLMGenerateResponse,
  type LLMRouterService,
  type LLMSlot,
  type LLMStreamChunk,
  type ListTodosFilter,
  type SaveNoteInput,
  type TodoService,
  type TodoTask,
  type UpdateTodoInput,
  type WorkerBridgeService,
  type WorkerDelegateRequest,
  type WorkerDriverContract,
  type WorkerDriverId,
  type WorkerProgressEvent,
  type WorkerProjectDescriptor,
  type WorkerTaskSnapshot,
  type WorkerUserReplyPayload,
} from '@kimino/core';
import type {
  WeixinOfficialTransport,
  WeixinPollUpdatesResult,
  WeixinQrCodeTicket,
  WeixinQrPollResult,
} from '@kimino/channel-weixin-official';
import SoulPlugin from '@kimino/soul';
import LocalStoragePlugin from '@kimino/storage-local';
import AcgRadarPlugin, { KIMINO_ACG_RADAR_SERVICE } from '@kimino/sub-acg-radar';
import BillingSubscriptionPlugin from '@kimino/sub-billing';
import WebUiPlugin, { KIMINO_WEBUI_SERVICE } from '../src/index.js';

class ScriptedButlerLlmService extends Service implements LLMRouterService {
  private callSeq = 0;

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.LLM);
  }

  async generate(request: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    if (request.slot === 'dream') {
      return {
        slot: 'dream',
        provider: 'mock',
        model: 'mock-dream',
        text: JSON.stringify({
          summary: '今日各项研发与待办推进顺利，归档睡梦小结。',
          updatedRelationshipMarkdown: '# RELATIONSHIP.md\n\n- 保持高效清爽的工程协作节奏。\n',
        }),
        toolCalls: [],
        finishReason: 'stop',
      };
    }

    this.callSeq += 1;
    // First chat round invokes `soul_express` + `todo_create`, second round replies naturally
    if (this.callSeq === 1 && request.tools && request.tools.length > 0) {
      return {
        slot: request.slot,
        provider: 'mock',
        model: 'mock-chat',
        text: '',
        toolCalls: [
          {
            id: 'call_express_1',
            name: 'soul_express',
            arguments: {
              emotion: 'happy_clap',
              pixelState: 'jumping_celebrate',
            },
          },
          {
            id: 'call_todo_1',
            name: 'todo_create',
            arguments: {
              title: '复盘架构巡检报告',
              priority: 'P1',
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    return {
      slot: request.slot,
      provider: 'mock',
      model: 'mock-chat',
      text: '已经为你记好待办事项啦！',
      toolCalls: [],
      finishReason: 'stop',
    };
  }

  async *stream(request: LLMGenerateRequest): AsyncIterable<LLMStreamChunk> {
    const res = await this.generate(request);
    yield { type: 'done', response: res };
  }

  getSlotModelInfo(slot: LLMSlot): { provider: string; model: string } {
    return { provider: 'mock', model: `mock-${slot}` };
  }
}

class InMemoryTodoService extends Service implements TodoService {
  private readonly items = new Map<string, TodoTask>();
  private counter = 0;

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.TODO);
  }

  async create(input: CreateTodoInput): Promise<TodoTask> {
    const now = new Date().toISOString();
    const task: TodoTask = {
      id: `todo_${++this.counter}`,
      title: input.title,
      ...(input.notes ? { notes: input.notes } : {}),
      status: 'todo',
      priority: input.priority ?? 'P2',
      ...(input.dueAt ? { dueAt: input.dueAt } : {}),
      ...(input.remindAt ? { remindAt: input.remindAt } : {}),
      sourceType: input.sourceType ?? 'manual',
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(task.id, task);
    return structuredClone(task);
  }

  async getById(id: string): Promise<TodoTask | null> {
    return this.items.get(id) ? structuredClone(this.items.get(id)!) : null;
  }

  async list(filter?: ListTodosFilter): Promise<TodoTask[]> {
    let all = Array.from(this.items.values());
    if (filter?.statuses && filter.statuses.length > 0) {
      all = all.filter((t) => filter.statuses!.includes(t.status));
    }
    if (filter?.limit !== undefined && filter.limit > 0) {
      all = all.slice(0, filter.limit);
    }
    return all.map((t) => structuredClone(t));
  }

  async update(id: string, patch: UpdateTodoInput): Promise<TodoTask> {
    const prev = this.items.get(id);
    if (!prev) throw new Error(`Todo not found: ${id}`);
    const next: TodoTask = {
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.snoozeUntil ? { snoozeUntil: patch.snoozeUntil } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, next);
    return structuredClone(next);
  }

  async complete(id: string): Promise<TodoTask> {
    return this.update(id, { status: 'done' });
  }

  async snooze(id: string, snoozeUntilIso: string): Promise<TodoTask> {
    return this.update(id, { snoozeUntil: snoozeUntilIso });
  }

  async cancel(id: string): Promise<TodoTask> {
    return this.update(id, { status: 'cancelled' });
  }

  async listDueReminders(): Promise<TodoTask[]> {
    return [];
  }

  async exportMarkdownView(): Promise<string> {
    return '# TODOS\n';
  }
}

class InMemoryKnowledgeService extends Service implements KnowledgeService {
  private readonly docs: Array<{ meta: KnowledgeDocumentMeta; content: string }> = [];

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.KNOWLEDGE);
  }

  async clipUrl(url: string): Promise<KnowledgeDocumentMeta> {
    const meta: KnowledgeDocumentMeta = {
      relativePath: 'knowledge/clips/clipped-article.md',
      title: 'Clipped Article',
      tags: ['clip'],
      sourceUrl: url,
      updatedAt: new Date().toISOString(),
    };
    this.docs.push({ meta, content: `Clipped from ${url}` });
    return meta;
  }

  async saveNote(input: SaveNoteInput): Promise<KnowledgeDocumentMeta> {
    const meta: KnowledgeDocumentMeta = {
      relativePath: input.relativePath,
      title: input.title,
      tags: input.tags ?? [],
      updatedAt: new Date().toISOString(),
    };
    this.docs.push({ meta, content: input.markdownBody });
    return meta;
  }

  async readNote(
    relativePath: string,
  ): Promise<{ meta: KnowledgeDocumentMeta; content: string } | null> {
    return this.docs.find((d) => d.meta.relativePath === relativePath) ?? null;
  }

  async search(query: string): Promise<KnowledgeSearchHit[]> {
    return this.docs
      .filter((d) => d.content.includes(query) || d.meta.title.includes(query))
      .map((d, idx) => ({
        chunkId: `chk_${idx}`,
        relativePath: d.meta.relativePath,
        title: d.meta.title,
        snippet: d.content.slice(0, 120),
        rrfScore: 0.9123,
      }));
  }

  async reindexAll(): Promise<{ indexedFiles: number; indexedChunks: number }> {
    return { indexedFiles: this.docs.length, indexedChunks: this.docs.length };
  }
}

class InMemoryWorkerService extends Service implements WorkerBridgeService {
  private readonly tasks = new Map<string, WorkerTaskSnapshot>();
  private readonly listeners = new Set<(e: WorkerProgressEvent) => void>();

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.WORKERS);
  }

  registerDriver(_driver: WorkerDriverContract): () => void {
    return () => undefined;
  }

  unregisterDriver(_driverId: WorkerDriverId): boolean {
    return false;
  }

  async listProjects(): Promise<WorkerProjectDescriptor[]> {
    return [
      {
        id: 'core-repo',
        name: 'Core Repository',
        repoPath: '/tmp/core-repo',
        defaultBranch: 'main',
        preferredDriver: 'agy',
        policy: 'two_touch',
        verifyCommands: ['pnpm test'],
      },
    ];
  }

  async delegateTask(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot> {
    const now = new Date().toISOString();
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL)!;
    const taskId = `wrk_${this.tasks.size + 1}`;
    const mergeTicket = approvalSvc.createTicket({
      actionType: 'worker_merge',
      summary: `Merge worktree for ${request.title}`,
      payload: { taskId },
    });

    const snapshot: WorkerTaskSnapshot = {
      id: taskId,
      projectId: request.projectId ?? null,
      driver: request.driver ?? 'agy',
      state: 'awaiting_merge',
      policy: request.policy ?? 'two_touch',
      title: request.title,
      instruction: request.instruction,
      baseRepoPath: '/tmp/core-repo',
      worktreePath: `/tmp/worktrees/${taskId}`,
      branchName: `kimino/${taskId}`,
      remoteSessionId: null,
      planSummary: '1. Implement module\n2. Run unit tests',
      diffSummary: {
        baseBranch: 'main',
        worktreeBranch: `kimino/${taskId}`,
        filesChanged: 1,
        totalAdditions: 24,
        totalDeletions: 2,
        files: [{ path: 'src/feature.ts', status: 'modified', additions: 24, deletions: 2 }],
        checksPassed: true,
        checkOutputs: [{ command: 'pnpm test', exitCode: 0, summary: 'All passed' }],
      },
      pendingApprovalToken: mergeTicket.token,
      pendingQuestion: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(taskId, snapshot);
    return structuredClone(snapshot);
  }

  async getTask(taskId: string): Promise<WorkerTaskSnapshot | null> {
    return this.tasks.get(taskId) ? structuredClone(this.tasks.get(taskId)!) : null;
  }

  async listTasks(): Promise<WorkerTaskSnapshot[]> {
    return Array.from(this.tasks.values(), (t) => structuredClone(t));
  }

  async submitPlanDecision(input: {
    taskId: string;
    decision: 'approve' | 'revise' | 'cancel';
  }): Promise<WorkerTaskSnapshot> {
    const t = this.tasks.get(input.taskId)!;
    t.state = input.decision === 'approve' ? 'running' : 'cancelled';
    return structuredClone(t);
  }

  async replyToWorker(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot> {
    const t = this.tasks.get(payload.taskId)!;
    t.state = 'running';
    return structuredClone(t);
  }

  async mergeWorktree(input: {
    taskId: string;
    approvalToken: string;
  }): Promise<WorkerTaskSnapshot> {
    const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL)!;
    const consumed = approvalSvc.consumeApprovedTicket(input.approvalToken, 'worker_merge');
    if (consumed.payload.taskId !== input.taskId || consumed.selectedOptionKey === 'keep_branch') {
      throw new Error('Ticket payload/option mismatch');
    }
    const t = this.tasks.get(input.taskId)!;
    t.state = 'completed';
    t.pendingApprovalToken = null;
    return structuredClone(t);
  }

  async keepWorktreeBranch(taskId: string): Promise<WorkerTaskSnapshot> {
    const t = this.tasks.get(taskId)!;
    t.state = 'completed';
    return structuredClone(t);
  }

  async discardWorktree(taskId: string): Promise<WorkerTaskSnapshot> {
    const t = this.tasks.get(taskId)!;
    t.state = 'cancelled';
    return structuredClone(t);
  }

  subscribeEvents(listener: (event: WorkerProgressEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class MockWeixinTransport implements WeixinOfficialTransport {
  pollStep = 0;

  async fetchQrCode(): Promise<WeixinQrCodeTicket> {
    return {
      qrcodeId: 'qr_ticket_2026_demo',
      qrContent:
        'https://ilinkai.weixin.qq.com/ilink/bot/qrcode_login?qrcode=qr_ticket_2026_demo&bot_type=3&scene=webui',
      expiresInSeconds: 300,
    };
  }

  async pollQrStatus(): Promise<WeixinQrPollResult> {
    this.pollStep += 1;
    if (this.pollStep === 1) {
      return { status: 'scanned' };
    }
    return {
      status: 'confirmed',
      botToken: 'wx_bot_tok_local_test',
      accountId: 'ilink_bot_9001',
      ownerUserId: 'wx_owner_uid_7788',
    };
  }

  async pollUpdates(): Promise<WeixinPollUpdatesResult> {
    return { messages: [], nextCursor: '' };
  }

  async sendText(): Promise<{ messageId: string }> {
    return { messageId: 'wx_msg_1' };
  }

  async sendImage(): Promise<{ messageId: string }> {
    return { messageId: 'wx_img_1' };
  }
}

describe('@kimino/plugin-webui Full-Stack Business Routes, Neutrality & Active SSE Teardown', () => {
  const tempDirs: string[] = [];
  const activeHosts: KiminoHost[] = [];

  afterEach(async () => {
    for (const host of activeHosts.splice(0, activeHosts.length)) {
      await host.stop();
    }
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves offline SPA assets cleanly with zero external CDNs and zero private persona strings', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-webui-spa-'));
    tempDirs.push(tmp);
    const configPath = path.join(tmp, 'config.yaml');
    fs.writeFileSync(configPath, 'soul:\n  displayName: "Atlas"\n', 'utf8');

    const host = new KiminoHost({
      configOptions: { configPath, envPath: path.join(tmp, '.env'), env: {} },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, {
      port: 0,
      diagnosticsProvider: () => ({ nodeVersion: process.version, mode: 'unit-test' }),
    });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();

    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain('src="/app.js"');
    expect(indexHtml).toContain('href="/styles.css"');
    // Zero external CDN script/style/image/font asset URLs
    expect(indexHtml).not.toMatch(/(?:src|href)\s*=\s*["']https?:\/\//i);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).not.toMatch(/https?:\/\//i);

    const appJsRes = await fetch(`${baseUrl}/app.js`);
    expect(appJsRes.status).toBe(200);

    const overviewRes = await fetch(`${baseUrl}/api/overview`);
    const overviewJson = (await overviewRes.json()) as {
      displayName: string;
      diagnostics: { mode: string };
    };
    expect(overviewJson.displayName).toBe('Atlas');
    expect(overviewJson.diagnostics.mode).toBe('unit-test');
  });

  it('executes WebChat turns with stickers & tool records, Soul patch approvals, Todos, Knowledge, Subscriptions, Worker merge, and WeChat QR SVG login', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-webui-e2e-'));
    tempDirs.push(tmp);

    const vaultDir = path.join(tmp, 'vault');
    const runtimeDir = path.join(tmp, 'runtime');
    const portraitDir = path.join(tmp, 'portraits');
    fs.mkdirSync(portraitDir, { recursive: true });
    // Place valid dummy webp sticker for `happy_clap`
    fs.writeFileSync(path.join(portraitDir, 'happy_clap.webp'), Buffer.from('WEBP_STICKER_DATA'));

    const configPath = path.join(tmp, 'config.yaml');
    const envPath = path.join(tmp, '.env');
    fs.writeFileSync(
      configPath,
      [
        'soul:',
        '  displayName: "Vega"',
        '  assets:',
        `    portraitDir: ${JSON.stringify(portraitDir)}`,
        'paths:',
        `  vaultDir: ${JSON.stringify(vaultDir)}`,
        `  runtimeDir: ${JSON.stringify(runtimeDir)}`,
        `  dbPath: ${JSON.stringify(path.join(runtimeDir, 'kimino.db'))}`,
        `  statePath: ${JSON.stringify(path.join(runtimeDir, 'state.json'))}`,
        `  sessionsDir: ${JSON.stringify(path.join(runtimeDir, 'sessions'))}`,
        'channels:',
        '  weixinOfficial:',
        `    sessionFile: ${JSON.stringify(path.join(runtimeDir, 'sessions', 'weixin.json'))}`,
        '',
      ].join('\n'),
      'utf8',
    );

    const isolatedEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-ant-test-key-123456' };
    const host = new KiminoHost({
      configOptions: { configPath, envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();

    new ScriptedButlerLlmService(host.ctx);
    new InMemoryTodoService(host.ctx);
    new InMemoryKnowledgeService(host.ctx);
    new InMemoryWorkerService(host.ctx);

    await host.registerPlugin(SoulPlugin, { proactive: { enableSchedules: false } });
    await host.registerPlugin(AcgRadarPlugin, {
      enableSchedules: false,
      renderViewOnStart: false,
      fetcher: async () =>
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Official</title><item><guid>ww_1</guid><title>前瞻特别节目兑换码</title><description>兑换码：KIMINO2026GIFT</description></item></channel></rss>`,
    });
    await host.registerPlugin(BillingSubscriptionPlugin, {
      enableSchedules: false,
      renderViewOnStart: false,
    });

    const wxTransport = new MockWeixinTransport();
    await host.registerPlugin(WebUiPlugin, {
      port: 0,
      liveEnv: isolatedEnv,
      weixinTransport: wxTransport,
    });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();
    const csrfHeaders = {
      'Content-Type': 'application/json',
      'X-Kimino-Csrf': '1',
    };

    // 1. WebChat turn -> triggers `soul_express` (`happy_clap`) + `todo_create`
    const chatRes = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ text: '帮我记一下复盘架构巡检报告' }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      ok: boolean;
      replyText: string;
      pixelStateBadge: string;
      emotionSticker: string;
      stickerUrl: string;
      toolCallsExecuted: Array<{ name: string }>;
    };
    expect(chatJson.ok).toBe(true);
    expect(chatJson.pixelStateBadge).toBe('jumping_celebrate');
    expect(chatJson.emotionSticker).toBe('happy_clap');
    expect(chatJson.stickerUrl).toBe('/api/soul/assets/sticker/happy_clap');
    expect(chatJson.toolCallsExecuted.map((t) => t.name)).toEqual([
      'soul_express',
      'todo_create',
    ]);

    const stickerFetch = await fetch(`${baseUrl}${chatJson.stickerUrl}`);
    expect(stickerFetch.status).toBe(200);

    const histRes = await fetch(`${baseUrl}/api/chat/history`);
    const histJson = (await histRes.json()) as { messages: unknown[] };
    expect(histJson.messages.length).toBe(2);

    // 2. Todos CRUD
    const createTodoRes = await fetch(`${baseUrl}/api/todos`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ title: '准备开源发布检查清单', priority: 'P0' }),
    });
    expect(createTodoRes.status).toBe(201);
    const createdTodo = ((await createTodoRes.json()) as { todo: TodoTask }).todo;

    const completeTodoRes = await fetch(`${baseUrl}/api/todos/${createdTodo.id}/complete`, {
      method: 'POST',
      headers: csrfHeaders,
      body: '{}',
    });
    expect(completeTodoRes.status).toBe(200);
    expect(((await completeTodoRes.json()) as { todo: TodoTask }).todo.status).toBe('done');

    // 3. Knowledge note & search
    const noteRes = await fetch(`${baseUrl}/api/knowledge/note`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        title: 'Cordis Lifecycle Note',
        markdownBody: 'Always bind timers and sockets to ctx.effect cleanup.',
      }),
    });
    expect(noteRes.status).toBe(201);

    const searchRes = await fetch(`${baseUrl}/api/knowledge/search?q=Cordis`);
    const searchJson = (await searchRes.json()) as { hits: KnowledgeSearchHit[] };
    expect(searchJson.hits.length).toBe(1);

    // 4. Subscriptions (ACG Poll & Billing Burn Rate)
    const acgPollRes = await fetch(`${baseUrl}/api/subscriptions/acg/poll`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ game: 'wuthering_waves' }),
    });
    expect(acgPollRes.status).toBe(200);

    const billCreateRes = await fetch(`${baseUrl}/api/subscriptions/billing`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        serviceName: 'Cloud Storage Pro',
        amount: 68,
        currency: 'CNY',
        cycle: 'monthly',
        nextBillingAt: '2027-01-15',
      }),
    });
    expect(billCreateRes.status).toBe(200);

    const subSummaryRes = await fetch(`${baseUrl}/api/subscriptions/summary`);
    const subSummaryJson = (await subSummaryRes.json()) as {
      acgEvents: Array<{ codes: string[] }>;
      burnRate: { monthlyTotal: number };
    };
    expect(subSummaryJson.acgEvents[0]?.codes).toContain('KIMINO2026GIFT');
    expect(subSummaryJson.burnRate.monthlyTotal).toBe(68);

    // 5. IM Pairing Code Approval -> synced to config.yaml
    const challenge = host.channels.issuePairingChallenge('feishu', 'ou_paired_sender_01');
    const pairRes = await fetch(`${baseUrl}/api/channels/approve-pairing`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ channel: 'feishu', code: challenge.code }),
    });
    expect(pairRes.status).toBe(200);
    expect(host.config.channels.feishu.allowedSenderIds).toContain('ou_paired_sender_01');

    // 6. WeChat Official QR SVG start & status polling
    const qrStartRes = await fetch(`${baseUrl}/api/channels/weixin/qr/start`, {
      method: 'POST',
      headers: csrfHeaders,
      body: '{}',
    });
    expect(qrStartRes.status).toBe(200);
    const qrStartJson = (await qrStartRes.json()) as {
      status: { state: string };
      qrSvg?: string;
    };
    expect(qrStartJson.status.state).toBe('qr_pending');
    expect(qrStartJson.qrSvg).toBeDefined();
    expect(qrStartJson.qrSvg!.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);

    const qrPoll1 = (await (
      await fetch(`${baseUrl}/api/channels/weixin/qr/status`)
    ).json()) as { status: { state: string } };
    expect(qrPoll1.status.state).toBe('qr_scanned');

    const qrPoll2 = (await (
      await fetch(`${baseUrl}/api/channels/weixin/qr/status`)
    ).json()) as { status: { state: string; ownerUserId?: string } };
    expect(qrPoll2.status.state).toBe('authenticated');
    expect(host.channels.isSenderAllowed('weixin-official', 'wx_owner_uid_7788')).toBe(true);

    // 7. Soul write-lock & Approval one-click resolution + Nightly Dream
    const directSoulOverwrite = await fetch(`${baseUrl}/api/soul/profile`, {
      method: 'PUT',
      headers: csrfHeaders,
      body: JSON.stringify({ soulMarkdown: '# Illegal direct overwrite' }),
    });
    expect(directSoulOverwrite.status).toBe(403);

    const proposeRes = await fetch(`${baseUrl}/api/soul/propose-patch`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        rationale: 'Refine concise engineering tone',
        proposedContent: '# SOUL.md\n\nConcise & warm engineering assistant Vega.\n',
      }),
    });
    expect(proposeRes.status).toBe(200);
    const proposal = ((await proposeRes.json()) as {
      proposal: { id: string; approvalToken: string };
    }).proposal;

    const pendingList = ((await (await fetch(`${baseUrl}/api/approvals`)).json()) as {
      pending: Array<{ token: string }>;
    }).pending;
    expect(pendingList.some((t) => t.token === proposal.approvalToken)).toBe(true);

    const resolveSoulRes = await fetch(
      `${baseUrl}/api/approvals/${encodeURIComponent(proposal.approvalToken)}/resolve`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          selectedOptionKey: 'approve',
          applyIfSoulPatch: true,
        }),
      },
    );
    expect(resolveSoulRes.status).toBe(200);

    const soulGet = (await (await fetch(`${baseUrl}/api/soul`)).json()) as {
      snapshot: { soulMarkdown: string };
    };
    expect(soulGet.snapshot.soulMarkdown).toContain('Concise & warm engineering assistant Vega.');

    const dreamRes = await fetch(`${baseUrl}/api/soul/dream`, {
      method: 'POST',
      headers: csrfHeaders,
      body: '{}',
    });
    expect(dreamRes.status).toBe(200);

    // 8. Worker Delegation & Approval-Gated Merge
    const delegateRes = await fetch(`${baseUrl}/api/workers/delegate`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        projectId: 'core-repo',
        driver: 'agy',
        title: 'Add health check endpoint',
        instruction: 'Implement /api/overview diagnostics and verify.',
      }),
    });
    expect(delegateRes.status).toBe(200);
    const delegatedTask = ((await delegateRes.json()) as {
      task: WorkerTaskSnapshot;
    }).task;
    expect(delegatedTask.pendingApprovalToken).toBeTruthy();

    const mergeRes = await fetch(
      `${baseUrl}/api/workers/tasks/${delegatedTask.id}/merge`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          approvalToken: delegatedTask.pendingApprovalToken,
          resolveTicketInWebUi: true,
        }),
      },
    );
    expect(mergeRes.status).toBe(200);
    expect(((await mergeRes.json()) as { task: WorkerTaskSnapshot }).task.state).toBe(
      'completed',
    );

    // 9. Worker `keep` & `discard` must also close pending `worker_merge` tickets so zero orphaned tickets remain
    const delegateKeep = ((await (
      await fetch(`${baseUrl}/api/workers/delegate`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          projectId: 'core-repo',
          driver: 'codex',
          title: 'Keep branch task',
          instruction: 'Test keep cleanup.',
        }),
      })
    ).json()) as { task: WorkerTaskSnapshot }).task;
    expect(delegateKeep.pendingApprovalToken).toBeTruthy();

    const keepRes = await fetch(`${baseUrl}/api/workers/tasks/${delegateKeep.id}/keep`, {
      method: 'POST',
      headers: csrfHeaders,
      body: '{}',
    });
    expect(keepRes.status).toBe(200);
    const pendingAfterKeep = ((await (await fetch(`${baseUrl}/api/approvals`)).json()) as {
      pending: Array<{ token: string }>;
    }).pending;
    expect(pendingAfterKeep.some((t) => t.token === delegateKeep.pendingApprovalToken)).toBe(
      false,
    );
  });

  it('closes instantaneously (<500ms) on plugin unload while multiple SSE streams & Keep-Alive sockets are open with zero leaked handles', async () => {
    const countTimers = (): number =>
      process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });
    activeHosts.push(host);
    await host.start();

    const baselineTimers = countTimers();
    const handle = await host.registerPlugin(WebUiPlugin, { port: 0 });
    expect(handle).not.toBeNull();

    const svc = host.ctx.get(KIMINO_WEBUI_SERVICE)!;
    const port = svc.getPort();

    // Open two concurrent persistent SSE connections + a Keep-Alive HTTP agent socket
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    const receivedFrames: string[] = [];

    const openSseClient = (): Promise<{ closePromise: Promise<void>; req: http.ClientRequest }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/events',
            method: 'GET',
            headers: { Host: `127.0.0.1:${port}` },
            agent: keepAliveAgent,
          },
          (res) => {
            res.setEncoding('utf8');
            let resolvedWelcome = false;
            const closePromise = new Promise<void>((resClosed) => {
              res.on('close', () => resClosed());
              res.on('end', () => resClosed());
            });
            res.on('data', (chunk: string) => {
              receivedFrames.push(chunk);
              if (!resolvedWelcome && chunk.includes('event: connected')) {
                resolvedWelcome = true;
                resolve({ closePromise, req });
              }
            });
          },
        );
        req.on('error', (err) => {
          if (!String(err).includes('socket hang up') && !String(err).includes('ECONNRESET')) {
            reject(err);
          }
        });
        req.end();
      });

    const sse1 = await openSseClient();
    const sse2 = await openSseClient();

    // Also fire a regular Keep-Alive GET request on the same agent so an idle Keep-Alive socket exists
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port,
          path: '/api/overview',
          headers: { Host: `127.0.0.1:${port}`, Connection: 'keep-alive' },
          agent: keepAliveAgent,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
    });

    // Broadcast live events and verify SSE streams receive them
    svc.broadcastEvent('custom-ping', { hello: 'sse' });
    host.approval.createTicket({
      actionType: 'mail_send',
      summary: 'Send status report',
      payload: { mailId: 'm1' },
    });

    await new Promise((r) => setTimeout(r, 40));
    const joined = receivedFrames.join('');
    expect(joined).toContain('event: custom-ping');
    expect(joined).toContain('event: approval-created');

    // Unload WebUiPlugin while SSE & Keep-Alive sockets are actively open!
    const t0 = performance.now();
    await handle!.dispose();
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(500);
    expect(svc.isRunning()).toBe(false);

    await Promise.all([sse1.closePromise, sse2.closePromise]);
    keepAliveAgent.destroy();

    expect(countTimers()).toBe(baselineTimers);

    await host.stop();
  });

  it('resolves Feishu-bound tickets from WebUI (P0-3), prevents keep/discard 403 state tearing on expired tickets, enforces P0-5 Fail-Closed high-risk worker gate, and re-mints stale plan/merge tickets (P1-6)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-webui-p03-p05-p16-'));
    tempDirs.push(tmp);
    const runtimeDir = path.join(tmp, 'runtime');
    const vaultDir = path.join(tmp, 'vault');
    const configPath = path.join(tmp, 'config.yaml');
    const envPath = path.join(tmp, '.env');
    fs.writeFileSync(
      configPath,
      [
        'paths:',
        `  vaultDir: ${JSON.stringify(vaultDir)}`,
        `  runtimeDir: ${JSON.stringify(runtimeDir)}`,
        `  dbPath: ${JSON.stringify(path.join(runtimeDir, 'kimino.db'))}`,
        `  statePath: ${JSON.stringify(path.join(runtimeDir, 'state.json'))}`,
        `  sessionsDir: ${JSON.stringify(path.join(runtimeDir, 'sessions'))}`,
        '',
      ].join('\n'),
      'utf8',
    );

    let clockMs = Date.parse('2026-12-10T09:00:00.000Z');
    const host = new KiminoHost({
      configOptions: { configPath, envPath, env: {} },
      approvalOptions: {
        now: () => new Date(clockMs),
      },
    });
    activeHosts.push(host);
    await host.start();

    // Faithful worker bridge exercising ApprovalRequiredError gates, P0-5 Fail-Closed high-risk gate, and async methods
    const receivedDriverInputs: string[] = [];
    const deferredTurns: Array<() => void> = [];

    class GateEnforcingAsyncWorkerService extends Service implements WorkerBridgeService {
      readonly tasks = new Map<string, WorkerTaskSnapshot>();
      private readonly listeners = new Set<(e: WorkerProgressEvent) => void>();

      constructor(ctx: Context) {
        super(ctx, KIMINO_SERVICES.WORKERS);
      }

      registerDriver(): () => void {
        return () => undefined;
      }

      unregisterDriver(): boolean {
        return false;
      }

      async listProjects(): Promise<WorkerProjectDescriptor[]> {
        return [];
      }

      seedTask(snap: WorkerTaskSnapshot): void {
        this.tasks.set(snap.id, structuredClone(snap));
      }

      emit(ev: WorkerProgressEvent): void {
        this.ctx.emit('kimino/worker-progress', ev);
        for (const l of this.listeners) {
          l(ev);
        }
      }

      async delegateTask(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot> {
        const snap = this.createPlanningTask(request);
        return this.finishPlanReady(snap.id);
      }

      async delegateTaskAsync(request: WorkerDelegateRequest): Promise<WorkerTaskSnapshot> {
        const snap = this.createPlanningTask(request);
        deferredTurns.push(() => {
          this.finishPlanReady(snap.id);
        });
        return structuredClone(snap);
      }

      private createPlanningTask(request: WorkerDelegateRequest): WorkerTaskSnapshot {
        const now = new Date(clockMs).toISOString();
        const taskId = `wrk_gate_${this.tasks.size + 1}`;
        const snap: WorkerTaskSnapshot = {
          id: taskId,
          projectId: request.projectId ?? null,
          driver: request.driver ?? 'agy',
          state: 'planning',
          policy: request.policy ?? 'two_touch',
          title: request.title,
          instruction: request.instruction,
          baseRepoPath: '/tmp/repo',
          worktreePath: `/tmp/worktrees/${taskId}`,
          branchName: `kimino/${taskId}`,
          remoteSessionId: null,
          planSummary: null,
          diffSummary: null,
          pendingApprovalToken: null,
          pendingQuestion: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        };
        this.tasks.set(taskId, snap);
        return snap;
      }

      private finishPlanReady(taskId: string): WorkerTaskSnapshot {
        const t = this.tasks.get(taskId)!;
        const ticket = this.ctx.get(KIMINO_SERVICES.APPROVAL)!.createTicket({
          actionType: 'worker_plan',
          summary: `Plan ready for ${t.title}`,
          payload: { taskId },
          boundChannel: 'feishu',
          boundSenderId: 'ou_feishu_initiator_01',
        });
        t.state = 'awaiting_plan_approval';
        t.planSummary = '1. Safe worktree implementation';
        t.pendingApprovalToken = ticket.token;
        this.emit({
          type: 'plan_ready',
          taskId,
          driver: t.driver,
          planSummary: t.planSummary,
          approvalToken: ticket.token,
          timestamp: new Date(clockMs).toISOString(),
        });
        return structuredClone(t);
      }

      async getTask(taskId: string): Promise<WorkerTaskSnapshot | null> {
        const t = this.tasks.get(taskId);
        return t ? structuredClone(t) : null;
      }

      async listTasks(): Promise<WorkerTaskSnapshot[]> {
        return Array.from(this.tasks.values(), (t) => structuredClone(t));
      }

      async submitPlanDecision(input: {
        taskId: string;
        decision: 'approve' | 'revise' | 'cancel';
        feedback?: string;
        approvalToken?: string;
      }): Promise<WorkerTaskSnapshot> {
        const t = this.tasks.get(input.taskId)!;
        const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL)!;
        if (input.approvalToken) {
          if (input.decision === 'approve') {
            const consumed = approvalSvc.consumeApprovedTicket(input.approvalToken, 'worker_plan');
            if (consumed.payload.taskId !== input.taskId) {
              throw new Error('Mismatched plan ticket taskId');
            }
          } else {
            const found = approvalSvc.getTicket(input.approvalToken);
            if (!found) {
              throw new Error('Plan ticket not found');
            }
          }
        }
        t.state = input.decision === 'cancel' ? 'cancelled' : 'running';
        t.pendingApprovalToken = null;
        return structuredClone(t);
      }

      async submitPlanDecisionAsync(input: {
        taskId: string;
        decision: 'approve' | 'revise' | 'cancel';
        feedback?: string;
        approvalToken?: string;
      }): Promise<WorkerTaskSnapshot> {
        const immediate = await this.submitPlanDecision(input);
        if (input.decision === 'approve') {
          deferredTurns.push(() => {
            const t = this.tasks.get(input.taskId)!;
            t.state = 'awaiting_merge';
            this.emit({
              type: 'state_changed',
              taskId: t.id,
              driver: t.driver,
              previousState: 'running',
              state: 'awaiting_merge',
              timestamp: new Date(clockMs).toISOString(),
            });
          });
        }
        return immediate;
      }

      async replyToWorker(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot> {
        const t = this.tasks.get(payload.taskId)!;
        const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL)!;
        const tk = payload.approvalToken
          ? approvalSvc.getTicket(payload.approvalToken)
          : t.pendingApprovalToken
            ? approvalSvc.getTicket(t.pendingApprovalToken)
            : undefined;

        if (tk && tk.actionType === 'worker_high_risk') {
          const preApproved =
            payload.decision === undefined &&
            Boolean(payload.approvalToken) &&
            tk.status === 'approved';
          if (payload.decision === 'approve' || preApproved) {
            const consumed = approvalSvc.consumeApprovedTicket(tk.token, 'worker_high_risk');
            if (consumed.selectedOptionKey && consumed.selectedOptionKey !== 'approve') {
              throw new Error('Ticket option does not authorize high-risk operation');
            }
            receivedDriverInputs.push(payload.message ?? 'Approved: proceed with the operation.');
          } else if (payload.decision === 'cancel') {
            if (tk.status === 'pending') {
              approvalSvc.resolveByCallback({
                token: tk.token,
                decision: 'reject',
                selectedOptionKey: 'cancel',
                channel: 'cli',
                senderId: 'cli-local',
              });
            }
            t.state = 'cancelled';
            t.pendingApprovalToken = null;
            return structuredClone(t);
          } else {
            // P0-5 Fail-Closed: missing decision or revise denies high-risk execution!
            if (tk.status === 'pending') {
              approvalSvc.resolveByCallback({
                token: tk.token,
                decision: 'reject',
                selectedOptionKey: 'revise',
                channel: 'cli',
                senderId: 'cli-local',
                ...(payload.message ? { note: payload.message } : {}),
              });
            }
            receivedDriverInputs.push(
              `User DENIED high-risk operation (decision: reject / deny). ${payload.message ?? ''}`.trim(),
            );
          }
        } else {
          receivedDriverInputs.push(payload.message ?? '');
        }

        t.state = 'running';
        t.pendingApprovalToken = null;
        t.pendingQuestion = null;
        return structuredClone(t);
      }

      async replyToWorkerAsync(payload: WorkerUserReplyPayload): Promise<WorkerTaskSnapshot> {
        const snap = await this.replyToWorker(payload);
        if (snap.state === 'running') {
          deferredTurns.push(() => {
            const t = this.tasks.get(payload.taskId)!;
            t.state = 'completed';
            this.emit({
              type: 'completed',
              taskId: t.id,
              driver: t.driver,
              summary: 'Completed after reply',
              timestamp: new Date(clockMs).toISOString(),
            });
          });
        }
        return snap;
      }

      async mergeWorktree(input: {
        taskId: string;
        approvalToken: string;
      }): Promise<WorkerTaskSnapshot> {
        const approvalSvc = this.ctx.get(KIMINO_SERVICES.APPROVAL)!;
        const consumed = approvalSvc.consumeApprovedTicket(input.approvalToken, 'worker_merge');
        if (consumed.payload.taskId !== input.taskId) {
          throw new Error('Ticket taskId mismatch');
        }
        const t = this.tasks.get(input.taskId)!;
        t.state = 'completed';
        t.pendingApprovalToken = null;
        return structuredClone(t);
      }

      async keepWorktreeBranch(taskId: string): Promise<WorkerTaskSnapshot> {
        const t = this.tasks.get(taskId)!;
        t.state = 'completed';
        t.pendingApprovalToken = null;
        return structuredClone(t);
      }

      async discardWorktree(taskId: string): Promise<WorkerTaskSnapshot> {
        const t = this.tasks.get(taskId)!;
        t.state = 'cancelled';
        t.pendingApprovalToken = null;
        return structuredClone(t);
      }

      subscribeEvents(listener: (event: WorkerProgressEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      }
    }

    const workerSvc = new GateEnforcingAsyncWorkerService(host.ctx);
    await host.registerPlugin(WebUiPlugin, { port: 0 });
    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();
    const csrfHeaders = {
      'Content-Type': 'application/json',
      'X-Kimino-Csrf': '1',
    };

    // Verify compiled client bundle includes the 3 explicit P0-5 high-risk action buttons
    const appJsText = await (await fetch(`${baseUrl}/app.js`)).text();
    expect(appJsText).toContain('high-risk-approve');
    expect(appJsText).toContain('high-risk-revise');
    expect(appJsText).toContain('high-risk-cancel');
    expect(appJsText).toContain('批准高危操作');
    expect(appJsText).toContain('拒绝并改走安全方案');

    // 1. P0-3: Ticket created by external Feishu user (`boundSenderId: 'ou_feishu_user_99'`)
    //    is resolved smoothly with HTTP 200 via WebUI (`channel: 'webui', senderId: 'webui-local'`)
    const feishuMailTicket = host.approval.createTicket({
      actionType: 'mail_send',
      summary: '飞书发起的外发邮件审批',
      payload: { accountId: 'primary', to: ['team@example.com'], subject: 'Weekly' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_user_99',
    });

    const resolveFeishuRes = await fetch(
      `${baseUrl}/api/approvals/${encodeURIComponent(feishuMailTicket.token)}/resolve`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ selectedOptionKey: 'approve' }),
      },
    );
    expect(resolveFeishuRes.status).toBe(200);
    const resolvedTicketSnap = host.approval.getTicket(feishuMailTicket.token)!;
    expect(resolvedTicketSnap.status).toBe('approved');
    expect(resolvedTicketSnap.resolvedByChannel).toBe('webui');
    expect(resolvedTicketSnap.resolvedBySenderId).toBe('webui-local');

    // 2. P0-3: `keep` and `discard` with an ALREADY-EXPIRED `pendingApprovalToken` MUST return 200 OK
    //    with zero trailing 403 error and zero state tearing!
    const shortLivedKeepTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: 'Short-lived Feishu merge ticket (keep test)',
      payload: { taskId: 'wrk_expired_keep' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_user_99',
      ttlSeconds: 5,
    });
    const shortLivedDiscardTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: 'Short-lived Feishu merge ticket (discard test)',
      payload: { taskId: 'wrk_expired_discard' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_user_99',
      ttlSeconds: 5,
    });
    const nowIso = new Date(clockMs).toISOString();
    workerSvc.seedTask({
      id: 'wrk_expired_keep',
      projectId: 'core-repo',
      driver: 'agy',
      state: 'awaiting_merge',
      policy: 'two_touch',
      title: 'Keep with expired ticket',
      instruction: 'Test keep',
      baseRepoPath: '/tmp/repo',
      worktreePath: '/tmp/wt/keep',
      branchName: 'kimino/wrk_expired_keep',
      remoteSessionId: null,
      planSummary: null,
      diffSummary: null,
      pendingApprovalToken: shortLivedKeepTicket.token,
      pendingQuestion: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    workerSvc.seedTask({
      id: 'wrk_expired_discard',
      projectId: 'core-repo',
      driver: 'agy',
      state: 'awaiting_merge',
      policy: 'two_touch',
      title: 'Discard with expired ticket',
      instruction: 'Test discard',
      baseRepoPath: '/tmp/repo',
      worktreePath: '/tmp/wt/discard',
      branchName: 'kimino/wrk_expired_discard',
      remoteSessionId: null,
      planSummary: null,
      diffSummary: null,
      pendingApprovalToken: shortLivedDiscardTicket.token,
      pendingQuestion: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Advance clock past TTL so both tickets expire!
    clockMs += 10_000;
    expect(host.approval.getTicket(shortLivedKeepTicket.token)?.status).toBe('expired');
    expect(host.approval.getTicket(shortLivedDiscardTicket.token)?.status).toBe('expired');

    const keepExpiredRes = await fetch(`${baseUrl}/api/workers/tasks/wrk_expired_keep/keep`, {
      method: 'POST',
      headers: csrfHeaders,
      body: '{}',
    });
    expect(keepExpiredRes.status).toBe(200);
    expect(((await keepExpiredRes.json()) as { task: WorkerTaskSnapshot }).task.state).toBe(
      'completed',
    );

    const discardExpiredRes = await fetch(
      `${baseUrl}/api/workers/tasks/wrk_expired_discard/discard`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: '{}',
      },
    );
    expect(discardExpiredRes.status).toBe(200);
    expect(((await discardExpiredRes.json()) as { task: WorkerTaskSnapshot }).task.state).toBe(
      'cancelled',
    );

    // 3. P0-5: High-risk worker ticket Fail-Closed when `/reply` omits `decision: 'approve'`,
    //    and succeeds ONLY when `decision: 'approve'` is explicitly submitted!
    const highRiskDenyTicket = host.approval.createTicket({
      actionType: 'worker_high_risk',
      summary: 'Execute destructive migration script',
      payload: { taskId: 'wrk_hr_deny' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_user_99',
    });
    workerSvc.seedTask({
      id: 'wrk_hr_deny',
      projectId: 'core-repo',
      driver: 'codex',
      state: 'awaiting_user_input',
      policy: 'two_touch',
      title: 'High-risk deny test',
      instruction: 'Migrate schema',
      baseRepoPath: '/tmp/repo',
      worktreePath: '/tmp/wt/hr_deny',
      branchName: 'kimino/wrk_hr_deny',
      remoteSessionId: null,
      planSummary: null,
      diffSummary: null,
      pendingApprovalToken: highRiskDenyTicket.token,
      pendingQuestion: 'rm -rf dist && force push?',
      errorMessage: null,
      createdAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
    });

    // Omit `decision: 'approve'` -> MUST reject ticket and send DENIED to driver!
    const implicitReplyRes = await fetch(`${baseUrl}/api/workers/tasks/wrk_hr_deny/reply`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ message: '随便回复一句话但未显式点击批准' }),
    });
    expect(implicitReplyRes.status).toBe(200);
    expect(host.approval.getTicket(highRiskDenyTicket.token)?.status).toBe('rejected');
    expect(receivedDriverInputs[receivedDriverInputs.length - 1]).toContain(
      'User DENIED high-risk operation',
    );

    // Now test explicit `decision: 'approve'` -> ticket is approved by `webui-local` and consumed!
    const highRiskAllowTicket = host.approval.createTicket({
      actionType: 'worker_high_risk',
      summary: 'Run approved sandbox database seed',
      payload: { taskId: 'wrk_hr_allow' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_user_99',
    });
    workerSvc.seedTask({
      id: 'wrk_hr_allow',
      projectId: 'core-repo',
      driver: 'codex',
      state: 'awaiting_user_input',
      policy: 'two_touch',
      title: 'High-risk allow test',
      instruction: 'Seed database',
      baseRepoPath: '/tmp/repo',
      worktreePath: '/tmp/wt/hr_allow',
      branchName: 'kimino/wrk_hr_allow',
      remoteSessionId: null,
      planSummary: null,
      diffSummary: null,
      pendingApprovalToken: highRiskAllowTicket.token,
      pendingQuestion: 'Run sandbox seed script?',
      errorMessage: null,
      createdAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
    });

    const explicitApproveRes = await fetch(`${baseUrl}/api/workers/tasks/wrk_hr_allow/reply`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        decision: 'approve',
        approvalToken: highRiskAllowTicket.token,
      }),
    });
    expect(explicitApproveRes.status).toBe(200);
    const consumedHr = host.approval.getTicket(highRiskAllowTicket.token)!;
    expect(consumedHr.status).toBe('consumed');
    expect(consumedHr.resolvedByChannel).toBe('webui');
    expect(consumedHr.resolvedBySenderId).toBe('webui-local');
    expect(receivedDriverInputs[receivedDriverInputs.length - 1]).toBe(
      'Approved: proceed with the operation.',
    );

    // 4. P1-6: Stale / expired `worker_plan` and `worker_merge` tickets on valid tasks are automatically
    //    re-minted and consumed in authenticated WebUI requests, while forged tokens still return 403!
    const stalePlanTicket = host.approval.createTicket({
      actionType: 'worker_plan',
      summary: 'Stale plan ticket',
      payload: { taskId: 'wrk_stale_flow' },
      ttlSeconds: 5,
    });
    workerSvc.seedTask({
      id: 'wrk_stale_flow',
      projectId: 'core-repo',
      driver: 'agy',
      state: 'awaiting_plan_approval',
      policy: 'two_touch',
      title: 'Stale ticket recovery task',
      instruction: 'Recover from expired tickets',
      baseRepoPath: '/tmp/repo',
      worktreePath: '/tmp/wt/stale',
      branchName: 'kimino/wrk_stale_flow',
      remoteSessionId: null,
      planSummary: '1. Plan',
      diffSummary: null,
      pendingApprovalToken: stalePlanTicket.token,
      pendingQuestion: null,
      errorMessage: null,
      createdAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
    });

    clockMs += 10_000;
    expect(host.approval.getTicket(stalePlanTicket.token)?.status).toBe('expired');

    const stalePlanApproveRes = await fetch(
      `${baseUrl}/api/workers/tasks/wrk_stale_flow/plan-decision`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          decision: 'approve',
          approvalToken: stalePlanTicket.token,
        }),
      },
    );
    expect(stalePlanApproveRes.status).toBe(200);
    expect(((await stalePlanApproveRes.json()) as { task: WorkerTaskSnapshot }).task.state).toBe(
      'running',
    );

    // Now transition task to `awaiting_merge` with an expired `worker_merge` ticket
    const staleMergeTicket = host.approval.createTicket({
      actionType: 'worker_merge',
      summary: 'Stale merge ticket',
      payload: { taskId: 'wrk_stale_flow' },
      ttlSeconds: 5,
    });
    const staleMergeTask = (await workerSvc.getTask('wrk_stale_flow'))!;
    workerSvc.seedTask({
      ...staleMergeTask,
      state: 'awaiting_merge',
      pendingApprovalToken: staleMergeTicket.token,
    });

    clockMs += 10_000;
    expect(host.approval.getTicket(staleMergeTicket.token)?.status).toBe('expired');

    // Forged unrelated token MUST STILL be rejected with 403!
    const forgedMergeRes = await fetch(`${baseUrl}/api/workers/tasks/wrk_stale_flow/merge`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        approvalToken: 'apr_forged_bogus_token_999',
        resolveTicketInWebUi: true,
      }),
    });
    expect(forgedMergeRes.status).toBe(403);

    // WebUI admin approving merge with the task's expired token re-mints & merges cleanly (200)!
    const staleMergeRes = await fetch(`${baseUrl}/api/workers/tasks/wrk_stale_flow/merge`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        approvalToken: staleMergeTicket.token,
        resolveTicketInWebUi: true,
      }),
    });
    expect(staleMergeRes.status).toBe(200);
    expect(((await staleMergeRes.json()) as { task: WorkerTaskSnapshot }).task.state).toBe(
      'completed',
    );

    // 5. P2-2: Non-blocking `async: true` worker delegation & plan-decision returns HTTP 202 immediately
    //    before background driver turn completes!
    const asyncDelRes = await fetch(`${baseUrl}/api/workers/delegate`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        projectId: 'core-repo',
        driver: 'agy',
        title: 'Async non-blocking task',
        instruction: 'Verify HTTP 202 immediate return',
        async: true,
      }),
    });
    expect(asyncDelRes.status).toBe(202);
    const asyncDelJson = (await asyncDelRes.json()) as {
      ok: boolean;
      async: boolean;
      task: WorkerTaskSnapshot;
    };
    expect(asyncDelJson.ok).toBe(true);
    expect(asyncDelJson.async).toBe(true);
    // Returned immediately in `planning` state while deferred turn has not executed yet!
    expect(asyncDelJson.task.state).toBe('planning');
    expect(deferredTurns.length).toBe(1);

    // Release background planning turn -> transitions to `awaiting_plan_approval`
    deferredTurns.shift()!();
    const afterBgPlan = await workerSvc.getTask(asyncDelJson.task.id);
    expect(afterBgPlan?.state).toBe('awaiting_plan_approval');

    // Non-blocking `async: true` plan-decision returns HTTP 202 immediately in `running` state
    const asyncPlanRes = await fetch(
      `${baseUrl}/api/workers/tasks/${asyncDelJson.task.id}/plan-decision`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          decision: 'approve',
          approvalToken: afterBgPlan!.pendingApprovalToken,
          async: true,
        }),
      },
    );
    expect(asyncPlanRes.status).toBe(202);
    const asyncPlanJson = (await asyncPlanRes.json()) as {
      async: boolean;
      task: WorkerTaskSnapshot;
    };
    expect(asyncPlanJson.async).toBe(true);
    expect(asyncPlanJson.task.state).toBe('running');
    expect(deferredTurns.length).toBe(1);
    deferredTurns.shift()!();
    expect((await workerSvc.getTask(asyncDelJson.task.id))?.state).toBe('awaiting_merge');
  });

  it('restores SQLite-persisted pending approvals across host restarts (P1-6) and decouples GET /api/overview full counts from 50/30 preview slices (P2-4)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-webui-restart-p24-'));
    tempDirs.push(tmp);
    const vaultDir = path.join(tmp, 'vault');
    const runtimeDir = path.join(tmp, 'runtime');
    const dbPath = path.join(runtimeDir, 'kimino.db');
    const configPath = path.join(tmp, 'config.yaml');
    const envPath = path.join(tmp, '.env');

    fs.writeFileSync(
      configPath,
      [
        'paths:',
        `  vaultDir: ${JSON.stringify(vaultDir)}`,
        `  runtimeDir: ${JSON.stringify(runtimeDir)}`,
        `  dbPath: ${JSON.stringify(dbPath)}`,
        `  statePath: ${JSON.stringify(path.join(runtimeDir, 'state.json'))}`,
        `  sessionsDir: ${JSON.stringify(path.join(runtimeDir, 'sessions'))}`,
        'embedding:',
        '  mode: "local_only"',
        '',
      ].join('\n'),
      'utf8',
    );

    // Phase 1: Boot Host #1 with LocalStoragePlugin, create a Feishu-bound ticket + 65 Todos + 36 ACG events, then stop!
    const host1 = new KiminoHost({
      configOptions: { configPath, envPath, env: {} },
    });
    await host1.start();
    await host1.registerPlugin(LocalStoragePlugin, {
      watch: false,
      reindexOnStart: false,
      renderTodoViewOnStart: false,
    });
    await host1.registerPlugin(AcgRadarPlugin, {
      enableSchedules: false,
      renderViewOnStart: false,
    });

    const persistedTicket = host1.approval.createTicket({
      actionType: 'mail_delete',
      summary: '重启前由飞书发起的邮件删除待决票据',
      payload: { mailId: 'mail_persist_01' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_feishu_restart_owner',
      ttlSeconds: 3600,
    });

    const todoSvc1 = host1.ctx.get(KIMINO_SERVICES.TODO)!;
    for (let i = 1; i <= 65; i += 1) {
      const created = await todoSvc1.create({
        title: `Bulk Todo #${i}`,
        priority: i % 2 === 0 ? 'P1' : 'P2',
      });
      if (i <= 5) {
        await todoSvc1.complete(created.id);
      }
    }

    const acgSvc1 = host1.ctx.get(KIMINO_ACG_RADAR_SERVICE)!;
    const bulkAcgItems = Array.from({ length: 36 }, (_, idx) => ({
      guid: `acg_bulk_guid_${idx + 1}`,
      game: 'wuthering_waves' as const,
      title: `《鸣潮》福利动态 #${idx + 1}`,
      content: `兑换码：WUWACODE${String(idx + 1).padStart(4, '0')}`,
      rawSource: 'acg:wuthering_waves:test',
    }));
    await acgSvc1.ingestItems(bulkAcgItems);

    await host1.stop();

    // Phase 2: Boot fresh Host #2 against the same SQLite database and mount WebUiPlugin!
    const host2 = new KiminoHost({
      configOptions: { configPath, envPath, env: {} },
    });
    activeHosts.push(host2);
    await host2.start();
    await host2.registerPlugin(LocalStoragePlugin, {
      watch: false,
      reindexOnStart: false,
      renderTodoViewOnStart: false,
    });
    await host2.registerPlugin(AcgRadarPlugin, {
      enableSchedules: false,
      renderViewOnStart: false,
    });
    await host2.registerPlugin(WebUiPlugin, { port: 0 });

    const baseUrl2 = host2.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();

    // 1. Verify P2-4: `GET /api/overview` reports TRUE full counts (> 50 todos, > 30 ACG events)
    //    while keeping preview slices bounded at 50 and 30!
    //    Note: AcgRadarPlugin automatically creates 1 P0 redemption-reminder Todo per code event (36 Todos),
    //    so total Todos in SQLite = 65 manual + 36 ACG = 101 (96 open, 5 done)!
    const overviewRes = await fetch(`${baseUrl2}/api/overview`);
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      pendingApprovals: Array<{ token: string }>;
      recentTodos: unknown[];
      recentAcgEvents: unknown[];
      stats: {
        todos: { total: number; open: number; done: number };
        acg: { totalEvents: number; codesCount: number };
      };
    };
    expect(overviewJson.stats.todos).toEqual({
      total: 101,
      open: 96,
      done: 5,
    });
    expect(overviewJson.recentTodos).toHaveLength(50);
    expect(overviewJson.stats.acg).toEqual({
      totalEvents: 36,
      codesCount: 36,
    });
    expect(overviewJson.recentAcgEvents).toHaveLength(30);

    // 2. Verify P1-6 + P0-3: Pending approval ticket survived restart in SQLite and resolves cleanly with 200 in WebUI!
    expect(overviewJson.pendingApprovals.some((t) => t.token === persistedTicket.token)).toBe(
      true,
    );

    const resolveAfterRestart = await fetch(
      `${baseUrl2}/api/approvals/${encodeURIComponent(persistedTicket.token)}/resolve`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kimino-Csrf': '1',
        },
        body: JSON.stringify({ selectedOptionKey: 'approve' }),
      },
    );
    expect(resolveAfterRestart.status).toBe(200);
    expect(host2.approval.getTicket(persistedTicket.token)?.status).toBe('approved');
  });
});
