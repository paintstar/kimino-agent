import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  applyYamlDocumentPatch,
  type LLMGenerateResponse,
  type WorkerDriverContract,
  type WorkerTaskSnapshot,
} from '@kimino/core';
import type { LLMTransportAdapter } from '@kimino/ai';
import type {
  WeixinOfficialTransport,
  WeixinPersistedSession,
  WeixinPollUpdatesResult,
  WeixinQrCodeTicket,
  WeixinQrPollResult,
  WeixinRawInboundMessage,
} from '@kimino/channel-weixin-official';
import {
  SqliteStore,
  float32ToVecBuffer,
  toVecRowId,
} from '@kimino/storage-local';
import {
  createKiminoDaemon,
  loadPersistedAllowlist,
  runCli,
  type CliDependencies,
  type KiminoDaemon,
  type KiminoStatusReport,
} from '../src/index.js';

function createCaptureStream(): {
  stream: PassThrough;
  readText: () => string;
} {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer | string) => {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  });
  return {
    stream,
    readText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

async function execCliCapture(
  args: readonly string[],
  deps: CliDependencies = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out = createCaptureStream();
  const err = createCaptureStream();
  const exitCode = await runCli(['node', 'kimino', ...args], {
    ...deps,
    stdout: out.stream,
    stderr: err.stream,
  });
  return {
    exitCode,
    stdout: out.readText(),
    stderr: err.readText(),
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition did not settle within ${timeoutMs}ms`);
}

class LiveHotMountWeixinTransport implements WeixinOfficialTransport {
  qrPollStep = 0;
  pollUpdatesCount = 0;
  readonly sentTexts: Array<{ chatId: string; text: string }> = [];
  private readonly inboundQueue: WeixinRawInboundMessage[] = [];
  private wakePendingPoll: (() => void) | null = null;

  pushInboundText(params: { senderId: string; chatId: string; text: string }): void {
    this.inboundQueue.push({
      messageId: `wx_in_${Date.now()}_${Math.random()}`,
      senderId: params.senderId,
      chatId: params.chatId,
      contextToken: 'ctx_live_hot',
      timestampMs: Date.now(),
      items: [{ type: 'text', text: params.text }],
    });
    const wake = this.wakePendingPoll;
    this.wakePendingPoll = null;
    wake?.();
  }

  async fetchQrCode(): Promise<WeixinQrCodeTicket> {
    return {
      qrcodeId: 'qr_stage3_hot_1',
      qrContent: 'https://weixin.qq.com/x/kimino_stage3_hot',
      expiresInSeconds: 180,
    };
  }

  async pollQrStatus(): Promise<WeixinQrPollResult> {
    this.qrPollStep += 1;
    if (this.qrPollStep === 1) {
      return { status: 'scanned' };
    }
    return {
      status: 'confirmed',
      botToken: 'wx_bot_tok_stage3_live',
      accountId: 'wx_bot_acc_stage3',
      ownerUserId: 'wx_live_owner_88',
    };
  }

  async pollUpdates(
    _session: WeixinPersistedSession,
    cursor: string,
    _timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WeixinPollUpdatesResult> {
    this.pollUpdatesCount += 1;
    if (this.inboundQueue.length > 0) {
      const batch = this.inboundQueue.splice(0, this.inboundQueue.length);
      return { messages: batch, nextCursor: `${cursor}_1` };
    }

    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        if (this.wakePendingPoll === finish) {
          this.wakePendingPoll = null;
        }
        resolve();
      };
      const finish = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.wakePendingPoll = finish;
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    const batch = this.inboundQueue.splice(0, this.inboundQueue.length);
    return { messages: batch, nextCursor: cursor };
  }

  async sendText(
    _session: WeixinPersistedSession,
    params: { chatId: string; text: string },
  ): Promise<{ messageId: string }> {
    this.sentTexts.push({ chatId: params.chatId, text: params.text });
    return { messageId: `wx_out_${this.sentTexts.length}` };
  }

  async sendImage(): Promise<{ messageId: string }> {
    return { messageId: 'wx_img_out_1' };
  }
}

describe('Stage 3 Cross-Plane CLI & WebUI Regressions (P0-3, P0-5, P1-6, P1-7, P1-8, P2-2, P2-3)', () => {
  let sandboxDir: string;
  let daemon: KiminoDaemon | null = null;

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-stage3-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('P1-8: "kimino login weixin" auto-persists ownerUserId to allowlist and wakes a running KiminoDaemon over IPC to start WeChat long-polling with zero restart', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt-wx');
    const vaultDir = path.join(sandboxDir, 'vault-wx');
    const configPath = path.join(runtimeDir, 'config.yaml');

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    // Enable `channels.weixinOfficial.enabled: true` in config.yaml BEFORE any session file exists!
    fs.writeFileSync(
      configPath,
      applyYamlDocumentPatch(fs.readFileSync(configPath, 'utf8'), {
        channels: {
          weixinOfficial: {
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    const sharedWxTransport = new LiveHotMountWeixinTransport();
    const mockLlm: LLMTransportAdapter = {
      async generate(ctx): Promise<LLMGenerateResponse> {
        return {
          slot: ctx.slot,
          provider: 'mock',
          model: 'mock-chat',
          text: '微信热挂载在线回复成功！',
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    };

    daemon = createKiminoDaemon({
      homeDir: sandboxDir,
      configPath,
      configOptions: { homeDir: sandboxDir, env: {} },
      plugins: {
        ai: { env: {}, llm: { transport: mockLlm } },
        storageLocal: { watch: false },
        soul: { proactive: { enableSchedules: false } },
        acgRadar: { enableSchedules: false },
        feeds: { enableSchedules: false },
        billing: { enableSchedules: false },
        calendar: { enableSchedules: false },
        mail: { autoStartIdle: false },
        driverAgy: { binaryChecker: async () => false },
        driverCodex: { binaryChecker: async () => false },
        driverCc: { binaryChecker: async () => false },
        weixinOfficial: {
          transport: sharedWxTransport,
        },
        webui: { port: 0 },
      },
    });
    await daemon.start();

    // Before `kimino login weixin`: no session exists -> zero long-polls & owner is NOT allowed yet
    expect(sharedWxTransport.pollUpdatesCount).toBe(0);
    expect(daemon.host.channels.isSenderAllowed('weixin-official', 'wx_live_owner_88')).toBe(
      false,
    );
    expect(daemon.host.health.getHealth('channel-weixin-official')?.state).toBe('degraded');

    // Run `kimino login weixin` in CLI against the live background daemon!
    const loginRes = await execCliCapture(['--config', configPath, 'login', 'weixin'], {
      homeDir: sandboxDir,
      weixinTransport: sharedWxTransport,
    });
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout).toContain('wx_live_owner_88');
    expect(loginRes.stdout).toContain('热激活微信通道');

    // 1. Both `paired-allowlist.json` and `config.yaml` persisted `wx_live_owner_88`
    const persistedMap = loadPersistedAllowlist(daemon.controlPaths.allowlistFilePath);
    expect(persistedMap['weixin-official']).toContain('wx_live_owner_88');
    expect(fs.readFileSync(configPath, 'utf8')).toContain('wx_live_owner_88');

    // 2. Without restarting Daemon, allowlist is active in memory AND WeChat long-poll loop is live!
    expect(daemon.host.channels.isSenderAllowed('weixin-official', 'wx_live_owner_88')).toBe(
      true,
    );
    await waitForCondition(() => sharedWxTransport.pollUpdatesCount >= 1);

    // 3. Push a real inbound WeChat message from `wx_live_owner_88` -> Butler replies immediately!
    sharedWxTransport.pushInboundText({
      senderId: 'wx_live_owner_88',
      chatId: 'wx_chat_live_88',
      text: '刚扫完码，能收到吗？',
    });

    await waitForCondition(() => sharedWxTransport.sentTexts.length >= 1);
    expect(sharedWxTransport.sentTexts[0]?.text).toContain('微信热挂载在线回复成功！');
  });

  it('P2-3: offline "kimino status" and "kimino tasks" open SQLite strictly readonly (never dropping chunks_vec when embedding.dimensions differs, and handling empty DB files gracefully)', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt-ro');
    const vaultDir = path.join(sandboxDir, 'vault-ro');
    const configPath = path.join(runtimeDir, 'config.yaml');
    const dbPath = path.join(runtimeDir, 'kimino.db');

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    // Case A: Uninitialized 0-byte empty `kimino.db` file -> offline `status` & `tasks` return cleanly
    fs.writeFileSync(dbPath, '');
    const emptyStatusRes = await execCliCapture(
      ['--config', configPath, 'status', '--json'],
      { homeDir: sandboxDir },
    );
    expect(emptyStatusRes.exitCode).toBe(0);
    expect((JSON.parse(emptyStatusRes.stdout) as KiminoStatusReport).todos.openCount).toBe(0);

    const emptyTasksRes = await execCliCapture(
      ['--config', configPath, 'tasks', 'list', '--json'],
      { homeDir: sandboxDir },
    );
    expect(emptyTasksRes.exitCode).toBe(0);
    expect(JSON.parse(emptyTasksRes.stdout)).toEqual([]);

    fs.rmSync(dbPath, { force: true });

    // Case B: Real SQLite DB initialized with 4-dim `chunks_vec` + vector row + todo + worker task
    const seedStore = new SqliteStore({
      dbPath,
      embeddingDimensions: 4,
    });
    const nowIso = '2026-12-10T09:00:00.000Z';
    seedStore.db
      .prepare(
        `INSERT INTO chunks (
           rowid, chunk_id, relative_path, chunk_index, title, content, content_hash, has_vector, updated_at
         ) VALUES (1, 'chk_vec_1', 'knowledge/note.md', 0, 'Vec Note', 'Vector content', 'hash1', 1, ?)`,
      )
      .run(nowIso);
    seedStore.db
      .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
      .run(toVecRowId(1), float32ToVecBuffer(new Float32Array([1, 0, 0, 0])));
    seedStore.db
      .prepare(
        `INSERT INTO tasks (id, title, status, priority, source_type, created_at, updated_at)
         VALUES ('todo_ro_1', 'Verify readonly status', 'todo', 'P0', 'manual', ?, ?)`,
      )
      .run(nowIso, nowIso);
    seedStore.db
      .prepare(
        `INSERT INTO worker_tasks (
           id, project_id, driver, state, policy, title, instruction, worktree_path, created_at, updated_at
         ) VALUES ('wrk_ro_1', 'proj-1', 'agy', 'awaiting_merge', 'two_touch', 'Readonly task', 'Inspect', '/tmp/wt', ?, ?)`,
      )
      .run(nowIso, nowIso);
    seedStore.close();

    // Change `embedding.dimensions` in `config.yaml` from 4 -> 1536!
    fs.writeFileSync(
      configPath,
      applyYamlDocumentPatch(fs.readFileSync(configPath, 'utf8'), {
        embedding: {
          dimensions: 1536,
        },
      }),
      'utf8',
    );

    // Run offline `kimino status --json`, `kimino tasks list --json`, and `kimino tasks show wrk_ro_1 --json`
    const statusRes = await execCliCapture(['--config', configPath, 'status', '--json'], {
      homeDir: sandboxDir,
    });
    expect(statusRes.exitCode).toBe(0);
    const parsedStatus = JSON.parse(statusRes.stdout) as KiminoStatusReport;
    expect(parsedStatus.source).toBe('offline_snapshot');
    expect(parsedStatus.todos.openCount).toBe(1);
    expect(parsedStatus.workers.totalCount).toBe(1);

    const tasksListRes = await execCliCapture(
      ['--config', configPath, 'tasks', 'list', '--json'],
      { homeDir: sandboxDir },
    );
    expect(tasksListRes.exitCode).toBe(0);
    const parsedTasks = JSON.parse(tasksListRes.stdout) as WorkerTaskSnapshot[];
    expect(parsedTasks).toHaveLength(1);
    expect(parsedTasks[0]?.id).toBe('wrk_ro_1');

    const taskShowRes = await execCliCapture(
      ['--config', configPath, 'tasks', 'show', 'wrk_ro_1', '--json'],
      { homeDir: sandboxDir },
    );
    expect(taskShowRes.exitCode).toBe(0);
    expect((JSON.parse(taskShowRes.stdout) as WorkerTaskSnapshot).title).toBe('Readonly task');

    // Verify `chunks_vec` (`float[4]`), its stored vector row, `chunks.has_vector`, and `storage_meta` were 100% UNTOUCHED!
    const verifyStore = new SqliteStore({
      dbPath,
      readonly: true,
    });
    try {
      expect(verifyStore.listTables()).toContain('chunks_vec');
      expect(verifyStore.embeddingDimensions).toBe(4);
      expect(verifyStore.getMeta('embedding_dimensions')).toBe('4');

      const vecRow = verifyStore.db
        .prepare('SELECT rowid FROM chunks_vec WHERE rowid = ?')
        .get(toVecRowId(1)) as { rowid: number | bigint } | undefined;
      expect(Number(vecRow?.rowid)).toBe(1);

      const chunkRow = verifyStore.db
        .prepare("SELECT has_vector FROM chunks WHERE chunk_id = 'chk_vec_1'")
        .get() as { has_vector: number } | undefined;
      expect(chunkRow?.has_vector).toBe(1);
    } finally {
      verifyStore.close();
    }
  });

  it('Full-Stack Daemon + WebUI + WorkerSupervisor: enforces allowlist revocation across restarts (P1-7), SQLite ticket survival across restarts (P1-6/P0-3), non-blocking async worker delegation (P2-2), and P0-5 Fail-Closed high-risk gate', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt-full');
    const vaultDir = path.join(sandboxDir, 'vault-full');
    const configPath = path.join(runtimeDir, 'config.yaml');

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    const createTestDaemon = () =>
      createKiminoDaemon({
        homeDir: sandboxDir,
        configPath,
        configOptions: { homeDir: sandboxDir, env: {} },
        plugins: {
          ai: { env: {} },
          storageLocal: { watch: false, reindexOnStart: false },
          soul: { proactive: { enableSchedules: false } },
          acgRadar: { enableSchedules: false },
          feeds: { enableSchedules: false },
          billing: { enableSchedules: false },
          calendar: { enableSchedules: false },
          mail: { autoStartIdle: false },
          driverAgy: { binaryChecker: async () => false },
          driverCodex: { binaryChecker: async () => false },
          driverCc: { binaryChecker: async () => false },
          webui: { port: 0 },
        },
      });

    daemon = createTestDaemon();
    await daemon.start();

    let baseUrl = daemon.getWebUiUrl()!;
    const csrfHeaders = {
      'Content-Type': 'application/json',
      'X-Kimino-Csrf': '1',
    };

    // 1. P1-7 on full KiminoDaemon: pair two Feishu users via CLI, then revoke one via WebUI PATCH /api/config
    const ch1 = daemon.host.channels.issuePairingChallenge('feishu', 'ou_daemon_keep');
    const ch2 = daemon.host.channels.issuePairingChallenge('feishu', 'ou_daemon_revoked');
    expect(daemon.approvePairingCode('feishu', ch1.code).approved).toBe(true);
    expect(daemon.approvePairingCode('feishu', ch2.code).approved).toBe(true);
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_daemon_revoked')).toBe(true);

    const revokePatchRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: csrfHeaders,
      body: JSON.stringify({
        channels: {
          feishu: {
            allowedSenderIds: ['ou_daemon_keep'],
          },
        },
      }),
    });
    expect(revokePatchRes.status).toBe(200);
    // Immediately revoked in memory AND pruned from `paired-allowlist.json`!
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_daemon_revoked')).toBe(false);
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_daemon_keep')).toBe(true);
    expect(
      loadPersistedAllowlist(daemon.controlPaths.allowlistFilePath).feishu ?? [],
    ).toEqual(['ou_daemon_keep']);

    // 2. P1-6 + P0-3: Create a Feishu-bound ticket before restarting KiminoDaemon
    const survivingTicket = daemon.host.approval.createTicket({
      actionType: 'mail_send',
      summary: '跨守护进程重启持久化的飞书外发邮件审批',
      payload: { accountId: 'primary', subject: 'Survive Restart' },
      boundChannel: 'feishu',
      boundSenderId: 'ou_daemon_keep',
      ttlSeconds: 3600,
    });

    // Restart KiminoDaemon completely!
    await daemon.stop();
    daemon = createTestDaemon();
    await daemon.start();
    baseUrl = daemon.getWebUiUrl()!;

    // Revoked user STAYS revoked after full daemon restart!
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_daemon_revoked')).toBe(false);
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_daemon_keep')).toBe(true);

    // Persisted Feishu ticket is restored from SQLite and resolved in WebUI with HTTP 200!
    const approvalsAfterRestart = (await (
      await fetch(`${baseUrl}/api/approvals`)
    ).json()) as { pending: Array<{ token: string }> };
    expect(
      approvalsAfterRestart.pending.some((t) => t.token === survivingTicket.token),
    ).toBe(true);

    const resolveSurvivingRes = await fetch(
      `${baseUrl}/api/approvals/${encodeURIComponent(survivingTicket.token)}/resolve`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ selectedOptionKey: 'approve' }),
      },
    );
    expect(resolveSurvivingRes.status).toBe(200);
    expect(daemon.host.approval.getTicket(survivingTicket.token)?.status).toBe('approved');

    // 3. P2-2 + P0-5 on real `WorkerSupervisorService` + WebUI HTTP routes:
    let releaseExecuteGate!: () => void;
    const executeGate = new Promise<void>((resolve) => {
      releaseExecuteGate = resolve;
    });
    const resumeInputs: string[] = [];

    const customHighRiskDriver: WorkerDriverContract = {
      driverId: 'codex',
      async isAvailable() {
        return true;
      },
      async runPlan() {
        return {
          planSummary: '1. Prepare scratch script',
          remoteSessionId: 'codex_s3_1',
        };
      },
      async runExecute(input, onEvent) {
        await executeGate;
        onEvent({
          type: 'high_risk_approval_needed',
          taskId: input.taskId,
          driver: 'codex',
          operationSummary: 'Execute privileged network upload outside workspace',
          timestamp: new Date().toISOString(),
        });
        return {
          summary: 'Paused for high-risk gate #1',
          remoteSessionId: 'codex_s3_1',
        };
      },
      async resumeWithInput(input, onEvent) {
        resumeInputs.push(input.userInput);
        if (resumeInputs.length === 1) {
          // After first (denied) reply, request a second high-risk approval to verify explicit `approve`
          onEvent({
            type: 'high_risk_approval_needed',
            taskId: input.taskId,
            driver: 'codex',
            operationSummary: 'Execute scoped local sandbox cleanup',
            timestamp: new Date().toISOString(),
          });
          return {
            summary: 'Paused for high-risk gate #2',
            remoteSessionId: 'codex_s3_1',
          };
        }
        return {
          summary: 'Completed safely after explicit high-risk approval',
          remoteSessionId: 'codex_s3_1',
        };
      },
      async abort() {},
    };

    const workersSvc = daemon.host.ctx.get(KIMINO_SERVICES.WORKERS)!;
    workersSvc.unregisterDriver('codex');
    workersSvc.registerDriver(customHighRiskDriver);

    // Delegate with `async: true` & `policy: 'direct_edit'` -> returns HTTP 202 immediately while blocked on `executeGate`!
    const asyncDelRes = await fetch(`${baseUrl}/api/workers/delegate`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        adHocScratch: true,
        driver: 'codex',
        policy: 'direct_edit',
        title: 'Real Supervisor Async + High-Risk Gate',
        instruction: 'Run high-risk flow',
        async: true,
      }),
    });
    expect(asyncDelRes.status).toBe(202);
    const asyncTask = ((await asyncDelRes.json()) as { task: WorkerTaskSnapshot }).task;
    expect(asyncTask.state).toBe('running');

    // Release gate -> driver emits `high_risk_approval_needed` -> task transitions to `awaiting_user_input`
    releaseExecuteGate();
    await waitForCondition(async () => {
      const snap = await workersSvc.getTask(asyncTask.id);
      return snap?.state === 'awaiting_user_input' && Boolean(snap.pendingApprovalToken);
    });

    const paused1 = (await workersSvc.getTask(asyncTask.id))!;
    const hrToken1 = paused1.pendingApprovalToken!;

    // P0-5 Fail-Closed: WebUI `/reply` WITHOUT `decision: 'approve'` MUST reject `hrToken1`!
    const noApproveReplyRes = await fetch(
      `${baseUrl}/api/workers/tasks/${asyncTask.id}/reply`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          message: '未传 approve 的普通文本',
          async: true,
        }),
      },
    );
    expect(noApproveReplyRes.status).toBe(202);

    await waitForCondition(async () => {
      const snap = await workersSvc.getTask(asyncTask.id);
      return (
        resumeInputs.length === 1 &&
        snap?.state === 'awaiting_user_input' &&
        snap.pendingApprovalToken !== null &&
        snap.pendingApprovalToken !== hrToken1
      );
    });
    expect(daemon.host.approval.getTicket(hrToken1)?.status).toBe('rejected');
    expect(resumeInputs[0]).toContain('User DENIED high-risk operation');

    // P0-5 Explicit Approve: WebUI `/reply` WITH `decision: 'approve'` consumes `hrToken2` and completes task!
    const paused2 = (await workersSvc.getTask(asyncTask.id))!;
    const hrToken2 = paused2.pendingApprovalToken!;

    const explicitApproveRes = await fetch(
      `${baseUrl}/api/workers/tasks/${asyncTask.id}/reply`,
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          decision: 'approve',
          approvalToken: hrToken2,
          async: true,
        }),
      },
    );
    expect(explicitApproveRes.status).toBe(202);

    await waitForCondition(async () => {
      const snap = await workersSvc.getTask(asyncTask.id);
      return snap?.state === 'completed';
    });
    const consumedHr2 = daemon.host.approval.getTicket(hrToken2)!;
    expect(consumedHr2.status).toBe('consumed');
    expect(consumedHr2.resolvedByChannel).toBe('webui');
    expect(consumedHr2.resolvedBySenderId).toBe('webui-local');
    expect(resumeInputs[1]).toBe('Approved: proceed with the operation.');
  });
});
