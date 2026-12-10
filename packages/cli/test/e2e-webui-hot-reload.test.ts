import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LLMGenerateResponse } from '@kimino/core';
import type { LLMTransportAdapter, LLMTransportCallContext } from '@kimino/ai';
import type {
  FeishuCardActionTriggerEvent,
  FeishuCardCallbackResponse,
  FeishuInboundMessageEvent,
  FeishuSendMessagePayload,
  FeishuTransport,
  FeishuTransportHandlers,
} from '@kimino/channel-feishu';
import {
  collectKiminoStatus,
  createKiminoDaemon,
  renderKiminoStatusText,
  type KiminoDaemon,
} from '../src/index.js';

class HotReloadFeishuTransport implements FeishuTransport {
  startedCount = 0;
  stoppedCount = 0;
  lastHandlers: FeishuTransportHandlers | null = null;

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.startedCount += 1;
    this.lastHandlers = handlers;
    handlers.onReady?.();
  }

  async stop(): Promise<void> {
    this.stoppedCount += 1;
    this.lastHandlers = null;
  }

  async sendMessage(_payload: FeishuSendMessagePayload): Promise<{ messageId: string }> {
    return { messageId: 'om_hot_1' };
  }

  async updateTextMessage(): Promise<void> {}
  async patchCardMessage(): Promise<void> {}
  async uploadImage(): Promise<string> {
    return 'img_hot_1';
  }
  async downloadMessageResource(): Promise<Buffer> {
    return Buffer.alloc(0);
  }
  async simulateInbound(_ev: FeishuInboundMessageEvent): Promise<void> {}
  async simulateCard(_ev: FeishuCardActionTriggerEvent): Promise<FeishuCardCallbackResponse | void> {}
}

function countResourceKinds(resources: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of resources) {
    counts[r] = (counts[r] ?? 0) + 1;
  }
  return counts;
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

describe('KiminoDaemon + WebUiPlugin Zero-Restart Hot-Reload Full-Stack E2E', () => {
  let sandboxDir: string;
  let daemon: KiminoDaemon | null = null;

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-web-e2e-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('starts in an empty zero-key sandbox -> serves / HTML -> PUT /api/secrets + PATCH /api/config -> immediately activates new API key, baseUrl, model, displayName & IM channel with zero restart -> stops with zero leaked handles', async () => {
    // Isolated empty environment dictionary (guarantees zero inherited host API keys!)
    const sandboxEnv: NodeJS.ProcessEnv = {};
    const capturedLlmCalls: Array<{
      slot: string;
      provider: string;
      model: string;
      baseUrl: string;
      apiKey: string | undefined;
      systemTexts: string[];
      userTexts: string[];
    }> = [];

    const keyEnforcingTransport: LLMTransportAdapter = {
      async generate(ctx: LLMTransportCallContext): Promise<LLMGenerateResponse> {
        const systemTexts = ctx.request.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content);
        const userTexts = ctx.request.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content);

        capturedLlmCalls.push({
          slot: ctx.slot,
          provider: ctx.slotConfig.provider,
          model: ctx.slotConfig.model,
          baseUrl: ctx.model.baseUrl,
          apiKey: ctx.apiKey,
          systemTexts,
          userTexts,
        });

        if (!ctx.apiKey || !ctx.apiKey.trim()) {
          throw new Error(
            `Missing API key for slot "${ctx.slot}" (${ctx.slotConfig.provider}/${ctx.slotConfig.model}, env=${ctx.slotConfig.apiKeyEnv})`,
          );
        }

        if (userTexts.some((t) => t.includes('连通性自检'))) {
          return {
            slot: ctx.slot,
            provider: ctx.slotConfig.provider,
            model: ctx.slotConfig.model,
            text: 'OK',
            toolCalls: [],
            finishReason: 'stop',
          };
        }

        return {
          slot: ctx.slot,
          provider: ctx.slotConfig.provider,
          model: ctx.slotConfig.model,
          text: `你好呀！我是热更新生效后的管家，当前运行在 ${ctx.slotConfig.provider}/${ctx.slotConfig.model} 之上～✦`,
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    };

    const feishuTransport = new HotReloadFeishuTransport();
    const createdFeishuCredentials: Array<{ appId: string; appSecret: string }> = [];
    const capturedEmbeddingHttpCalls: Array<{ url: string; auth: string | null }> = [];

    const baselineBeforeStart = countResourceKinds(process.getActiveResourcesInfo());

    daemon = createKiminoDaemon({
      homeDir: sandboxDir,
      doctorBinaryRunner: async (cmd) => ({
        available: true,
        versionOutput: `${cmd} 1.0.0`,
      }),
      configOptions: {
        homeDir: sandboxDir,
        env: sandboxEnv,
      },
      plugins: {
        ai: {
          fetchFn: async (input, init) => {
            const url = typeof input === 'string' ? input : input.toString();
            const headers = new Headers(init?.headers);
            capturedEmbeddingHttpCalls.push({
              url,
              auth: headers.get('authorization'),
            });
            return new Response(
              JSON.stringify({
                data: [{ index: 0, embedding: [1, 0, 0, 0] }],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          },
          llm: {
            transport: keyEnforcingTransport,
          },
        },
        storageLocal: {
          watch: false,
        },
        soul: {
          proactive: { enableSchedules: false },
        },
        acgRadar: {
          enableSchedules: false,
        },
        feeds: {
          enableSchedules: false,
        },
        billing: {
          enableSchedules: false,
        },
        calendar: {
          enableSchedules: false,
        },
        mail: {
          autoStartIdle: false,
        },
        driverAgy: {
          binaryChecker: async () => false,
        },
        driverCodex: {
          binaryChecker: async () => false,
        },
        driverCc: {
          binaryChecker: async () => false,
        },
        feishu: {
          createTransport: (creds) => {
            createdFeishuCredentials.push(creds);
            return feishuTransport;
          },
        },
        webui: {
          port: 0,
        },
      },
    });

    await daemon.start();

    const baseUrl = daemon.getWebUiUrl();
    expect(baseUrl).toBeTruthy();
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Verify `kimino status` reports the live WebUI URL both in JSON and human text
    const initialStatus = await collectKiminoStatus({
      configOptions: { homeDir: sandboxDir, env: sandboxEnv },
      socketPath: daemon.socketPath,
    });
    expect(initialStatus.online).toBe(true);
    expect(initialStatus.webui.online).toBe(true);
    expect(initialStatus.webui.url).toBe(baseUrl);
    expect(renderKiminoStatusText(initialStatus)).toContain(`Web 面板 : 🟢 ${baseUrl}`);

    // 1. Real HTTP `GET /` serves the Web Console HTML shell with strict security headers
    const htmlRes = await fetch(`${baseUrl}/`, { headers: { Connection: 'close' } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    const htmlText = await htmlRes.text();
    expect(htmlText.toLowerCase()).toContain('<!doctype html>');

    // 2. Real HTTP `GET /api/overview` shows zero LLM keys configured & includes live `kimino doctor` diagnostics
    const overviewBeforeRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Connection: 'close' },
    });
    expect(overviewBeforeRes.status).toBe(200);
    const overviewBefore = (await overviewBeforeRes.json()) as {
      ok: boolean;
      displayName: string;
      llmKeyStatus: { anyLlmKeyConfigured: boolean; chatSlotKeyConfigured: boolean };
      diagnostics?: { ok: boolean; soulDisplayName: string };
    };
    expect(overviewBefore.ok).toBe(true);
    expect(overviewBefore.displayName).toBe('Kimino');
    expect(overviewBefore.llmKeyStatus.anyLlmKeyConfigured).toBe(false);
    expect(overviewBefore.llmKeyStatus.chatSlotKeyConfigured).toBe(false);
    expect(overviewBefore.diagnostics?.ok).toBe(true);
    expect(overviewBefore.diagnostics?.soulDisplayName).toBe('Kimino');

    // Feishu channel starts disabled -> no adapter registered yet
    expect(daemon.host.channels.getAdapter('feishu')).toBeUndefined();
    expect(feishuTransport.startedCount).toBe(0);

    // 3. Before filling API key, `POST /api/llm/test-slot` fails cleanly due to missing API key
    const preKeyTestRes = await fetch(`${baseUrl}/api/llm/test-slot`, {
      method: 'POST',
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({ slot: 'chat' }),
    });
    expect(preKeyTestRes.status).toBe(200);
    const preKeyTestJson = (await preKeyTestRes.json()) as { ok: boolean; error?: string };
    expect(preKeyTestJson.ok).toBe(false);
    expect(preKeyTestJson.error).toContain('Missing API key');

    // CSRF protection check: write without `X-Kimino-Csrf: 1` MUST be blocked with 403
    const csrfBlockedRes = await fetch(`${baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: { Connection: 'close', 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates: { OPENAI_API_KEY: 'sk-should-not-write' } }),
    });
    expect(csrfBlockedRes.status).toBe(403);
    await csrfBlockedRes.text();

    // 4. `PUT /api/secrets` (with `X-Kimino-Csrf: 1`) writes API keys & Feishu credentials into `.env` (0600)
    const secretsRes = await fetch(`${baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        updates: {
          OPENAI_API_KEY: 'sk-e2e-zero-restart-key-20261210',
          OPENAI_BASE_URL: 'https://llm-gateway.example.test/v1',
          FEISHU_APP_ID: 'cli_hot_feishu_01',
          FEISHU_APP_SECRET: 'sec_hot_feishu_secret_9988',
        },
      }),
    });
    expect(secretsRes.status).toBe(200);
    const secretsBodyText = await secretsRes.text();
    // Plaintext secret MUST NEVER leak back in HTTP response
    expect(secretsBodyText).not.toContain('sk-e2e-zero-restart-key-20261210');
    expect(secretsBodyText).not.toContain('sec_hot_feishu_secret_9988');
    const secretsJson = JSON.parse(secretsBodyText) as {
      ok: boolean;
      updatedKeys: string[];
    };
    expect(secretsJson.ok).toBe(true);
    expect(secretsJson.updatedKeys).toEqual(
      expect.arrayContaining([
        'OPENAI_API_KEY',
        'OPENAI_BASE_URL',
        'FEISHU_APP_ID',
        'FEISHU_APP_SECRET',
      ]),
    );

    const envFilePath = path.join(sandboxDir, '.kimino', '.env');
    expect(fs.existsSync(envFilePath)).toBe(true);
    expect(fs.statSync(envFilePath).mode & 0o777).toBe(0o600);

    // 5. `PATCH /api/config` updates `soul.displayName`, `llm.slots.chat` provider/model/baseUrl,
    //    `attention.defaultChattiness`, and enables `channels.feishu.enabled = true`!
    const patchRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        patch: {
          soul: {
            displayName: '星野幕僚',
          },
          llm: {
            slots: {
              chat: {
                provider: 'openai',
                model: 'gpt-5.4-hot-verified',
                apiKeyEnv: 'OPENAI_API_KEY',
                baseUrl: 'https://llm-gateway.example.test/v1',
              },
            },
          },
          attention: {
            defaultChattiness: 1,
          },
          channels: {
            feishu: {
              enabled: true,
            },
          },
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      ok: boolean;
      config: {
        soul: { displayName: string };
        llm: { slots: { chat: { provider: string; model: string; apiKeyEnv: string } } };
      };
    };
    expect(patchJson.ok).toBe(true);
    expect(patchJson.config.soul.displayName).toBe('星野幕僚');
    expect(patchJson.config.llm.slots.chat.model).toBe('gpt-5.4-hot-verified');

    // 6. WITHOUT RESTARTING DAEMON:
    //    (a) Verify IM channel hot-reload automatically mounted Feishu with the newly saved `.env` credentials!
    await waitForCondition(() => Boolean(daemon?.host.channels.getAdapter('feishu')));
    expect(feishuTransport.startedCount).toBe(1);
    expect(createdFeishuCredentials[0]).toEqual({
      appId: 'cli_hot_feishu_01',
      appSecret: 'sec_hot_feishu_secret_9988',
    });

    //    (b) `POST /api/llm/test-slot` immediately succeeds with the new API key, baseUrl, and model!
    const postKeyTestRes = await fetch(`${baseUrl}/api/llm/test-slot`, {
      method: 'POST',
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({ slot: 'chat' }),
    });
    expect(postKeyTestRes.status).toBe(200);
    const postKeyTestJson = (await postKeyTestRes.json()) as {
      ok: boolean;
      provider: string;
      model: string;
      reply?: string;
    };
    expect(postKeyTestJson).toMatchObject({
      ok: true,
      provider: 'openai',
      model: 'gpt-5.4-hot-verified',
      reply: 'OK',
    });

    const slotTestCall = capturedLlmCalls[capturedLlmCalls.length - 1]!;
    expect(slotTestCall.apiKey).toBe('sk-e2e-zero-restart-key-20261210');
    expect(slotTestCall.baseUrl).toBe('https://llm-gateway.example.test/v1');
    expect(slotTestCall.model).toBe('gpt-5.4-hot-verified');

    //    (c) `POST /api/chat/send` immediately uses the new key, model, AND updated `soul.displayName`!
    const chatRes = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        chatId: 'webui-e2e-hot',
        text: '测试网页零重启对话热生效！',
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      ok: boolean;
      kind: string;
      replyText: string;
    };
    expect(chatJson.ok).toBe(true);
    expect(chatJson.kind).toBe('reply');
    expect(chatJson.replyText).toContain('openai/gpt-5.4-hot-verified');

    const chatCall = capturedLlmCalls[capturedLlmCalls.length - 1]!;
    expect(chatCall.apiKey).toBe('sk-e2e-zero-restart-key-20261210');
    expect(chatCall.model).toBe('gpt-5.4-hot-verified');
    // ContextAssembler Layer-3 volatile tail (`<runtime_context>` on final user turn) immediately reflects
    // the new `soul.displayName` (`星野幕僚`) while keeping `system` prefix 100% static for KV-cache hits!
    expect(chatCall.userTexts.join('\n')).toContain('星野幕僚 像素状态');
    // EmbeddingService ALSO hot-reloaded `OPENAI_API_KEY` + `${OPENAI_BASE_URL}` during archival memory recall!
    expect(capturedEmbeddingHttpCalls.length).toBeGreaterThanOrEqual(1);
    expect(capturedEmbeddingHttpCalls[0]).toEqual({
      url: 'https://llm-gateway.example.test/v1/embeddings',
      auth: 'Bearer sk-e2e-zero-restart-key-20261210',
    });

    //    (d) `GET /api/overview` reflects `llmKeyStatus.chatSlotKeyConfigured === true`, new `displayName`,
    //        updated `chattiness === 1`, and live `feishu` adapter registration!
    const overviewAfterRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Connection: 'close' },
    });
    expect(overviewAfterRes.status).toBe(200);
    const overviewAfter = (await overviewAfterRes.json()) as {
      displayName: string;
      soul: { chattiness: number };
      llmKeyStatus: { anyLlmKeyConfigured: boolean; chatSlotKeyConfigured: boolean };
      channels: Array<{ id: string; enabled: boolean; adapterRegistered: boolean }>;
      diagnostics?: { soulDisplayName: string };
    };
    expect(overviewAfter.displayName).toBe('星野幕僚');
    expect(overviewAfter.soul.chattiness).toBe(1);
    expect(overviewAfter.llmKeyStatus.anyLlmKeyConfigured).toBe(true);
    expect(overviewAfter.llmKeyStatus.chatSlotKeyConfigured).toBe(true);
    expect(overviewAfter.diagnostics?.soulDisplayName).toBe('星野幕僚');
    const feishuEntry = overviewAfter.channels.find((c) => c.id === 'feishu');
    expect(feishuEntry).toMatchObject({
      id: 'feishu',
      enabled: true,
      adapterRegistered: true,
    });

    // 7. Stop daemon and assert 100% deterministic cleanup with ZERO leaked handles
    const socketPathToVerify = daemon.socketPath;
    const pidPathToVerify = daemon.pidPath;

    await daemon.stop();
    expect(daemon.getWebUiUrl()).toBeNull();
    expect(feishuTransport.stoppedCount).toBe(1);
    daemon = null;

    await new Promise((r) => setTimeout(r, 60));

    expect(fs.existsSync(socketPathToVerify)).toBe(false);
    expect(fs.existsSync(pidPathToVerify)).toBe(false);

    const afterStopCounts = countResourceKinds(process.getActiveResourcesInfo());
    for (const criticalKind of [
      'Timeout',
      'Immediate',
      'FSReqCallback',
      'FSEventWrap',
      'StatWatcher',
      'PipeServerWrap',
      'TCPServerWrap',
      'ChildProcess',
    ]) {
      expect(afterStopCounts[criticalKind] ?? 0).toBeLessThanOrEqual(
        baselineBeforeStart[criticalKind] ?? 0,
      );
    }
  });
});
