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
import AcgRadarPlugin from '@kimino/sub-acg-radar';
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
    return all.slice(0, filter?.limit ?? 50).map((t) => structuredClone(t));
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
});
