import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type WorkerProgressEvent,
} from '@kimino/core';
import { WorkerSupervisorPlugin } from '@kimino/worker-supervisor';
import {
  CodexWorkerDriver,
  CodexWorkerDriverPlugin,
  type CodexAppServerTransport,
  type CodexJsonRpcMessage,
} from '../src/index.js';

describe('@kimino/worker-driver-codex (app-server JSON-RPC 2.0, codex exec --json, Cordis lifecycle)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('probes local codex binary availability accurately', async () => {
    const realDriver = new CodexWorkerDriver({ command: 'codex' });
    expect(await realDriver.isAvailable()).toBe(true);

    const missingDriver = new CodexWorkerDriver({
      command: 'nonexistent-codex-binary-xyz-999',
    });
    expect(await missingDriver.isAvailable()).toBe(false);
  });

  it('drives stateful codex app-server JSON-RPC 2.0 threads, delta streams, and bidirectional out-of-sandbox approval hooks', async () => {
    const clientSent: CodexJsonRpcMessage[] = [];
    const lineListeners = new Set<(line: string) => void>();
    let transportClosed = false;
    let turnCount = 0;

    const emitServerLine = (msg: CodexJsonRpcMessage): void => {
      const serialized = JSON.stringify(msg);
      for (const cb of lineListeners) {
        cb(serialized);
      }
    };

    const fakeAppServerTransport: CodexAppServerTransport = {
      sendLine(jsonLine) {
        const msg = JSON.parse(jsonLine) as CodexJsonRpcMessage;
        clientSent.push(msg);

        if (msg.id !== undefined && msg.method === 'initialize') {
          queueMicrotask(() =>
            emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { userAgent: 'codex-app-server/0.173.0' },
            }),
          );
          return;
        }

        if (msg.id !== undefined && msg.method === 'thread/start') {
          queueMicrotask(() =>
            emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { thread: { id: 'thr_codex_01' } },
            }),
          );
          return;
        }

        if (msg.id !== undefined && msg.method === 'thread/resume') {
          queueMicrotask(() =>
            emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { thread: { id: msg.params?.threadId } },
            }),
          );
          return;
        }

        if (msg.id !== undefined && msg.method === 'turn/start') {
          turnCount += 1;
          const currentTurn = turnCount;
          queueMicrotask(() => {
            emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { turn: { id: `turn_${currentTurn}`, status: 'inProgress' } },
            });

            if (currentTurn === 1) {
              // Plan turn
              emitServerLine({
                jsonrpc: '2.0',
                method: 'item/reasoning/summaryTextDelta',
                params: {
                  threadId: 'thr_codex_01',
                  delta: 'Analyzing token parser edge cases...',
                },
              });
              emitServerLine({
                jsonrpc: '2.0',
                method: 'item/agentMessage/delta',
                params: {
                  threadId: 'thr_codex_01',
                  delta: 'Plan: Patch src/parser.ts and run unit tests.',
                },
              });
              emitServerLine({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: {
                  threadId: 'thr_codex_01',
                  turn: { id: 'turn_1', status: 'completed' },
                },
              });
            } else if (currentTurn === 2) {
              // Execute turn: emits tool activity, then requests high-risk approval!
              emitServerLine({
                jsonrpc: '2.0',
                method: 'item/started',
                params: {
                  threadId: 'thr_codex_01',
                  item: { type: 'commandExecution', command: 'pnpm test' },
                },
              });
              emitServerLine({
                jsonrpc: '2.0',
                id: 9001,
                method: 'item/commandExecution/requestApproval',
                params: {
                  threadId: 'thr_codex_01',
                  command: ['curl', '-s', 'https://staging.internal/health'],
                  reason: 'Network access outside workspace-write sandbox',
                },
              });
            }
          });
          return;
        }

        // Client responding to server approval request 9001!
        if (msg.id === 9001 && msg.method === undefined) {
          const decision = (msg.result as { decision?: string } | undefined)?.decision;
          queueMicrotask(() => {
            emitServerLine({
              jsonrpc: '2.0',
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'thr_codex_01',
                delta: `Completed after approval decision=${decision}`,
              },
            });
            emitServerLine({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: {
                threadId: 'thr_codex_01',
                turn: { id: 'turn_2', status: 'completed' },
              },
            });
          });
        }
      },
      onLine(cb) {
        lineListeners.add(cb);
        return () => lineListeners.delete(cb);
      },
      onClose() {
        return () => {};
      },
      async close() {
        transportClosed = true;
      },
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-codex-app-'));
    tempDirs.push(tmpRoot);
    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir: path.join(tmpRoot, 'runtime'),
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    const events: WorkerProgressEvent[] = [];
    host.ctx.on('kimino/worker-progress', (ev) => events.push(ev));

    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const pluginHandle = await host.registerPlugin(CodexWorkerDriverPlugin, {
        protocol: 'app-server',
        binaryChecker: async () => true,
        appServerTransportFactory: () => fakeAppServerTransport,
      });
      expect(pluginHandle).not.toBeNull();

      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      // 1. Two-Touch planning on scratch workspace
      const planned = await workers.delegateTask({
        driver: 'codex',
        title: 'Parser fix',
        instruction: 'Fix token parser bug',
        adHocScratch: true,
        policy: 'two_touch',
      });
      expect(planned.state).toBe('awaiting_plan_approval');
      expect(planned.remoteSessionId).toBe('thr_codex_01');
      expect(planned.planSummary).toContain('Patch src/parser.ts');

      // 2. Approve plan -> starts turn 2 -> suspends on `item/commandExecution/requestApproval`
      const suspended = await workers.submitPlanDecision({
        taskId: planned.id,
        decision: 'approve',
      });
      expect(suspended.state).toBe('awaiting_user_input');
      expect(suspended.pendingQuestion).toContain('staging.internal/health');
      expect(events.some((e) => e.type === 'high_risk_approval_needed')).toBe(true);

      // 3. Approve high-risk operation -> replies `{ decision: 'accept' }` to RPC 9001 -> completes!
      const finished = await workers.replyToWorker({
        taskId: planned.id,
        decision: 'approve',
        approvalToken: suspended.pendingApprovalToken!,
      });
      expect(finished.state).toBe('completed');

      await pluginHandle!.dispose();
      expect(transportClosed).toBe(true);
    } finally {
      await host.stop();
    }
  });

  it('executes codex exec --json fast JSONL mode with read-only planning, workspace-write execution, and session resume', async () => {
    const invocations: Array<{ args: readonly string[]; cwd: string }> = [];
    const events: WorkerProgressEvent[] = [];

    const driver = new CodexWorkerDriver({
      command: 'codex',
      protocol: 'exec',
      binaryChecker: async () => true,
      execProcessRunner: async (req) => {
        invocations.push({ args: req.args, cwd: req.cwd });
        if (invocations.length === 1) {
          req.onStdoutLine(
            JSON.stringify({ type: 'thread.started', thread_id: 'cdx_exec_sess_77' }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'item.updated',
              item: { type: 'reasoning', text: 'Checking files...' },
            }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'item.completed',
              item: { type: 'agent_message', text: 'Exec read-only plan summary' },
            }),
          );
        } else if (invocations.length === 2) {
          req.onStdoutLine(
            JSON.stringify({
              type: 'item.started',
              item: { type: 'command_execution', command: 'vitest run' },
            }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'item.completed',
              item: {
                type: 'file_change',
                changes: [{ path: 'src/index.ts', kind: 'update' }],
              },
            }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'item.completed',
              item: { type: 'agent_message', text: 'Exec changes applied' },
            }),
          );
        }
        return { exitCode: 0, stderr: '' };
      },
    });

    const planRes = await driver.runPlan(
      { taskId: 't_cdx_exec', cwd: '/tmp/wt-cdx', instruction: 'Audit index.ts' },
      (ev) => events.push(ev),
    );
    expect(invocations[0]?.args).toContain('read-only');
    expect(planRes.remoteSessionId).toBe('cdx_exec_sess_77');
    expect(planRes.planSummary).toBe('Exec read-only plan summary');

    // Resume on execute since remoteSessionId is passed!
    const execRes = await driver.runExecute(
      {
        taskId: 't_cdx_exec',
        cwd: '/tmp/wt-cdx',
        instruction: 'Audit index.ts',
        remoteSessionId: planRes.remoteSessionId,
        planSummary: planRes.planSummary,
      },
      (ev) => events.push(ev),
    );
    expect(invocations[1]?.args.slice(0, 3)).toEqual(['exec', 'resume', 'cdx_exec_sess_77']);
    expect(execRes.summary).toBe('Exec changes applied');
    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'tool_activity')).toBe(true);

    // Without remoteSessionId, runExecute passes `-s workspace-write`
    await driver.runExecute(
      { taskId: 't_cdx_fresh', cwd: '/tmp/wt-cdx', instruction: 'Fresh write' },
      () => {},
    );
    expect(invocations[2]?.args).toContain('workspace-write');

    await driver.dispose();
  });
});
