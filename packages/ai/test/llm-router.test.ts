import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  upsertEnvFileSecrets,
  type LLMStreamChunk,
  type LLMToolDefinition,
} from '@kimino/core';
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  registerFauxProvider,
  type FauxProviderRegistration,
} from '@mariozechner/pi-ai';
import {
  AiPlugin,
  LLMRouterError,
  convertRequestToPiContext,
  resolvePiModelForSlot,
  type LLMTransportCallContext,
} from '../src/index.js';

describe('LLMRouterService (kimino.llm)', () => {
  const activeHosts: KiminoHost[] = [];
  const activeFauxProviders: FauxProviderRegistration[] = [];

  afterEach(async () => {
    for (const faux of activeFauxProviders.splice(0)) {
      faux.unregister();
    }
    for (const host of activeHosts.splice(0)) {
      await host.stop();
    }
  });

  it('resolves chat, fast, and dream slots independently with custom env keys, baseUrl, temperature, and maxTokens', async () => {
    const capturedCalls: LLMTransportCallContext[] = [];

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          llm: {
            slots: {
              chat: {
                provider: 'anthropic',
                model: 'claude-sonnet-4-5',
                apiKeyEnv: 'TEST_CHAT_KEY',
                baseUrl: 'https://anthropic-proxy.example.com',
                temperature: 0.65,
                maxTokens: 4096,
              },
              fast: {
                provider: 'google',
                model: 'gemini-2.5-flash',
                apiKeyEnv: 'TEST_FAST_KEY',
                baseUrl: '',
                temperature: 0.15,
                maxTokens: 1024,
              },
              dream: {
                provider: 'deepseek',
                model: 'deepseek-chat',
                apiKeyEnv: 'TEST_DREAM_KEY',
                baseUrl: 'https://deepseek-gateway.example.com/v1',
                temperature: 0.35,
                maxTokens: 8192,
              },
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      env: {
        TEST_CHAT_KEY: 'sk-ant-chat-secret',
        TEST_FAST_KEY: 'gm-fast-secret',
        TEST_DREAM_KEY: 'ds-dream-secret',
      },
      llm: {
        transport: {
          async generate(call) {
            capturedCalls.push(call);
            return {
              slot: call.slot,
              provider: call.slotConfig.provider,
              model: call.slotConfig.model,
              text: `ack:${call.slot}`,
              toolCalls: [],
              finishReason: 'stop',
            };
          },
        },
      },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;
    expect(llm.getSlotModelInfo('chat')).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    });
    expect(llm.getSlotModelInfo('fast')).toEqual({
      provider: 'google',
      model: 'gemini-2.5-flash',
    });
    expect(llm.getSlotModelInfo('dream')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
    });

    const chatRes = await llm.generate({
      slot: 'chat',
      messages: [{ role: 'user', content: '你好 Kimino' }],
    });
    expect(chatRes.text).toBe('ack:chat');

    const fastRes = await llm.generate({
      slot: 'fast',
      messages: [{ role: 'user', content: 'Stage-1 filter RSS item' }],
      temperature: 0.0,
      maxTokens: 256,
    });
    expect(fastRes.text).toBe('ack:fast');

    const dreamRes = await llm.generate({
      slot: 'dream',
      messages: [{ role: 'user', content: 'Consolidate daily logs' }],
    });
    expect(dreamRes.text).toBe('ack:dream');

    expect(capturedCalls).toHaveLength(3);
    expect(capturedCalls[0]?.apiKey).toBe('sk-ant-chat-secret');
    expect(capturedCalls[0]?.model.baseUrl).toBe('https://anthropic-proxy.example.com');
    expect(capturedCalls[0]?.temperature).toBe(0.65);
    expect(capturedCalls[0]?.maxTokens).toBe(4096);

    expect(capturedCalls[1]?.apiKey).toBe('gm-fast-secret');
    expect(capturedCalls[1]?.temperature).toBe(0.0);
    expect(capturedCalls[1]?.maxTokens).toBe(256);

    expect(capturedCalls[2]?.apiKey).toBe('ds-dream-secret');
    expect(capturedCalls[2]?.model.api).toBe('openai-completions');
    expect(capturedCalls[2]?.model.baseUrl).toBe('https://deepseek-gateway.example.com/v1');
    expect(capturedCalls[2]?.temperature).toBe(0.35);
    expect(capturedCalls[2]?.maxTokens).toBe(8192);
  });

  it('streams text deltas, normalizes tool calls, and hits prompt cache across multi-turn @mariozechner/pi-ai sessions', async () => {
    const faux = registerFauxProvider({
      provider: 'faux-kimino',
      models: [{ id: 'faux-sonnet', maxTokens: 4096 }],
      tokenSize: { min: 1, max: 2 },
    });
    activeFauxProviders.push(faux);

    const todoTools: LLMToolDefinition[] = [
      {
        name: 'create_todo',
        description: 'Create a structured todo task',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          },
          required: ['title'],
        },
      },
    ];

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxText('我帮你记一下兑换码待办～'),
          fauxToolCall(
            'create_todo',
            { title: '兑换鸣潮 300 星声前瞻码', priority: 'P0' },
            { id: 'call_todo_1' },
          ),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已经记好啦，记得今晚前去游戏里领星声哦！'),
    ]);

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          llm: {
            slots: {
              chat: {
                provider: 'faux-kimino',
                model: 'faux-sonnet',
                apiKeyEnv: '',
                baseUrl: '',
                temperature: 0.5,
                maxTokens: 2048,
              },
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      llm: {
        slotModels: {
          chat: faux.getModel(),
        },
      },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    const staticSystemMessages = [
      {
        role: 'system' as const,
        content:
          '# SOUL.md — Kimino\n你是陪伴在用户身边的本地优先 AI 个人管家，性格温暖干练。',
      },
      {
        role: 'system' as const,
        content: '# USER.md & RELATIONSHIP.md\n用户关注《鸣潮》《绝区零》官方前瞻直播与日常日程管理。',
      },
    ];

    // Turn 1: Stream text_delta + tool_call
    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of llm.stream({
      slot: 'chat',
      messages: [
        ...staticSystemMessages,
        { role: 'user', content: '帮我加个 P0 待办：兑换鸣潮 300 星声前瞻码' },
      ],
      tools: todoTools,
    })) {
      chunks.push(chunk);
    }

    const textDeltas = chunks
      .filter((c): c is Extract<LLMStreamChunk, { type: 'text_delta' }> => c.type === 'text_delta')
      .map((c) => c.delta);
    expect(textDeltas.length).toBeGreaterThan(1);
    expect(textDeltas.join('')).toBe('我帮你记一下兑换码待办～');

    const toolChunks = chunks.filter(
      (c): c is Extract<LLMStreamChunk, { type: 'tool_call' }> => c.type === 'tool_call',
    );
    expect(toolChunks).toEqual([
      {
        type: 'tool_call',
        toolCall: {
          id: 'call_todo_1',
          name: 'create_todo',
          arguments: { title: '兑换鸣潮 300 星声前瞻码', priority: 'P0' },
        },
      },
    ]);

    const doneChunk = chunks.find(
      (c): c is Extract<LLMStreamChunk, { type: 'done' }> => c.type === 'done',
    );
    expect(doneChunk?.response.finishReason).toBe('tool_calls');
    expect(doneChunk?.response.usage?.cacheWriteTokens).toBeGreaterThan(0);

    // Turn 2: Feed tool execution result back; verify KV prompt cache prefix read > 0
    const secondTurn = await llm.generate({
      slot: 'chat',
      messages: [
        ...staticSystemMessages,
        { role: 'user', content: '帮我加个 P0 待办：兑换鸣潮 300 星声前瞻码' },
        {
          role: 'assistant',
          content: '我帮你记一下兑换码待办～',
          toolCalls: [
            {
              id: 'call_todo_1',
              name: 'create_todo',
              arguments: { title: '兑换鸣潮 300 星声前瞻码', priority: 'P0' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_todo_1',
          content: JSON.stringify({ id: 'todo_101', status: 'todo' }),
        },
      ],
      tools: todoTools,
    });

    expect(secondTurn.finishReason).toBe('stop');
    expect(secondTurn.text).toBe('已经记好啦，记得今晚前去游戏里领星声哦！');
    expect(secondTurn.usage?.cacheReadTokens).toBeGreaterThan(0);
  });

  it('preserves static systemPrompt prefix when volatile mid-turn system notices appear', () => {
    const model = resolvePiModelForSlot({
      provider: 'openai-compatible',
      model: 'qwen-max-local',
      apiKeyEnv: '',
      baseUrl: 'http://127.0.0.1:8000/v1',
      temperature: 0.4,
      maxTokens: 2048,
    });

    const piCtx = convertRequestToPiContext(
      [
        { role: 'system', content: 'STATIC_SOUL_PREFIX' },
        { role: 'system', content: 'SEMI_STATIC_USER_PROFILE' },
        { role: 'user', content: '今天有什么安排？' },
        { role: 'system', content: 'VOLATILE_APPROVAL_REMINDER_AT_14_05' },
      ],
      undefined,
      model,
    );

    expect(piCtx.systemPrompt).toBe('STATIC_SOUL_PREFIX\n\nSEMI_STATIC_USER_PROFILE');
    expect(piCtx.messages).toHaveLength(2);
    expect(piCtx.messages[1]).toMatchObject({
      role: 'user',
      content: '[System Notice]\nVOLATILE_APPROVAL_REMINDER_AT_14_05',
    });
  });

  it('reports degraded health on upstream transport errors and recovers when subsequent requests succeed', async () => {
    let shouldFail = true;

    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      llm: {
        transport: {
          async generate(call) {
            if (shouldFail) {
              throw new Error('503 Upstream gateway overloaded');
            }
            return {
              slot: call.slot,
              provider: call.slotConfig.provider,
              model: call.slotConfig.model,
              text: 'recovered response',
              toolCalls: [],
              finishReason: 'stop',
            };
          },
        },
      },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    await expect(
      llm.generate({
        slot: 'fast',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toThrowError(LLMRouterError);

    const degradedHealth = host.health.getHealth(KIMINO_SERVICES.LLM);
    expect(degradedHealth?.state).toBe('degraded');
    expect(degradedHealth?.consecutiveFailures).toBe(1);
    expect(degradedHealth?.lastError).toContain('503 Upstream gateway overloaded');

    shouldFail = false;
    const recovered = await llm.generate({
      slot: 'fast',
      messages: [{ role: 'user', content: 'ping again' }],
    });
    expect(recovered.text).toBe('recovered response');
    expect(host.health.getHealth(KIMINO_SERVICES.LLM)?.state).toBe('healthy');
  });

  it('hot-reloads newly saved .env API keys, baseUrl, and slot models across LLMRouter, Embedding, and Speech with zero restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-ai-hot-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.yaml');
      const envPath = path.join(tmpDir, '.env');
      fs.writeFileSync(
        cfgPath,
        [
          'llm:',
          '  slots:',
          '    chat:',
          '      provider: "openai"',
          '      model: "gpt-initial"',
          '      apiKeyEnv: "OPENAI_API_KEY"',
          '      baseUrl: "${OPENAI_BASE_URL:-}"',
          'embedding:',
          '  mode: "cloud_only"',
          '  dimensions: 4',
          '  cloudFallback:',
          '    enabled: true',
          '    provider: "openai"',
          '    model: "text-embedding-3-small"',
          '    apiKeyEnv: "OPENAI_API_KEY"',
          '    baseUrl: "${OPENAI_BASE_URL:-}"',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(envPath, 'OPENAI_API_KEY=\nOPENAI_BASE_URL=\n', {
        encoding: 'utf8',
        mode: 0o600,
      });

      const sandboxEnv: Record<string, string | undefined> = {};
      const capturedLlm: LLMTransportCallContext[] = [];
      const capturedEmbeddingHttp: Array<{ url: string; auth: string | null }> = [];

      const host = new KiminoHost({
        configOptions: {
          homeDir: tmpDir,
          configPath: cfgPath,
          envPath,
          env: sandboxEnv,
        },
      });
      activeHosts.push(host);

      // Deliberately pass a SEPARATE `{}` env object to AiPlugin to verify LiveAiEnvResolver
      // still picks up `.env` updates via `kimino/config-reloaded`!
      await host.registerPlugin(AiPlugin, {
        env: {},
        fetchFn: async (input, init) => {
          const url = typeof input === 'string' ? input : input.toString();
          const headers = new Headers(init?.headers);
          capturedEmbeddingHttp.push({ url, auth: headers.get('authorization') });
          return new Response(
            JSON.stringify({
              data: [{ index: 0, embedding: [1, 0, 0, 0] }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
        llm: {
          transport: {
            async generate(call) {
              capturedLlm.push(call);
              return {
                slot: call.slot,
                provider: call.slotConfig.provider,
                model: call.slotConfig.model,
                text: 'ok',
                toolCalls: [],
                finishReason: 'stop',
              };
            },
          },
        },
      });

      const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;
      const embedding = host.ctx.get(KIMINO_SERVICES.EMBEDDING)!;
      const cfgSvc = host.ctx.get(KIMINO_SERVICES.CONFIG)!;

      // Before filling API key: LLM sees `apiKey === undefined`, cloud_only embedding rejects
      await llm.generate({
        slot: 'chat',
        messages: [{ role: 'user', content: 'before key' }],
      });
      expect(capturedLlm[0]?.apiKey).toBeUndefined();
      expect(capturedLlm[0]?.model.id).toBe('gpt-initial');
      await expect(embedding.embed('before key')).rejects.toThrow(/credentials missing/);

      // Simulate WebUI `PUT /api/secrets` + `PATCH /api/config` WITHOUT restarting AiPlugin
      upsertEnvFileSecrets(
        envPath,
        {
          OPENAI_API_KEY: 'sk-hot-ai-secret-123',
          OPENAI_BASE_URL: 'https://hot-gateway.example.test/v1',
        },
        sandboxEnv,
      );
      cfgSvc.reload(sandboxEnv);
      cfgSvc.updateYamlPatch({
        llm: {
          slots: {
            chat: {
              model: 'gpt-hot-reloaded',
            },
          },
        },
      });

      await llm.generate({
        slot: 'chat',
        messages: [{ role: 'user', content: 'after key' }],
      });
      expect(capturedLlm[1]?.apiKey).toBe('sk-hot-ai-secret-123');
      expect(capturedLlm[1]?.model.id).toBe('gpt-hot-reloaded');
      expect(capturedLlm[1]?.model.baseUrl).toBe('https://hot-gateway.example.test/v1');

      const vec = await embedding.embed('after key');
      expect(vec.length).toBe(4);
      expect(capturedEmbeddingHttp[0]).toEqual({
        url: 'https://hot-gateway.example.test/v1/embeddings',
        auth: 'Bearer sk-hot-ai-secret-123',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
