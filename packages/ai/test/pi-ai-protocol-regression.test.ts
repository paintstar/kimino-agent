import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  type JsonObject,
  type LLMToolDefinition,
} from '@kimino/core';
import {
  AiPlugin,
  convertRequestToPiContext,
  resolvePiModelForSlot,
} from '../src/index.js';

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const WEATHER_TOOLS: LLMToolDefinition[] = [
  {
    name: 'get_weather',
    description: 'Query current weather for a city',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        city: { type: 'string' },
      },
      required: ['city'],
    },
  },
];

const TICKET_TOOLS: LLMToolDefinition[] = [
  {
    name: 'lookup_ticket',
    description: 'Lookup an internal issue ticket by ID',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
      },
      required: ['ticketId'],
    },
  },
];

describe('Real @mariozechner/pi-ai HTTP Protocol & Signature Serialization Regressions', () => {
  const activeHosts: KiminoHost[] = [];
  const activeServers: http.Server[] = [];
  const tempDirs: string[] = [];
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;

    for (const host of activeHosts.splice(0)) {
      await host.stop();
    }

    await Promise.all(
      activeServers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );

    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startCaptureServer(
    handler: (
      reqIndex: number,
      captured: CapturedHttpRequest,
      res: http.ServerResponse,
    ) => void,
  ): Promise<{ baseUrl: string; requests: CapturedHttpRequest[] }> {
    const requests: CapturedHttpRequest[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const entry: CapturedHttpRequest = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          body: parsed,
        };
        requests.push(entry);
        handler(requests.length - 1, entry, res);
      });
    });

    activeServers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      requests,
    };
  }

  it('P0-1: resolves OPENAI_BASE_URL from .env when slot baseUrl is empty and sends POST /v1/chat/completions (never /v1/responses) for custom & gateway models', async () => {
    const { baseUrl, requests } = await startCaptureServer((_idx, req, res) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unexpected path ${req.url}` } }));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const modelName = String(req.body['model'] ?? 'deepseek-v3');
      const chunk1 = {
        id: 'chatcmpl-p0-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: modelName,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: `ok:${modelName}` },
            finish_reason: null,
          },
        ],
      };
      const chunk2 = {
        id: 'chatcmpl-p0-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: modelName,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 14, completion_tokens: 4, total_tokens: 18 },
      };
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-p0-1-gateway-'));
    tempDirs.push(tmpDir);

    const cfgPath = path.join(tmpDir, 'config.yaml');
    const envPath = path.join(tmpDir, '.env');
    // Note: `baseUrl` in config.yaml is intentionally empty `""`!
    fs.writeFileSync(
      cfgPath,
      [
        'llm:',
        '  slots:',
        '    chat:',
        '      provider: "openai"',
        '      model: "deepseek-v3"',
        '      apiKeyEnv: "OPENAI_API_KEY"',
        '      baseUrl: ""',
        '    fast:',
        '      provider: "openai"',
        '      model: "gpt-4o-mini"',
        '      apiKeyEnv: "OPENAI_API_KEY"',
        '      baseUrl: ""',
        '',
      ].join('\n'),
      'utf8',
    );
    // Include trailing slash in OPENAI_BASE_URL to verify clean normalization too
    fs.writeFileSync(
      envPath,
      `OPENAI_API_KEY=sk-gateway-test\nOPENAI_BASE_URL=${baseUrl}/v1/\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const host = new KiminoHost({
      configOptions: {
        homeDir: tmpDir,
        configPath: cfgPath,
        envPath,
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, { env: {} });
    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    // 1a. Custom non-catalog model (`deepseek-v3`) under `provider: 'openai'`
    const customModelResolved = resolvePiModelForSlot(
      {
        provider: 'openai',
        model: 'deepseek-v3',
        apiKeyEnv: 'OPENAI_API_KEY',
        baseUrl: '',
        temperature: 0.6,
        maxTokens: 4096,
      },
      undefined,
      { OPENAI_BASE_URL: `${baseUrl}/v1/` },
    );
    expect(customModelResolved.api).toBe('openai-completions');
    expect(customModelResolved.baseUrl).toBe(`${baseUrl}/v1`);
    expect(customModelResolved.contextWindow).toBe(128_000);
    expect(customModelResolved.maxTokens).toBe(16_384);

    const chatRes = await llm.generate({
      slot: 'chat',
      messages: [{ role: 'user', content: 'Ping OpenAI-compatible gateway' }],
    });
    expect(chatRes.text).toBe('ok:deepseek-v3');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.url).toBe('/v1/chat/completions');
    expect(requests[0]?.body['model']).toBe('deepseek-v3');

    // 1b. Built-in OpenAI catalog model (`gpt-4o-mini`) pointed at non-official gateway
    const fastRes = await llm.generate({
      slot: 'fast',
      messages: [{ role: 'user', content: 'Ping built-in model via third-party gateway' }],
    });
    expect(fastRes.text).toBe('ok:gpt-4o-mini');
    expect(requests).toHaveLength(2);
    expect(requests[1]?.method).toBe('POST');
    expect(requests[1]?.url).toBe('/v1/chat/completions');
    expect(requests[1]?.body['model']).toBe('gpt-4o-mini');
  });

  it('P0-1: resolves ANTHROPIC_BASE_URL, GEMINI_BASE_URL / GOOGLE_GEMINI_BASE_URL, and DEEPSEEK_BASE_URL when slotConfig.baseUrl is blank', () => {
    const anthropicModel = resolvePiModelForSlot(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '   ',
        temperature: 0.5,
        maxTokens: 4096,
      },
      undefined,
      { ANTHROPIC_BASE_URL: 'https://anthropic-gw.example.test/' },
    );
    expect(anthropicModel.baseUrl).toBe('https://anthropic-gw.example.test');

    const googleFromPrimary = resolvePiModelForSlot(
      {
        provider: 'google',
        model: 'gemini-2.5-flash',
        apiKeyEnv: 'GEMINI_API_KEY',
        baseUrl: '',
        temperature: 0.2,
        maxTokens: 1024,
      },
      undefined,
      {
        GEMINI_BASE_URL: 'https://gemini-primary.example.test/v1beta/',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini-secondary.example.test/v1beta',
      },
    );
    expect(googleFromPrimary.baseUrl).toBe('https://gemini-primary.example.test/v1beta');

    const googleFromFallback = resolvePiModelForSlot(
      {
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        apiKeyEnv: 'GEMINI_API_KEY',
        baseUrl: '',
        temperature: 0.2,
        maxTokens: 1024,
      },
      undefined,
      {
        GEMINI_BASE_URL: '   ',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini-secondary.example.test/v1beta/',
      },
    );
    expect(googleFromFallback.baseUrl).toBe('https://gemini-secondary.example.test/v1beta');

    const deepseekModel = resolvePiModelForSlot(
      {
        provider: 'deepseek',
        model: 'deepseek-chat',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        baseUrl: '',
        temperature: 0.3,
        maxTokens: 4096,
      },
      undefined,
      { DEEPSEEK_BASE_URL: 'https://deepseek-gw.example.test/v1/' },
    );
    expect(deepseekModel.api).toBe('openai-completions');
    expect(deepseekModel.baseUrl).toBe('https://deepseek-gw.example.test/v1');
    expect(deepseekModel.contextWindow).toBe(128_000);
    expect(deepseekModel.maxTokens).toBe(16_384);
  });

  it('P0-2 (Gemini): preserves thoughtSignature across multi-turn Gemini 2.5 tool calling in real outbound /v1beta/models/gemini-2.5-flash:streamGenerateContent JSON payload', async () => {
    // Google Gemini protobuf TYPE_BYTES requires valid base64 over the wire (`google-shared.js` validates base64).
    const geminiThoughtSignature = Buffer.from('sig_gemini_123').toString('base64');

    const { baseUrl, requests } = await startCaptureServer((idx, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (idx === 0) {
        const turn1Chunk = {
          responseId: 'gemini-resp-1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: 'Checking Tokyo weather first.',
                    thought: true,
                    thoughtSignature: geminiThoughtSignature,
                  },
                  {
                    functionCall: {
                      name: 'get_weather',
                      args: { city: 'Tokyo' },
                    },
                    thoughtSignature: geminiThoughtSignature,
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 18,
            candidatesTokenCount: 12,
            totalTokenCount: 30,
          },
        };
        res.write(`data: ${JSON.stringify(turn1Chunk)}\n\n`);
      } else {
        const turn2Chunk = {
          responseId: 'gemini-resp-2',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Tokyo is currently 22°C and clear.' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 42,
            candidatesTokenCount: 9,
            totalTokenCount: 51,
          },
        };
        res.write(`data: ${JSON.stringify(turn2Chunk)}\n\n`);
      }
      res.end();
    });

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          llm: {
            slots: {
              chat: {
                provider: 'google',
                model: 'gemini-2.5-flash',
                apiKeyEnv: 'GEMINI_API_KEY',
                baseUrl: '',
                temperature: 0.4,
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
      env: {
        GEMINI_API_KEY: 'gm-test-key',
        GEMINI_BASE_URL: `${baseUrl}/v1beta`,
      },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    // Turn 1: Gemini returns thinking + functionCall carrying `thoughtSignature`
    const turn1 = await llm.generate({
      slot: 'chat',
      messages: [{ role: 'user', content: 'What is the weather in Tokyo?' }],
      tools: WEATHER_TOOLS,
    });

    expect(turn1.finishReason).toBe('tool_calls');
    expect(turn1.toolCalls).toHaveLength(1);
    expect(turn1.toolCalls[0]?.name).toBe('get_weather');
    expect(turn1.toolCalls[0]?.thoughtSignature).toBe(geminiThoughtSignature);
    expect(
      Buffer.from(turn1.toolCalls[0]!.thoughtSignature!, 'base64').toString('utf8'),
    ).toBe('sig_gemini_123');
    expect(turn1.providerMessageMeta).toBeDefined();
    // Ensure `providerMessageMeta` is 100% pure JSON-serializable
    const roundTrippedMeta = JSON.parse(
      JSON.stringify(turn1.providerMessageMeta),
    ) as JsonObject;
    expect(roundTrippedMeta).toEqual(turn1.providerMessageMeta);

    // Turn 2: Replay assistant turn with `providerMessageMeta` + tool result
    const turn2 = await llm.generate({
      slot: 'chat',
      messages: [
        { role: 'user', content: 'What is the weather in Tokyo?' },
        {
          role: 'assistant',
          content: turn1.text,
          toolCalls: turn1.toolCalls,
          providerMessageMeta: roundTrippedMeta,
        },
        {
          role: 'tool',
          toolCallId: turn1.toolCalls[0]!.id,
          name: 'get_weather',
          content: JSON.stringify({ tempC: 22, condition: 'clear' }),
        },
      ],
      tools: WEATHER_TOOLS,
    });

    expect(turn2.finishReason).toBe('stop');
    expect(turn2.text).toBe('Tokyo is currently 22°C and clear.');

    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toContain(
      '/v1beta/models/gemini-2.5-flash:streamGenerateContent',
    );
    // Reasoning model (`gemini-2.5-flash` has `reasoning: true` in pi-ai) omits `temperature`
    const genConfig = requests[1]?.body['generationConfig'] as
      | Record<string, unknown>
      | undefined;
    expect(genConfig?.['temperature']).toBeUndefined();

    const contents = requests[1]?.body['contents'] as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    const modelTurn = contents.find((c) => c.role === 'model');
    expect(modelTurn).toBeDefined();

    const fnCallPart = modelTurn!.parts.find((p) => 'functionCall' in p);
    expect(fnCallPart).toBeDefined();
    expect(fnCallPart?.['thoughtSignature']).toBe(geminiThoughtSignature);
    expect(
      Buffer.from(String(fnCallPart?.['thoughtSignature']), 'base64').toString('utf8'),
    ).toBe('sig_gemini_123');

    const thoughtPart = modelTurn!.parts.find((p) => p['thought'] === true);
    expect(thoughtPart?.['thoughtSignature']).toBe(geminiThoughtSignature);
  });

  it('P0-2 (OpenAI Responses o4-mini & Cross-Model Fallback): omits temperature, replays rs_abc reasoning + fc_1 function_call items, and strips |fc_1 when providerMessageMeta is absent or model switches', async () => {
    const capturedFetches: Array<{
      url: string;
      method: string;
      body: Record<string, unknown>;
    }> = [];

    let fetchTurn = 0;
    globalThis.fetch = async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      capturedFetches.push({
        url,
        method: init?.method ?? 'GET',
        body: parsedBody,
      });

      fetchTurn++;
      const sseEvents =
        fetchTurn === 1
          ? [
              { type: 'response.created', response: { id: 'resp_o4_1' } },
              {
                type: 'response.output_item.added',
                item: { id: 'rs_abc', type: 'reasoning', summary: [] },
              },
              {
                type: 'response.output_item.done',
                item: {
                  id: 'rs_abc',
                  type: 'reasoning',
                  encrypted_content: 'enc_reasoning_payload_1',
                  summary: [],
                },
              },
              {
                type: 'response.output_item.added',
                item: {
                  id: 'fc_1',
                  type: 'function_call',
                  call_id: 'call_1',
                  name: 'lookup_ticket',
                  arguments: '',
                },
              },
              {
                type: 'response.function_call_arguments.done',
                arguments: '{"ticketId":"ISS-108"}',
              },
              {
                type: 'response.output_item.done',
                item: {
                  id: 'fc_1',
                  type: 'function_call',
                  call_id: 'call_1',
                  name: 'lookup_ticket',
                  arguments: '{"ticketId":"ISS-108"}',
                },
              },
              {
                type: 'response.completed',
                response: {
                  id: 'resp_o4_1',
                  status: 'completed',
                  usage: { input_tokens: 24, output_tokens: 16, total_tokens: 40 },
                },
              },
            ]
          : [
              { type: 'response.created', response: { id: `resp_o4_${fetchTurn}` } },
              {
                type: 'response.output_item.added',
                item: { id: `msg_${fetchTurn}`, type: 'message', role: 'assistant', content: [] },
              },
              {
                type: 'response.content_part.added',
                part: { type: 'output_text', text: '' },
              },
              {
                type: 'response.output_text.delta',
                delta: 'Ticket ISS-108 is resolved.',
              },
              {
                type: 'response.output_item.done',
                item: {
                  id: `msg_${fetchTurn}`,
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Ticket ISS-108 is resolved.' }],
                },
              },
              {
                type: 'response.completed',
                response: {
                  id: `resp_o4_${fetchTurn}`,
                  status: 'completed',
                  usage: { input_tokens: 48, output_tokens: 9, total_tokens: 57 },
                },
              },
            ];

      const ssePayload = sseEvents
        .map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
        .join('');

      return new Response(ssePayload, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          llm: {
            slots: {
              chat: {
                provider: 'openai',
                model: 'o4-mini',
                apiKeyEnv: 'OPENAI_API_KEY',
                baseUrl: '',
                temperature: 0.7,
                maxTokens: 4096,
              },
              dream: {
                provider: 'openai',
                model: 'o3',
                apiKeyEnv: 'OPENAI_API_KEY',
                baseUrl: '',
                temperature: 0.5,
                maxTokens: 4096,
              },
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      env: { OPENAI_API_KEY: 'sk-official-responses-test' },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    // 3a. Turn 1 on official OpenAI `o4-mini` -> hits `/v1/responses` WITHOUT `temperature`
    const turn1 = await llm.generate({
      slot: 'chat',
      messages: [{ role: 'user', content: 'Check status of ticket ISS-108' }],
      tools: TICKET_TOOLS,
      temperature: 0.6,
    });

    expect(capturedFetches).toHaveLength(1);
    expect(capturedFetches[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect('temperature' in capturedFetches[0]!.body).toBe(false);
    expect(turn1.finishReason).toBe('tool_calls');
    expect(turn1.toolCalls[0]?.id).toBe('call_1|fc_1');
    expect(turn1.providerMessageMeta).toBeDefined();

    // 3b. Turn 2 on same model `o4-mini` WITH `providerMessageMeta` -> replays `rs_abc` before `fc_1`, still no `temperature`
    const persistedMeta = JSON.parse(
      JSON.stringify(turn1.providerMessageMeta),
    ) as JsonObject;

    const turn2 = await llm.generate({
      slot: 'chat',
      messages: [
        { role: 'user', content: 'Check status of ticket ISS-108' },
        {
          role: 'assistant',
          content: turn1.text,
          toolCalls: turn1.toolCalls,
          providerMessageMeta: persistedMeta,
        },
        {
          role: 'tool',
          toolCallId: 'call_1|fc_1',
          name: 'lookup_ticket',
          content: JSON.stringify({ ticketId: 'ISS-108', status: 'resolved' }),
        },
      ],
      tools: TICKET_TOOLS,
    });

    expect(turn2.text).toBe('Ticket ISS-108 is resolved.');
    expect(capturedFetches).toHaveLength(2);
    expect('temperature' in capturedFetches[1]!.body).toBe(false);

    const turn2Input = capturedFetches[1]!.body['input'] as Array<Record<string, unknown>>;
    const reasoningIdx = turn2Input.findIndex(
      (item) => item['type'] === 'reasoning' && item['id'] === 'rs_abc',
    );
    const fnCallIdx = turn2Input.findIndex(
      (item) => item['type'] === 'function_call' && item['call_id'] === 'call_1',
    );
    const fnOutputIdx = turn2Input.findIndex(
      (item) => item['type'] === 'function_call_output' && item['call_id'] === 'call_1',
    );
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(fnCallIdx).toBeGreaterThan(reasoningIdx);
    expect(turn2Input[fnCallIdx]?.['id']).toBe('fc_1');
    expect(fnOutputIdx).toBeGreaterThan(fnCallIdx);

    // 3c. Turn 2 WITHOUT `providerMessageMeta` (unsigned legacy history with `call_1|fc_1`) -> strips `|fc_1`, zero orphan `fc_`!
    await llm.generate({
      slot: 'chat',
      messages: [
        { role: 'user', content: 'Check status of ticket ISS-108' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_1|fc_1',
              name: 'lookup_ticket',
              arguments: { ticketId: 'ISS-108' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_1|fc_1',
          name: 'lookup_ticket',
          content: JSON.stringify({ ticketId: 'ISS-108', status: 'resolved' }),
        },
      ],
      tools: TICKET_TOOLS,
    });

    expect(capturedFetches).toHaveLength(3);
    const unsignedInput = capturedFetches[2]!.body['input'] as Array<Record<string, unknown>>;
    const unsignedFnCall = unsignedInput.find((item) => item['type'] === 'function_call');
    expect(unsignedFnCall).toBeDefined();
    expect(unsignedFnCall?.['call_id']).toBe('call_1');
    // Must NOT carry any orphan `fc_...` item id!
    expect(unsignedFnCall?.['id']).toBeUndefined();
    const unsignedFnOut = unsignedInput.find((item) => item['type'] === 'function_call_output');
    expect(unsignedFnOut?.['call_id']).toBe('call_1');

    // 3d. Switching model (`o4-mini` history WITH `providerMessageMeta` replayed on `o3` slot) -> strips `|fc_1` and drops foreign `rs_abc`!
    await llm.generate({
      slot: 'dream',
      messages: [
        { role: 'user', content: 'Check status of ticket ISS-108' },
        {
          role: 'assistant',
          content: turn1.text,
          toolCalls: turn1.toolCalls,
          providerMessageMeta: persistedMeta,
        },
        {
          role: 'tool',
          toolCallId: 'call_1|fc_1',
          name: 'lookup_ticket',
          content: JSON.stringify({ ticketId: 'ISS-108', status: 'resolved' }),
        },
      ],
      tools: TICKET_TOOLS,
    });

    expect(capturedFetches).toHaveLength(4);
    expect('temperature' in capturedFetches[3]!.body).toBe(false);
    const switchedInput = capturedFetches[3]!.body['input'] as Array<Record<string, unknown>>;
    expect(switchedInput.some((item) => item['type'] === 'reasoning')).toBe(false);
    const switchedFnCall = switchedInput.find((item) => item['type'] === 'function_call');
    expect(switchedFnCall?.['call_id']).toBe('call_1');
    expect(switchedFnCall?.['id']).toBeUndefined();
  });

  it('P0-2 (convertRequestToPiContext): marks unsigned assistant history as foreign so Gemini & Anthropic cross-model transforms never treat unsigned turns as same-model', () => {
    const geminiModel = resolvePiModelForSlot({
      provider: 'google',
      model: 'gemini-2.5-flash',
      apiKeyEnv: 'GEMINI_API_KEY',
      baseUrl: '',
      temperature: 0.2,
      maxTokens: 1024,
    });

    const piCtx = convertRequestToPiContext(
      [
        { role: 'user', content: 'Check Tokyo weather' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_ext_9|fc_999',
              name: 'get_weather',
              arguments: { city: 'Tokyo' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_ext_9|fc_999',
          content: '{"tempC":22}',
        },
      ],
      WEATHER_TOOLS,
      geminiModel,
    );

    const assistantMsg = piCtx.messages[1];
    expect(assistantMsg?.role).toBe('assistant');
    if (assistantMsg?.role === 'assistant') {
      expect(assistantMsg.provider).not.toBe(geminiModel.provider);
      expect(assistantMsg.model).not.toBe(geminiModel.id);
      const tcBlock = assistantMsg.content.find((b) => b.type === 'toolCall');
      expect(tcBlock?.id).toBe('call_ext_9');
    }

    const toolResultMsg = piCtx.messages[2];
    expect(toolResultMsg?.role).toBe('toolResult');
    if (toolResultMsg?.role === 'toolResult') {
      expect(toolResultMsg.toolCallId).toBe('call_ext_9');
      expect(toolResultMsg.toolName).toBe('get_weather');
    }
  });

  it('P0-2 (Anthropic Messages & stream() chunks): round-trips thinkingSignature + redacted_thinking via llm.stream() over real Anthropic SSE HTTP payload', async () => {
    const { baseUrl, requests } = await startCaptureServer((idx, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const writeSse = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      if (idx === 0) {
        writeSse('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_ant_1',
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'claude-sonnet-4-5',
            stop_reason: null,
            usage: { input_tokens: 30, output_tokens: 1 },
          },
        });
        writeSse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        });
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Checking weather tool.' },
        });
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'ant_sig_xyz_987' },
        });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 0 });

        writeSse('content_block_start', {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking', data: 'redacted_blob_456' },
        });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 1 });

        writeSse('content_block_start', {
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'toolu_weather_1',
            name: 'get_weather',
            input: {},
          },
        });
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"city":"Kyoto"}' },
        });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 2 });

        writeSse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 22 },
        });
        writeSse('message_stop', { type: 'message_stop' });
      } else {
        writeSse('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_ant_2',
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'claude-sonnet-4-5',
            stop_reason: null,
            usage: { input_tokens: 55, output_tokens: 1 },
          },
        });
        writeSse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Kyoto is 20°C.' },
        });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 0 });
        writeSse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 8 },
        });
        writeSse('message_stop', { type: 'message_stop' });
      }
      res.end();
    });

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          llm: {
            slots: {
              chat: {
                provider: 'anthropic',
                model: 'claude-sonnet-4-5',
                apiKeyEnv: 'ANTHROPIC_API_KEY',
                baseUrl: '',
                temperature: 0.6,
                maxTokens: 4096,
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
        ANTHROPIC_API_KEY: 'sk-ant-api03-regular-key',
        ANTHROPIC_BASE_URL: baseUrl,
      },
    });

    const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;

    let doneMeta: JsonObject | undefined;
    const streamedToolIds: string[] = [];
    for await (const chunk of llm.stream({
      slot: 'chat',
      messages: [{ role: 'user', content: 'Weather in Kyoto?' }],
      tools: WEATHER_TOOLS,
    })) {
      if (chunk.type === 'tool_call') {
        streamedToolIds.push(chunk.toolCall.id);
      } else if (chunk.type === 'done') {
        doneMeta = chunk.response.providerMessageMeta;
      }
    }

    expect(streamedToolIds).toEqual(['toolu_weather_1']);
    expect(doneMeta).toBeDefined();

    const turn2 = await llm.generate({
      slot: 'chat',
      messages: [
        { role: 'user', content: 'Weather in Kyoto?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'toolu_weather_1',
              name: 'get_weather',
              arguments: { city: 'Kyoto' },
            },
          ],
          providerMessageMeta: JSON.parse(JSON.stringify(doneMeta)) as JsonObject,
        },
        {
          role: 'tool',
          toolCallId: 'toolu_weather_1',
          name: 'get_weather',
          content: '{"tempC":20}',
        },
      ],
      tools: WEATHER_TOOLS,
    });

    expect(turn2.text).toBe('Kyoto is 20°C.');
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe('/v1/messages');

    const sentMessages = requests[1]?.body['messages'] as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const assistantSent = sentMessages.find((m) => m.role === 'assistant');
    expect(assistantSent?.content[0]).toEqual({
      type: 'thinking',
      thinking: 'Checking weather tool.',
      signature: 'ant_sig_xyz_987',
    });
    expect(assistantSent?.content[1]).toEqual({
      type: 'redacted_thinking',
      data: 'redacted_blob_456',
    });
    expect(assistantSent?.content[2]).toMatchObject({
      type: 'tool_use',
      id: 'toolu_weather_1',
      name: 'get_weather',
    });
  });
});
