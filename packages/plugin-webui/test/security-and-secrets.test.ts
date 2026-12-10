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
  type LLMGenerateRequest,
  type LLMGenerateResponse,
  type LLMRouterService,
  type LLMSlot,
  type LLMStreamChunk,
} from '@kimino/core';
import WebUiPlugin, { KIMINO_WEBUI_SERVICE } from '../src/index.js';

class MockLlmService extends Service implements LLMRouterService {
  shouldFail = false;

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.LLM);
  }

  async generate(request: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    if (this.shouldFail) {
      throw new Error('Upstream provider rate limit 429');
    }
    return {
      slot: request.slot,
      provider: `mock-${request.slot}-provider`,
      model: `mock-${request.slot}-model`,
      text: 'OK',
      toolCalls: [],
      finishReason: 'stop',
    };
  }

  async *stream(request: LLMGenerateRequest): AsyncIterable<LLMStreamChunk> {
    const res = await this.generate(request);
    yield { type: 'done', response: res };
  }

  getSlotModelInfo(slot: LLMSlot): { provider: string; model: string } {
    return { provider: `mock-${slot}-provider`, model: `mock-${slot}-model` };
  }
}

function sendRawHttpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; rawBody: string }> {
  return new Promise((resolve, reject) => {
    const payload = params.body !== undefined ? JSON.stringify(params.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: params.port,
        method: params.method,
        path: params.path,
        headers: {
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...params.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

describe('@kimino/plugin-webui Security Defenses, Secrets Vault & Config Hot-Reload', () => {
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

  function createWorkspace(): {
    rootDir: string;
    configPath: string;
    envPath: string;
    pixelAvatarDir: string;
    portraitDir: string;
  } {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-webui-sec-'));
    tempDirs.push(rootDir);
    const pixelAvatarDir = path.join(rootDir, 'assets', 'pixel-avatar');
    const portraitDir = path.join(rootDir, 'assets', 'portraits');
    fs.mkdirSync(pixelAvatarDir, { recursive: true });
    fs.mkdirSync(portraitDir, { recursive: true });

    const configPath = path.join(rootDir, 'config.yaml');
    const envPath = path.join(rootDir, '.env');
    fs.writeFileSync(
      configPath,
      [
        '# Neutral test configuration',
        'soul:',
        '  displayName: "Nova"',
        '  assets:',
        `    pixelAvatarDir: ${JSON.stringify(pixelAvatarDir)}`,
        `    portraitDir: ${JSON.stringify(portraitDir)}`,
        'channels:',
        '  telegram:',
        '    enabled: true',
        '    botToken: "${TELEGRAM_BOT_TOKEN}"',
        '',
      ].join('\n'),
      'utf8',
    );
    return { rootDir, configPath, envPath, pixelAvatarDir, portraitDir };
  }

  it('blocks DNS Rebinding attacks with illegal Host headers via HTTP 403', async () => {
    const ws = createWorkspace();
    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const port = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getPort();

    for (const badHost of [
      'evil.attacker.example:3210',
      '127.0.0.1.rebind.network',
      'localhost:3210@evil.example',
      'rebind.local',
    ]) {
      const blocked = await sendRawHttpRequest({
        port,
        method: 'GET',
        path: '/api/overview',
        headers: { Host: badHost },
      });
      expect(blocked.statusCode).toBe(403);
    }

    for (const goodHost of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const allowed = await sendRawHttpRequest({
        port,
        method: 'GET',
        path: '/api/overview',
        headers: { Host: goodHost },
      });
      expect(allowed.statusCode).toBe(200);
    }
  });

  it('blocks CSRF write requests lacking X-Kimino-Csrf: 1 or carrying foreign Origin headers via HTTP 403', async () => {
    const ws = createWorkspace();
    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const port = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getPort();

    // 1. Missing X-Kimino-Csrf header
    const noCsrf = await sendRawHttpRequest({
      port,
      method: 'PUT',
      path: '/api/secrets',
      headers: { Host: `127.0.0.1:${port}` },
      body: { secrets: [{ key: 'ANTHROPIC_API_KEY', value: 'sk-should-not-write' }] },
    });
    expect(noCsrf.statusCode).toBe(403);

    // 2. Valid X-Kimino-Csrf header but malicious Origin
    const badOrigin = await sendRawHttpRequest({
      port,
      method: 'PATCH',
      path: '/api/config',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Kimino-Csrf': '1',
        Origin: 'https://malicious.site.example',
      },
      body: { soul: { displayName: 'Hijacked' } },
    });
    expect(badOrigin.statusCode).toBe(403);

    // 3. Null Origin (sandboxed iframe CSRF vector)
    const nullOrigin = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/api/chat/clear',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Kimino-Csrf': '1',
        Origin: 'null',
      },
      body: {},
    });
    expect(nullOrigin.statusCode).toBe(403);

    // 4. Legitimate local Origin + X-Kimino-Csrf: 1 succeeds
    const validWrite = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/api/chat/clear',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Kimino-Csrf': '1',
        Origin: `http://127.0.0.1:${port}`,
      },
      body: {},
    });
    expect(validWrite.statusCode).toBe(200);
  });

  it('blocks pixel avatar spritesheetPath "../../etc/passwd" and sticker path traversal with HTTP 403', async () => {
    const ws = createWorkspace();
    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();

    // Traversal in pet.json spritesheetPath
    fs.writeFileSync(
      path.join(ws.pixelAvatarDir, 'pet.json'),
      JSON.stringify({ spritesheetPath: '../../etc/passwd', frameWidth: 32, frameHeight: 32 }),
      'utf8',
    );

    const metaTraversalRes = await fetch(`${baseUrl}/api/soul/assets/pixel-meta`);
    expect(metaTraversalRes.status).toBe(403);

    const spriteTraversalRes = await fetch(`${baseUrl}/api/soul/assets/pixel-spritesheet`);
    expect(spriteTraversalRes.status).toBe(403);

    // Absolute path escape in pet.json
    fs.writeFileSync(
      path.join(ws.pixelAvatarDir, 'pet.json'),
      JSON.stringify({ spritesheetPath: '/etc/passwd' }),
      'utf8',
    );
    expect((await fetch(`${baseUrl}/api/soul/assets/pixel-spritesheet`)).status).toBe(403);

    // Sticker emotion traversal attempt
    const stickerTraversal = await fetch(
      `${baseUrl}/api/soul/assets/sticker/..%2F..%2Fetc%2Fpasswd`,
    );
    expect(stickerTraversal.status).toBe(403);

    // Valid spritesheet strictly inside pixelAvatarDir succeeds
    const fakeWebp = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'binary');
    fs.writeFileSync(path.join(ws.pixelAvatarDir, 'spritesheet.webp'), fakeWebp);
    fs.writeFileSync(
      path.join(ws.pixelAvatarDir, 'pet.json'),
      JSON.stringify({ spritesheetPath: 'spritesheet.webp', frameWidth: 32, frameHeight: 32 }),
      'utf8',
    );

    const validMetaRes = await fetch(`${baseUrl}/api/soul/assets/pixel-meta`);
    expect(validMetaRes.status).toBe(200);
    const validMetaJson = (await validMetaRes.json()) as {
      configured: boolean;
      spritesheetUrl?: string;
    };
    expect(validMetaJson.configured).toBe(true);
    expect(validMetaJson.spritesheetUrl).toBe('/api/soul/assets/pixel-spritesheet');

    const validSpriteRes = await fetch(`${baseUrl}/api/soul/assets/pixel-spritesheet`);
    expect(validSpriteRes.status).toBe(200);
    expect(validSpriteRes.headers.get('content-type')).toBe('image/webp');
  });

  it('persists PUT /api/secrets with 0o600 permissions, guarantees zero plaintext leak on GET, hot-reloads PATCH /api/config, and tests LLM slots', async () => {
    const ws = createWorkspace();
    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();

    const mockLlm = new MockLlmService(host.ctx);
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();
    const rawAnthropicSecret = 'sk-ant-api03-PLAIN_SECRET_VALUE_9876';
    const rawTelegramSecret = '88123456:AAF_TELEGRAM_PLAIN_SECRET_4321';

    // 1. PUT /api/secrets writes .env with 0o600 and triggers config reload
    const putRes = await fetch(`${baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        secrets: [
          { key: 'ANTHROPIC_API_KEY', value: rawAnthropicSecret },
          { key: 'TELEGRAM_BOT_TOKEN', value: rawTelegramSecret },
          { key: 'OPENAI_BASE_URL', value: 'https://api.openai-proxy.local/v1' },
          { key: 'CUSTOM_GATEWAY_KEY', value: 'cgk-custom-secret-value-5566' },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    const putBodyText = await putRes.text();
    expect(putBodyText).not.toContain('PLAIN_SECRET_VALUE');
    expect(putBodyText).not.toContain(rawAnthropicSecret);
    expect(putBodyText).not.toContain(rawTelegramSecret);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(ws.envPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Verify hot-reload interpolated ${TELEGRAM_BOT_TOKEN} into live KiminoConfig
    expect(host.config.channels.telegram.botToken).toBe(rawTelegramSecret);

    // 2. GET /api/secrets & GET /api/config must NEVER leak raw secret plaintext
    const getSecretsRes = await fetch(`${baseUrl}/api/secrets`);
    expect(getSecretsRes.status).toBe(200);
    const getSecretsRaw = await getSecretsRes.text();
    expect(getSecretsRaw).not.toContain('PLAIN_SECRET_VALUE');
    expect(getSecretsRaw).not.toContain(rawAnthropicSecret);
    expect(getSecretsRaw).not.toContain(rawTelegramSecret);
    expect(getSecretsRaw).toContain('sk-••••••••9876');
    expect(getSecretsRaw).toContain('https://api.openai-proxy.local/v1');

    const getSecretsJson = JSON.parse(getSecretsRaw) as {
      llmReady: { chatSlotKeyConfigured: boolean };
    };
    expect(getSecretsJson.llmReady.chatSlotKeyConfigured).toBe(true);

    const getCfgRes = await fetch(`${baseUrl}/api/config`);
    const getCfgRaw = await getCfgRes.text();
    expect(getCfgRaw).not.toContain(rawTelegramSecret);
    expect(getCfgRaw).toContain('881••••••••4321');

    // 3. Blank value without clear:true preserves existing key; clear:true removes key
    const clearRes = await fetch(`${baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        secrets: [
          { key: 'ANTHROPIC_API_KEY', value: '' },
          { key: 'CUSTOM_GATEWAY_KEY', clear: true },
        ],
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(isolatedEnv.ANTHROPIC_API_KEY).toBe(rawAnthropicSecret);
    expect(isolatedEnv.CUSTOM_GATEWAY_KEY).toBeUndefined();

    // 4. PATCH /api/config losslessly updates YAML and preserves comments
    const patchRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        llm: {
          slots: {
            fast: {
              provider: 'openai',
              model: 'gpt-4.1-mini',
              apiKeyEnv: 'OPENAI_API_KEY',
            },
          },
        },
        soul: {
          displayName: 'Orion',
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(host.config.soul.displayName).toBe('Orion');
    expect(host.config.llm.slots.fast.model).toBe('gpt-4.1-mini');
    const savedYaml = fs.readFileSync(ws.configPath, 'utf8');
    expect(savedYaml).toContain('# Neutral test configuration');
    expect(savedYaml).toContain('${TELEGRAM_BOT_TOKEN}');

    // 5. POST /api/llm/test-slot tests live slot connectivity & error reporting
    const slotOkRes = await fetch(`${baseUrl}/api/llm/test-slot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({ slot: 'chat' }),
    });
    expect(slotOkRes.status).toBe(200);
    const slotOkJson = (await slotOkRes.json()) as {
      ok: boolean;
      slot: string;
      latencyMs: number;
      reply: string;
    };
    expect(slotOkJson.ok).toBe(true);
    expect(slotOkJson.slot).toBe('chat');
    expect(slotOkJson.latencyMs).toBeGreaterThanOrEqual(1);
    expect(slotOkJson.reply).toBe('OK');

    mockLlm.shouldFail = true;
    const slotFailRes = await fetch(`${baseUrl}/api/llm/test-slot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({ slot: 'fast' }),
    });
    const slotFailJson = (await slotFailRes.json()) as { ok: boolean; error: string };
    expect(slotFailJson.ok).toBe(false);
    expect(slotFailJson.error).toContain('429');
  });
});
