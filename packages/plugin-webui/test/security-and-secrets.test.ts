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
import SoulPlugin from '@kimino/soul';
import WebUiPlugin, { KIMINO_WEBUI_SERVICE } from '../src/index.js';
import { escapeHtml, sanitizeSafeExternalHref } from '../src/client/api.js';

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

  it('prevents empty-string or masked password overwrites in PATCH /api/config (channels & mail/calendar arrays) and redacts URL userinfo credentials', async () => {
    const ws = createWorkspace();
    fs.writeFileSync(
      ws.configPath,
      [
        '# Secret preservation & URL credential redaction test',
        'llm:',
        '  slots:',
        '    chat:',
        '      provider: "openai"',
        '      model: "gpt-4.1"',
        '      apiKeyEnv: "OPENAI_API_KEY"',
        '      baseUrl: "http://gwuser:SUPER_SECRET_GW_PASS@127.0.0.1:8080/v1"',
        'channels:',
        '  feishu:',
        '    enabled: true',
        '    appId: "cli_a1b2c3"',
        '    appSecret: "${FEISHU_APP_SECRET}"',
        '  telegram:',
        '    enabled: true',
        '    botToken: "${TELEGRAM_BOT_TOKEN}"',
        '    proxyUrl: "${TELEGRAM_PROXY_URL}"',
        'mail:',
        '  enabled: true',
        '  accounts:',
        '    - id: "primary"',
        '      label: "Main"',
        '      enabled: true',
        '      email: "owner@example.com"',
        '      imap:',
        '        host: "imap.mail.me.com"',
        '        port: 993',
        '        secure: true',
        '        user: "owner@example.com"',
        '        password: "${MAIL_PRIMARY_PASSWORD}"',
        'calendar:',
        '  enabled: true',
        '  providers:',
        '    - id: "icloud"',
        '      label: "iCloud"',
        '      enabled: true',
        '      serverUrl: "https://caldav.icloud.com"',
        '      username: "owner@example.com"',
        '      password: "${CALDAV_ICLOUD_APP_PASSWORD}"',
        '',
      ].join('\n'),
      'utf8',
    );

    const isolatedEnv: NodeJS.ProcessEnv = {
      FEISHU_APP_SECRET: 'feishu_real_secret_value_112233',
      TELEGRAM_BOT_TOKEN: '998877:TELEGRAM_REAL_SECRET_4455',
      TELEGRAM_PROXY_URL: 'http://proxyuser:PROXY_PLAIN_PASS_999@127.0.0.1:7890',
      MAIL_PRIMARY_PASSWORD: 'imap_real_app_password_7788',
      CALDAV_ICLOUD_APP_PASSWORD: 'caldav_real_app_password_3344',
    };

    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const port = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getPort();
    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();

    // 1. Cross-origin Referer header (even without Origin) is rejected on write
    const badReferer = await sendRawHttpRequest({
      port,
      method: 'PATCH',
      path: '/api/config',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Kimino-Csrf': '1',
        Referer: 'https://evil.attacker.example/csrf.html',
      },
      body: { soul: { displayName: 'Blocked' } },
    });
    expect(badReferer.statusCode).toBe(403);

    // 2. Verify zero URL userinfo password leak across /api/overview, /api/secrets, /api/config
    for (const endpoint of ['/api/overview', '/api/secrets', '/api/config']) {
      const resText = await (await fetch(`${baseUrl}${endpoint}`)).text();
      expect(resText).not.toContain('SUPER_SECRET_GW_PASS');
      expect(resText).not.toContain('PROXY_PLAIN_PASS_999');
      expect(resText).not.toContain('feishu_real_secret_value_112233');
      expect(resText).not.toContain('TELEGRAM_REAL_SECRET_4455');
      expect(resText).not.toContain('imap_real_app_password_7788');
      expect(resText).not.toContain('caldav_real_app_password_3344');
    }

    // 3. PATCH /api/config with empty string "" or masked "••••••••" on secret fields MUST NOT wipe secrets or ${ENV_VAR} placeholders
    const patchRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Kimino-Csrf': '1',
      },
      body: JSON.stringify({
        channels: {
          feishu: { enabled: true, appId: 'cli_updated_id', appSecret: '' },
          telegram: { enabled: true, botToken: '••••••••' },
        },
        mail: {
          enabled: true,
          accounts: [
            {
              id: 'primary',
              label: 'Updated Mail',
              enabled: true,
              email: 'owner@example.com',
              imap: {
                host: 'imap.fastmail.com',
                port: 993,
                secure: true,
                user: 'owner@example.com',
                password: '',
              },
            },
          ],
        },
        calendar: {
          enabled: true,
          providers: [
            {
              id: 'icloud',
              label: 'Updated iCloud',
              enabled: true,
              serverUrl: 'https://caldav.icloud.com',
              username: 'owner@example.com',
              password: 'cal••••••••3344',
            },
          ],
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    const savedYaml = fs.readFileSync(ws.configPath, 'utf8');
    expect(savedYaml).toContain('${FEISHU_APP_SECRET}');
    expect(savedYaml).toContain('${TELEGRAM_BOT_TOKEN}');
    expect(savedYaml).toContain('${MAIL_PRIMARY_PASSWORD}');
    expect(savedYaml).toContain('${CALDAV_ICLOUD_APP_PASSWORD}');
    expect(host.config.channels.feishu.appId).toBe('cli_updated_id');
    expect(host.config.channels.feishu.appSecret).toBe('feishu_real_secret_value_112233');
    expect(host.config.channels.telegram.botToken).toBe('998877:TELEGRAM_REAL_SECRET_4455');
    expect(host.config.mail.accounts[0]?.imap.host).toBe('imap.fastmail.com');
    expect(host.config.mail.accounts[0]?.imap.password).toBe('imap_real_app_password_7788');
    expect(host.config.calendar.providers[0]?.password).toBe('caldav_real_app_password_3344');
  });

  it('blocks absolute/backslash/non-image sticker escapes even when SoulService is mounted, blocks filesystem/binary config patches, and sanitizes XSS links', async () => {
    const ws = createWorkspace();
    const secretOutsideFile = path.join(ws.rootDir, 'secret-outside.webp');
    fs.writeFileSync(secretOutsideFile, 'OUTSIDE_SECRET_BYTES', 'utf8');
    fs.writeFileSync(path.join(ws.portraitDir, '.env'), 'SECRET_IN_PORTRAIT=1', 'utf8');

    // Configure absolute path escape, Windows backslash escape, and non-image extension
    fs.writeFileSync(
      ws.configPath,
      [
        'soul:',
        '  displayName: "Lyra"',
        '  assets:',
        `    pixelAvatarDir: ${JSON.stringify(ws.pixelAvatarDir)}`,
        `    portraitDir: ${JSON.stringify(ws.portraitDir)}`,
        '    stickers:',
        `      ack_peace: ${JSON.stringify(secretOutsideFile)}`,
        '      question_chin: "..\\\\..\\\\secret-outside.webp"',
        '      protest_pout: ".env"',
        'paths:',
        `  vaultDir: ${JSON.stringify(path.join(ws.rootDir, 'vault'))}`,
        `  runtimeDir: ${JSON.stringify(path.join(ws.rootDir, 'runtime'))}`,
        `  statePath: ${JSON.stringify(path.join(ws.rootDir, 'runtime', 'state.json'))}`,
        '',
      ].join('\n'),
      'utf8',
    );

    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(SoulPlugin, { proactive: { enableSchedules: false } });
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();

    // 1. Absolute sticker path outside portraitDir -> 403
    expect((await fetch(`${baseUrl}/api/soul/assets/sticker/ack_peace`)).status).toBe(403);
    // 2. Windows backslash traversal -> 403
    expect((await fetch(`${baseUrl}/api/soul/assets/sticker/question_chin`)).status).toBe(403);
    // 3. Disallowed non-image extension (.env) -> 403
    expect((await fetch(`${baseUrl}/api/soul/assets/sticker/protest_pout`)).status).toBe(403);
    // 4. Windows drive-letter static path attempt -> 403
    expect((await fetch(`${baseUrl}/C:/Windows/win.ini`)).status).toBe(403);

    // 5. PATCH /api/config cannot repoint soul.assets, disable soul.writeLock, or replace binary commands
    for (const forbiddenPatch of [
      { soul: { assets: { portraitDir: ws.rootDir } } },
      { soul: { writeLock: false } },
      { speech: { ffmpegBin: 'ffmpeg & calc' } },
      { workers: { drivers: { agy: { command: 'evil' } } } },
    ]) {
      const res = await fetch(`${baseUrl}/api/config`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Kimino-Csrf': '1',
        },
        body: JSON.stringify(forbiddenPatch),
      });
      expect(res.status).toBe(403);
    }

    // 6. Frontend XSS & DeepLink URI sanitizer tests
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
    );
    expect(sanitizeSafeExternalHref('javascript:alert(document.domain)')).toBeNull();
    expect(sanitizeSafeExternalHref('  JAVASCRIPT:fetch("/api/secrets") ')).toBeNull();
    expect(sanitizeSafeExternalHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeSafeExternalHref('file:///etc/passwd')).toBeNull();
    expect(sanitizeSafeExternalHref('bilibili://opus/99887766')).toBe('bilibili://opus/99887766');
    expect(sanitizeSafeExternalHref('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(
      'https://www.bilibili.com/video/BV1xx411c7mD',
    );
  });

  it('synchronizes IM allowlist additions & revocations across config.yaml, paired-allowlist.json, and live memory (P1-7), and toggles quietHours.enabled while preserving ${*_BASE_URL:-} placeholders (P2-1)', async () => {
    const ws = createWorkspace();
    const runtimeDir = path.join(ws.rootDir, 'runtime');
    const allowlistPath = path.join(runtimeDir, 'sessions', 'paired-allowlist.json');

    fs.writeFileSync(
      ws.configPath,
      [
        '# Stage 3 P1-7 & P2-1 regression test',
        'paths:',
        `  vaultDir: ${JSON.stringify(path.join(ws.rootDir, 'vault'))}`,
        `  runtimeDir: ${JSON.stringify(runtimeDir)}`,
        `  dbPath: ${JSON.stringify(path.join(runtimeDir, 'kimino.db'))}`,
        `  statePath: ${JSON.stringify(path.join(runtimeDir, 'state.json'))}`,
        `  sessionsDir: ${JSON.stringify(path.join(runtimeDir, 'sessions'))}`,
        'llm:',
        '  slots:',
        '    chat:',
        '      provider: "anthropic"',
        '      model: "claude-sonnet-4-5"',
        '      apiKeyEnv: "ANTHROPIC_API_KEY"',
        '      baseUrl: "${ANTHROPIC_BASE_URL:-}"',
        '    fast:',
        '      provider: "google"',
        '      model: "gemini-2.5-flash"',
        '      apiKeyEnv: "GEMINI_API_KEY"',
        '      baseUrl: "${GEMINI_BASE_URL:-}"',
        'attention:',
        '  quietHours:',
        '    enabled: true',
        '    start: "00:30"',
        '    end: "08:30"',
        'channels:',
        '  feishu:',
        '    enabled: true',
        '    allowedSenderIds: []',
        '',
      ].join('\n'),
      'utf8',
    );

    const isolatedEnv: NodeJS.ProcessEnv = {};
    const host = new KiminoHost({
      configOptions: { configPath: ws.configPath, envPath: ws.envPath, env: isolatedEnv },
    });
    activeHosts.push(host);
    await host.start();
    await host.registerPlugin(WebUiPlugin, { port: 0, liveEnv: isolatedEnv });

    const baseUrl = host.ctx.get(KIMINO_WEBUI_SERVICE)!.getBaseUrl();
    const csrfHeaders = {
      'Content-Type': 'application/json',
      'X-Kimino-Csrf': '1',
    };

    // Verify P2-1 checkbox control `#cfg-quiet-enabled` exists in both index.html and compiled app.js
    const htmlText = await (await fetch(`${baseUrl}/`)).text();
    const appJsText = await (await fetch(`${baseUrl}/app.js`)).text();
    expect(htmlText).toContain('id="cfg-quiet-enabled"');
    expect(appJsText).toContain('cfg-quiet-enabled');

    // 1. P1-7: Approve two Feishu pairing codes via WebUI -> synced to BOTH paired-allowlist.json and config.yaml
    const chKeep = host.channels.issuePairingChallenge('feishu', 'ou_feishu_keep');
    const chRemove = host.channels.issuePairingChallenge('feishu', 'ou_feishu_revoke_me');

    for (const ch of [chKeep, chRemove]) {
      const res = await fetch(`${baseUrl}/api/channels/approve-pairing`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ channel: 'feishu', code: ch.code }),
      });
      expect(res.status).toBe(200);
    }

    expect(host.channels.isSenderAllowed('feishu', 'ou_feishu_keep')).toBe(true);
    expect(host.channels.isSenderAllowed('feishu', 'ou_feishu_revoke_me')).toBe(true);
    expect(fs.existsSync(allowlistPath)).toBe(true);
    const persistedAfterPair = JSON.parse(fs.readFileSync(allowlistPath, 'utf8')) as {
      feishu?: string[];
    };
    expect(persistedAfterPair.feishu).toEqual(
      expect.arrayContaining(['ou_feishu_keep', 'ou_feishu_revoke_me']),
    );

    // 2. P1-7: Remove `ou_feishu_revoke_me` via WebUI PATCH /api/config -> immediately prunes paired-allowlist.json
    //    AND immediately revokes in-memory `host.channels.isSenderAllowed`!
    const revokeRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: csrfHeaders,
      body: JSON.stringify({
        channels: {
          feishu: {
            allowedSenderIds: ['ou_feishu_keep'],
          },
        },
      }),
    });
    expect(revokeRes.status).toBe(200);
    expect(host.channels.isSenderAllowed('feishu', 'ou_feishu_revoke_me')).toBe(false);
    expect(host.channels.isSenderAllowed('feishu', 'ou_feishu_keep')).toBe(true);

    const persistedAfterRevoke = JSON.parse(fs.readFileSync(allowlistPath, 'utf8')) as {
      feishu?: string[];
    };
    expect(persistedAfterRevoke.feishu).toEqual(['ou_feishu_keep']);
    expect(fs.readFileSync(ws.configPath, 'utf8')).not.toContain('ou_feishu_revoke_me');

    // 3. P2-1: WebUI saving LLM slots with empty `baseUrl: ""` + toggling `attention.quietHours.enabled = false`
    //    updates quietHours.enabled while preserving `${ANTHROPIC_BASE_URL:-}` & `${GEMINI_BASE_URL:-}` in config.yaml!
    const quietAndSlotsRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: csrfHeaders,
      body: JSON.stringify({
        llm: {
          slots: {
            chat: {
              provider: 'anthropic',
              model: 'claude-sonnet-4-5',
              apiKeyEnv: 'ANTHROPIC_API_KEY',
              baseUrl: '',
              temperature: 0.5,
              maxTokens: 4096,
            },
            fast: {
              provider: 'google',
              model: 'gemini-2.5-flash',
              apiKeyEnv: 'GEMINI_API_KEY',
              baseUrl: '',
              temperature: 0.2,
              maxTokens: 1024,
            },
          },
        },
        attention: {
          quietHours: {
            enabled: false,
            start: '01:00',
            end: '07:30',
          },
        },
      }),
    });
    expect(quietAndSlotsRes.status).toBe(200);
    expect(host.config.attention.quietHours).toEqual({
      enabled: false,
      start: '01:00',
      end: '07:30',
    });

    const rawYamlAfter = fs.readFileSync(ws.configPath, 'utf8');
    expect(rawYamlAfter).toContain('${ANTHROPIC_BASE_URL:-}');
    expect(rawYamlAfter).toContain('${GEMINI_BASE_URL:-}');

    const overviewAfter = (await (await fetch(`${baseUrl}/api/overview`)).json()) as {
      soul: { quietHours: { enabled: boolean; start: string; end: string } };
    };
    expect(overviewAfter.soul.quietHours).toEqual({
      enabled: false,
      start: '01:00',
      end: '07:30',
    });
  });
});
