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
  AcpJsonRpcFrameDecoder,
  AgyConversationServiceBridge,
  AgyWorkerDriver,
  AgyWorkerDriverPlugin,
  encodeAcpJsonRpcFrame,
  type AcpJsonRpcMessage,
  type AgyAcpTransport,
} from '../src/index.js';

describe('@kimino/worker-driver-agy (stream-json, ACP stdio JSON-RPC, ConversationService, Cordis lifecycle)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('probes local agy binary availability accurately', async () => {
    const realDriver = new AgyWorkerDriver({ command: 'agy' });
    expect(await realDriver.isAvailable()).toBe(true);

    const missingDriver = new AgyWorkerDriver({
      command: 'nonexistent-agy-binary-xyz-999',
    });
    expect(await missingDriver.isAvailable()).toBe(false);

    const disabledDriver = new AgyWorkerDriver({ command: 'agy', enabled: false });
    expect(await disabledDriver.isAvailable()).toBe(false);
  });

  it('executes stream-json protocol (--mode plan, --mode accept-edits, --resume) and syncs optional Desktop ConversationService', async () => {
    const connectRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }> =
      [];
    const fakeFetch: typeof globalThis.fetch = async (url, init) => {
      connectRequests.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          conversation: {
            id: 'conv_desktop_123',
            annotations: { title: 'Kimino Worker' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const recordedInvocations: Array<{ args: readonly string[]; cwd: string; stdin: string }> = [];
    let turnIndex = 0;

    const driver = new AgyWorkerDriver({
      command: 'agy',
      protocol: 'stream-json',
      conversationBridge: {
        lsAddress: '127.0.0.1:43123',
        csrfToken: 'csrf_secret_abc',
        fetchFn: fakeFetch,
      },
      processRunner: async (req) => {
        turnIndex += 1;
        recordedInvocations.push({
          args: req.args,
          cwd: req.cwd,
          stdin: req.stdinPayload,
        });

        if (turnIndex === 1) {
          req.onStdoutLine(
            JSON.stringify({
              type: 'system',
              subtype: 'init',
              session_id: 'conv_desktop_123',
            }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'thought',
              delta: 'Inspecting UI component tree...',
            }),
          );
          req.onStdoutLine(
            JSON.stringify({
              type: 'result',
              result: '1. Create Card.tsx\n2. Add responsive styles',
            }),
          );
        } else if (turnIndex === 2) {
          req.onStdoutLine(
            JSON.stringify({
              type: 'assistant',
              session_id: 'conv_desktop_123',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    name: 'write_file',
                    input: { Path: 'src/Card.tsx' },
                  },
                  {
                    type: 'tool_use',
                    name: 'ask_question',
                    input: {
                      question: 'Use dark theme palette by default?',
                      options: ['Yes (dark)', 'No (system)'],
                    },
                  },
                ],
              },
            }),
          );
        } else {
          req.onStdoutLine(
            JSON.stringify({
              type: 'result',
              session_id: 'conv_desktop_123',
              result: 'Implemented Card.tsx with dark theme default',
            }),
          );
        }

        return { exitCode: 0, stderr: '' };
      },
    });

    const events: WorkerProgressEvent[] = [];

    // 1. runPlan -> `--mode plan` + ConversationService Connect HTTP+JSON CreateConversation
    const planOut = await driver.runPlan(
      {
        taskId: 't_agy_1',
        cwd: '/tmp/wt-1',
        instruction: 'Build Card component',
      },
      (ev) => events.push(ev),
    );

    expect(connectRequests).toHaveLength(1);
    expect(connectRequests[0]?.url).toBe(
      'http://127.0.0.1:43123/product.v1.ConversationService/CreateConversation',
    );
    expect(connectRequests[0]?.headers['Connect-Protocol-Version']).toBe('1');
    expect(connectRequests[0]?.headers['x-antigravity-csrf-token']).toBe('csrf_secret_abc');

    expect(recordedInvocations[0]?.args).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--resume',
      'conv_desktop_123',
    ]);
    expect(JSON.parse(recordedInvocations[0]!.stdin).type).toBe('user');
    expect(planOut.remoteSessionId).toBe('conv_desktop_123');
    expect(planOut.planSummary).toContain('Create Card.tsx');

    // 2. runExecute -> `--mode accept-edits --resume conv_desktop_123`
    await driver.runExecute(
      {
        taskId: 't_agy_1',
        cwd: '/tmp/wt-1',
        instruction: 'Build Card component',
        remoteSessionId: planOut.remoteSessionId,
        planSummary: planOut.planSummary,
      },
      (ev) => events.push(ev),
    );
    expect(recordedInvocations[1]?.args).toContain('accept-edits');
    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'tool_activity' && e.toolName === 'write_file')).toBe(
      true,
    );
    expect(events.some((e) => e.type === 'question_asked')).toBe(true);

    // 3. resumeWithInput -> `--resume conv_desktop_123`
    const resumedOut = await driver.resumeWithInput(
      {
        taskId: 't_agy_1',
        cwd: '/tmp/wt-1',
        instruction: 'Build Card component',
        remoteSessionId: 'conv_desktop_123',
        userInput: 'Yes (dark)',
      },
      (ev) => events.push(ev),
    );
    expect(resumedOut.summary).toContain('dark theme default');
    await driver.dispose();
  });

  it('encodes/decodes ACP JSON-RPC 2.0 frames (NDJSON + Content-Length UTF-8) and drives stateful agy acp sessions', async () => {
    const decoder = new AcpJsonRpcFrameDecoder();
    const cjkMessage: AcpJsonRpcMessage = {
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: { text: '你好，Kimino ✦ 多模态前端重构' },
    };

    const clFrame = encodeAcpJsonRpcFrame(cjkMessage, 'content-length');
    // Feed in split chunks to test partial-byte buffering
    const buf = Buffer.from(clFrame, 'utf8');
    expect(decoder.push(buf.subarray(0, 12))).toEqual([]);
    expect(decoder.push(buf.subarray(12, 35))).toEqual([]);
    const decoded = decoder.push(buf.subarray(35));
    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toEqual(cjkMessage);

    // Test full stateful ACP client with permission suspension + resume
    const sentToServer: AcpJsonRpcMessage[] = [];
    const dataCallbacks = new Set<(chunk: Buffer | string) => void>();
    let transportClosed = false;

    const emitFromServer = (msg: AcpJsonRpcMessage): void => {
      const frame = encodeAcpJsonRpcFrame(msg, 'ndjson');
      for (const cb of dataCallbacks) {
        cb(frame);
      }
    };

    const fakeTransport: AgyAcpTransport = {
      send(frame) {
        const parsed = new AcpJsonRpcFrameDecoder().push(frame);
        for (const msg of parsed) {
          sentToServer.push(msg);
          if ('id' in msg && 'method' in msg) {
            if (msg.method === 'initialize') {
              queueMicrotask(() =>
                emitFromServer({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }),
              );
            } else if (msg.method === 'session/new') {
              queueMicrotask(() =>
                emitFromServer({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { sessionId: 'acp_sess_99' },
                }),
              );
            } else if (msg.method === 'session/load') {
              queueMicrotask(() =>
                emitFromServer({ jsonrpc: '2.0', id: msg.id, result: {} }),
              );
            } else if (msg.method === 'session/set_mode') {
              queueMicrotask(() =>
                emitFromServer({ jsonrpc: '2.0', id: msg.id, result: {} }),
              );
            } else if (msg.method === 'session/prompt') {
              const promptId = msg.id;
              queueMicrotask(() => {
                emitFromServer({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: 'acp_sess_99',
                    update: {
                      sessionUpdate: 'agent_thought_chunk',
                      content: { text: 'Checking permission...' },
                    },
                  },
                });
                // Server requests high-risk permission mid-turn!
                emitFromServer({
                  jsonrpc: '2.0',
                  id: 501,
                  method: 'session/request_permission',
                  params: {
                    sessionId: 'acp_sess_99',
                    toolCall: { title: 'Run external Firebase deploy check' },
                    options: [
                      { optionId: 'opt_allow_once', kind: 'allow_once' },
                      { optionId: 'opt_reject_once', kind: 'reject_once' },
                    ],
                  },
                });
                // Wait for client's permission response before completing session/prompt
                const checkReply = setInterval(() => {
                  const reply = sentToServer.find(
                    (m) => 'id' in m && !('method' in m) && m.id === 501,
                  );
                  if (reply) {
                    clearInterval(checkReply);
                    emitFromServer({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp_sess_99',
                        update: {
                          sessionUpdate: 'agent_message_chunk',
                          content: { text: 'ACP deployment verification finished!' },
                        },
                      },
                    });
                    emitFromServer({
                      jsonrpc: '2.0',
                      id: promptId,
                      result: { stopReason: 'end_turn' },
                    });
                  }
                }, 5);
              });
            }
          }
        }
      },
      onData(cb) {
        dataCallbacks.add(cb);
        return () => dataCallbacks.delete(cb);
      },
      onClose() {
        return () => {};
      },
      async close() {
        transportClosed = true;
      },
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-agy-plugin-'));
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
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const pluginHandle = await host.registerPlugin(AgyWorkerDriverPlugin, {
        protocol: 'acp',
        binaryChecker: async () => true,
        acpTransportFactory: () => fakeTransport,
      });
      expect(pluginHandle).not.toBeNull();

      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;
      const snap = await workers.delegateTask({
        driver: 'agy',
        title: 'ACP multimodal UI check',
        instruction: 'Verify UI & Firebase setup',
        adHocScratch: true,
      });

      // Suspended on `session/request_permission` -> `awaiting_user_input`
      expect(snap.state).toBe('awaiting_user_input');
      expect(snap.remoteSessionId).toBe('acp_sess_99');
      expect(snap.pendingApprovalToken).toMatch(/^apr_/);

      const resumed = await workers.replyToWorker({
        taskId: snap.id,
        decision: 'approve',
        approvalToken: snap.pendingApprovalToken!,
      });
      expect(resumed.state).toBe('completed');

      // Unload plugin -> closes ACP transport cleanly
      await pluginHandle!.dispose();
      expect(transportClosed).toBe(true);
    } finally {
      await host.stop();
    }

    // Direct bridge error validation when unconfigured
    const unconfiguredBridge = new AgyConversationServiceBridge({ env: {} });
    expect(unconfiguredBridge.isConfigured()).toBe(false);
    await expect(unconfiguredBridge.createConversation()).rejects.toThrow(/requires both/);
  });
});
