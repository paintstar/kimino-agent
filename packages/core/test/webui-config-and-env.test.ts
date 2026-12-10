import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_IDS,
  KIMINO_SERVICES,
  KiminoHost,
  SECRET_MASK,
  applyYamlDocumentPatch,
  inspectEnvSecrets,
  loadKiminoConfig,
  maskSecretValue,
  upsertEnvFileSecrets,
  type KiminoConfig,
  type LLMGenerateResponse,
  type LLMMessage,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

describe('ChannelId & WebUI Config Schema Extensions', () => {
  it('includes webui in CHANNEL_IDS and treats cli and webui as trusted local console channels', async () => {
    expect(CHANNEL_IDS).toEqual([
      'feishu',
      'telegram',
      'weixin-official',
      'qq-official',
      'cli',
      'webui',
    ]);

    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });
    await host.start();

    expect(host.channels.isSenderAllowed('cli', 'cli-local')).toBe(true);
    expect(host.channels.isSenderAllowed('webui', 'webui-browser-admin')).toBe(true);
    expect(host.channels.isSenderAllowed('feishu', 'unpaired-stranger')).toBe(false);

    await host.stop();
  });

  it('parses webui defaults and validates config.example.yaml webui section', () => {
    const defaultCfg = loadKiminoConfig({ configObject: {}, env: {} });
    expect(defaultCfg.webui).toEqual({
      enabled: true,
      host: '127.0.0.1',
      port: 3210,
    });

    const exampleCfg = loadKiminoConfig({
      configPath: path.join(repoRoot, 'config.example.yaml'),
      homeDir: '/Users/test-kimino',
      env: {},
    });
    expect(exampleCfg.webui).toEqual({
      enabled: true,
      host: '127.0.0.1',
      port: 3210,
    });

    expect(() =>
      loadKiminoConfig({
        configObject: { webui: { enabled: true, host: '127.0.0.1', port: 70000 } },
        env: {},
      }),
    ).toThrow();
  });
});

describe('.env Secret Masking & 0o600 Atomic Read/Write', () => {
  it('masks short secrets completely (length <= 10) and preserves only 3+4 edges on longer keys', () => {
    expect(maskSecretValue('')).toBe('');
    expect(maskSecretValue('a')).toBe(SECRET_MASK);
    expect(maskSecretValue('shortpass')).toBe(SECRET_MASK);
    expect(maskSecretValue('1234567890')).toBe('••••••••');
    expect(maskSecretValue('12345678901')).toBe('123••••••••8901');
    expect(maskSecretValue('sk-proj-abcdef123456')).toBe('sk-••••••••3456');
  });

  it('upserts .env preserving comments/order, enforces 0o600 permissions, blocks newline/quote injection, and supports null clearing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-env-test-'));
    try {
      const envFile = path.join(tmpDir, '.env');
      const initialContent = [
        '# ==========================================',
        '# Kimino Local Secrets (Keep Comments Intact)',
        '# ==========================================',
        '',
        '# LLM API Keys',
        'ANTHROPIC_API_KEY=sk-ant-oldsecret9999',
        'OPENAI_BASE_URL=https://api.openai.com/v1',
        '',
        '# Mail Credentials',
        'MAIL_PRIMARY_PASSWORD=old-imap-pass-1234',
        '',
      ].join('\n');

      fs.writeFileSync(envFile, initialContent, { encoding: 'utf8', mode: 0o644 });

      const targetEnv: Record<string, string | undefined> = {
        ANTHROPIC_API_KEY: 'sk-ant-oldsecret9999',
        MAIL_PRIMARY_PASSWORD: 'old-imap-pass-1234',
      };

      upsertEnvFileSecrets(
        envFile,
        {
          ANTHROPIC_API_KEY: 'sk-ant-updated-super-secret-8888',
          MAIL_PRIMARY_PASSWORD: null,
          OPENAI_API_KEY: 'sk-proj-"quoted"\nTELEGRAM_BOT_TOKEN=evil_injected_token',
        },
        targetEnv,
      );

      if (process.platform !== 'win32') {
        const mode = fs.statSync(envFile).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      const rawUpdated = fs.readFileSync(envFile, 'utf8');

      // Comments and ordering preserved
      expect(rawUpdated).toContain('# Kimino Local Secrets (Keep Comments Intact)');
      expect(rawUpdated).toContain('# LLM API Keys');
      expect(rawUpdated).toContain('# Mail Credentials');
      const anthropicIdx = rawUpdated.indexOf('ANTHROPIC_API_KEY=');
      const baseUrlIdx = rawUpdated.indexOf('OPENAI_BASE_URL=https://api.openai.com/v1');
      const mailPassIdx = rawUpdated.indexOf('MAIL_PRIMARY_PASSWORD=');
      const openaiKeyIdx = rawUpdated.indexOf('OPENAI_API_KEY=');
      expect(anthropicIdx).toBeLessThan(baseUrlIdx);
      expect(baseUrlIdx).toBeLessThan(mailPassIdx);
      expect(mailPassIdx).toBeLessThan(openaiKeyIdx);

      // Cleared key stays in place as `KEY=` and is deleted from targetEnv
      expect(rawUpdated).toContain('\nMAIL_PRIMARY_PASSWORD=\n');
      expect(targetEnv.MAIL_PRIMARY_PASSWORD).toBeUndefined();
      expect(targetEnv.ANTHROPIC_API_KEY).toBe('sk-ant-updated-super-secret-8888');

      // Anti-injection: TELEGRAM_BOT_TOKEN must NEVER exist as a parsed key
      const parsed = dotenv.parse(rawUpdated);
      expect(parsed.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(parsed.ANTHROPIC_API_KEY).toBe('sk-ant-updated-super-secret-8888');
      expect(parsed.MAIL_PRIMARY_PASSWORD).toBe('');

      // Malicious key names must be rejected
      expect(() =>
        upsertEnvFileSecrets(envFile, {
          'BAD_KEY\nEVIL=1': 'value',
        }),
      ).toThrow(/Invalid environment variable key/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('inspects .env and process env metadata without ever leaking raw secret values', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-inspect-test-'));
    try {
      const envFile = path.join(tmpDir, '.env');
      const rawAnthropicSecret = 'sk-ant-api03-VERY_SECRET_KEY_VALUE_7788';
      const rawShortPassword = 'short999';
      const rawTelegramToken = '123456789:AAH_SUPER_SECRET_TG_BOT_TOKEN_XYZ';
      const rawCustomSecret = 'custom-webhook-secret-token-4321';

      upsertEnvFileSecrets(envFile, {
        ANTHROPIC_API_KEY: rawAnthropicSecret,
        OPENAI_BASE_URL: 'https://gateway.example.com/v1',
        FEISHU_APP_ID: 'cli_a1b2c3d4e5',
        MAIL_PRIMARY_ADDRESS: 'butler@example.com',
        MAIL_PRIMARY_USER: 'butler_user',
        MAIL_PRIMARY_PASSWORD: rawShortPassword,
        CUSTOM_WEBHOOK_TOKEN: rawCustomSecret,
      });

      const items = inspectEnvSecrets(envFile, undefined, {
        TELEGRAM_BOT_TOKEN: rawTelegramToken,
      });

      const serialized = JSON.stringify(items);
      expect(serialized).not.toContain(rawAnthropicSecret);
      expect(serialized).not.toContain(rawShortPassword);
      expect(serialized).not.toContain(rawTelegramToken);
      expect(serialized).not.toContain(rawCustomSecret);

      const byKey = new Map(items.map((item) => [item.key, item]));

      expect(byKey.get('ANTHROPIC_API_KEY')).toEqual({
        key: 'ANTHROPIC_API_KEY',
        isSecret: true,
        configured: true,
        source: 'env_file',
        maskedValue: 'sk-••••••••7788',
      });

      expect(byKey.get('MAIL_PRIMARY_PASSWORD')).toEqual({
        key: 'MAIL_PRIMARY_PASSWORD',
        isSecret: true,
        configured: true,
        source: 'env_file',
        maskedValue: '••••••••',
      });

      expect(byKey.get('TELEGRAM_BOT_TOKEN')).toEqual({
        key: 'TELEGRAM_BOT_TOKEN',
        isSecret: true,
        configured: true,
        source: 'process_env',
        maskedValue: '123••••••••_XYZ',
      });

      expect(byKey.get('CUSTOM_WEBHOOK_TOKEN')).toEqual({
        key: 'CUSTOM_WEBHOOK_TOKEN',
        isSecret: true,
        configured: true,
        source: 'env_file',
        maskedValue: 'cus••••••••4321',
      });

      // Non-secret identifiers echo original values cleanly
      expect(byKey.get('OPENAI_BASE_URL')).toEqual({
        key: 'OPENAI_BASE_URL',
        isSecret: false,
        configured: true,
        source: 'env_file',
        maskedValue: 'https://gateway.example.com/v1',
      });
      expect(byKey.get('FEISHU_APP_ID')?.isSecret).toBe(false);
      expect(byKey.get('FEISHU_APP_ID')?.maskedValue).toBe('cli_a1b2c3d4e5');
      expect(byKey.get('MAIL_PRIMARY_ADDRESS')?.isSecret).toBe(false);
      expect(byKey.get('MAIL_PRIMARY_USER')?.isSecret).toBe(false);

      // Unconfigured known key
      expect(byKey.get('DEEPSEEK_API_KEY')).toEqual({
        key: 'DEEPSEEK_API_KEY',
        isSecret: true,
        configured: false,
        source: 'unset',
        maskedValue: '',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('KiminoConfigService Lossless YAML Patch & Hot-Reload', () => {
  it('patches config.yaml preserving comments and ${ENV_VAR} placeholders while emitting kimino/config-reloaded', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-yaml-patch-test-'));
    try {
      const cfgFile = path.join(tmpDir, 'config.yaml');
      const envFile = path.join(tmpDir, '.env');

      fs.writeFileSync(
        envFile,
        [
          'OPENAI_API_KEY=sk-openai-live-key-123456',
          'OPENAI_BASE_URL=https://api.openai.example/v1',
          'FEISHU_APP_SECRET=feishu-secret-xyz987',
          '',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o600 },
      );

      fs.writeFileSync(
        cfgFile,
        [
          '# Top-level Kimino configuration comment',
          'timezone: "Asia/Shanghai"',
          '',
          '# Multi-slot LLM settings',
          'llm:',
          '  slots:',
          '    chat:',
          '      provider: "openai"',
          '      model: "gpt-4.1"',
          '      apiKeyEnv: "OPENAI_API_KEY"',
          '      baseUrl: "${OPENAI_BASE_URL}" # preserve env placeholder',
          '      temperature: 0.6',
          '',
          '# Embedding fallback referencing ${OPENAI_API_KEY}',
          'embedding:',
          '  cloudFallback:',
          '    apiKeyEnv: "OPENAI_API_KEY"',
          '    baseUrl: "${OPENAI_BASE_URL:-https://api.openai.com/v1}"',
          '',
          'channels:',
          '  feishu:',
          '    enabled: false',
          '    appSecret: "${FEISHU_APP_SECRET:-}"',
          '    allowedSenderIds: []',
          '',
          'webui:',
          '  enabled: true',
          '  host: "127.0.0.1"',
          '  port: 3210',
          '',
        ].join('\n'),
        'utf8',
      );

      const host = new KiminoHost({
        configOptions: {
          configPath: cfgFile,
          envPath: envFile,
          homeDir: tmpDir,
          env: {},
        },
      });
      await host.start();

      const configSvc = host.ctx.get(KIMINO_SERVICES.CONFIG)!;
      expect(configSvc.getConfigPath()).toBe(cfgFile);
      expect(configSvc.getEnvPath()).toBe(envFile);
      expect(configSvc.get().llm.slots.chat.baseUrl).toBe('https://api.openai.example/v1');

      const reloadedEvents: KiminoConfig[] = [];
      host.ctx.on('kimino/config-reloaded', (cfg) => {
        reloadedEvents.push(cfg);
      });

      // Invalid patch must reject BEFORE mutating config.yaml on disk
      expect(() =>
        configSvc.updateYamlPatch({
          webui: { port: 99999 },
        }),
      ).toThrow();
      expect(reloadedEvents).toHaveLength(0);
      expect(configSvc.get().webui.port).toBe(3210);

      // Valid deep patch updates target fields while keeping comments & ${...} placeholders intact
      const updated = configSvc.updateYamlPatch({
        llm: {
          slots: {
            chat: {
              model: 'gpt-4.1-mini',
              temperature: 0.3,
            },
          },
        },
        channels: {
          feishu: {
            enabled: true,
            allowedSenderIds: ['ou_trusted_01'],
          },
        },
        webui: {
          port: 4321,
        },
      });

      expect(updated.llm.slots.chat.model).toBe('gpt-4.1-mini');
      expect(updated.llm.slots.chat.temperature).toBe(0.3);
      expect(updated.llm.slots.chat.baseUrl).toBe('https://api.openai.example/v1');
      expect(updated.webui.port).toBe(4321);
      expect(configSvc.current.webui.port).toBe(4321);
      expect(host.config.webui.port).toBe(4321);
      expect(reloadedEvents).toHaveLength(1);
      expect(reloadedEvents[0]?.webui.port).toBe(4321);

      // DefaultChannelRegistryService reacts to kimino/config-reloaded
      expect(host.channels.isSenderAllowed('feishu', 'ou_trusted_01')).toBe(true);

      // Verify raw YAML on disk still retains comments and ${...} placeholders
      const diskYaml = fs.readFileSync(cfgFile, 'utf8');
      expect(diskYaml).toContain('# Top-level Kimino configuration comment');
      expect(diskYaml).toContain('# Multi-slot LLM settings');
      expect(diskYaml).toContain('# Embedding fallback referencing ${OPENAI_API_KEY}');
      expect(diskYaml).toContain('${OPENAI_BASE_URL}');
      expect(diskYaml).toContain('${OPENAI_BASE_URL:-https://api.openai.com/v1}');
      expect(diskYaml).toContain('${FEISHU_APP_SECRET:-}');
      expect(diskYaml).not.toContain('feishu-secret-xyz987');

      // Test .env update + reload()
      upsertEnvFileSecrets(envFile, {
        OPENAI_BASE_URL: 'https://api.new-gateway.example/v1',
      });
      const afterEnvReload = configSvc.reload();
      expect(afterEnvReload.llm.slots.chat.baseUrl).toBe('https://api.new-gateway.example/v1');
      expect(reloadedEvents).toHaveLength(2);

      await host.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('protects ${ENV_VAR} placeholders from accidental empty-string overwrite while allowing non-empty updates or explicit reset', () => {
    const sourceYaml = [
      'llm:',
      '  slots:',
      '    chat:',
      '      provider: "anthropic"',
      '      model: "claude-sonnet-4-5"',
      '      baseUrl: "${ANTHROPIC_BASE_URL:-}" # keep env template',
      'channels:',
      '  feishu:',
      '    enabled: false',
      '    appSecret: "${FEISHU_APP_SECRET}"',
      'mail:',
      '  accounts:',
      '    - id: "primary"',
      '      email: "${MAIL_PRIMARY_ADDRESS:-}"',
      '      imap:',
      '        password: "${MAIL_PRIMARY_PASSWORD:-}"',
      '',
    ].join('\n');

    // Empty-string leaf values in a form-save patch MUST preserve existing ${...} templates
    const afterEmptyPatch = applyYamlDocumentPatch(sourceYaml, {
      llm: {
        slots: {
          chat: {
            model: 'claude-opus-4-6',
            baseUrl: '',
          },
        },
      },
      channels: {
        feishu: {
          enabled: true,
          appSecret: '',
        },
      },
      mail: {
        accounts: [
          {
            id: 'primary',
            email: '',
            imap: {
              password: '',
            },
          },
        ],
      },
    });

    expect(afterEmptyPatch).toContain('model: "claude-opus-4-6"');
    expect(afterEmptyPatch).toContain('enabled: true');
    expect(afterEmptyPatch).toContain('baseUrl: "${ANTHROPIC_BASE_URL:-}" # keep env template');
    expect(afterEmptyPatch).toContain('appSecret: "${FEISHU_APP_SECRET}"');
    expect(afterEmptyPatch).toContain('${MAIL_PRIMARY_ADDRESS:-}');
    expect(afterEmptyPatch).toContain('${MAIL_PRIMARY_PASSWORD:-}');

    // Non-empty replacement updates the placeholder to the explicit literal value
    const afterExplicitUrl = applyYamlDocumentPatch(afterEmptyPatch, {
      llm: {
        slots: {
          chat: {
            baseUrl: 'https://anthropic-proxy.example/v1',
          },
        },
      },
    });
    expect(afterExplicitUrl).toContain('baseUrl: "https://anthropic-proxy.example/v1"');

    // Plain literal string (non-placeholder) can still be cleared to ""
    const afterClearingLiteral = applyYamlDocumentPatch(afterExplicitUrl, {
      llm: {
        slots: {
          chat: {
            baseUrl: '',
          },
        },
      },
    });
    expect(afterClearingLiteral).toContain('baseUrl: ""');

    // Explicit opt-in `overwriteEnvPlaceholdersWithEmpty: true` clears ${...} when requested
    const afterForcedClear = applyYamlDocumentPatch(
      sourceYaml,
      {
        llm: {
          slots: {
            chat: {
              baseUrl: '',
            },
          },
        },
      },
      { overwriteEnvPlaceholdersWithEmpty: true },
    );
    expect(afterForcedClear).not.toContain('${ANTHROPIC_BASE_URL:-}');
    expect(afterForcedClear).toContain('baseUrl: ""');
  });

  it('supports JSON-serializable thoughtSignature and providerMessageMeta on AI contracts', () => {
    const response: LLMGenerateResponse = {
      slot: 'chat',
      provider: 'google',
      model: 'gemini-2.5-pro',
      text: 'Checking your calendar...',
      toolCalls: [
        {
          id: 'call_1',
          name: 'calendar_list',
          arguments: { date: '2026-12-10' },
          thoughtSignature: 'sig_gemini_thought_base64',
        },
      ],
      finishReason: 'tool_calls',
      providerMessageMeta: {
        api: 'google-generative-ai',
        provider: 'google',
        model: 'gemini-2.5-pro',
        rawContentBlocks: [
          { type: 'thinking', thinking: 'Need calendar events', thinkingSignature: 'sig_t1' },
          {
            type: 'toolCall',
            id: 'call_1',
            name: 'calendar_list',
            arguments: { date: '2026-12-10' },
            thoughtSignature: 'sig_gemini_thought_base64',
          },
        ],
      },
    };

    const assistantMsg: LLMMessage = {
      role: 'assistant',
      content: response.text,
      toolCalls: response.toolCalls,
      providerMessageMeta: response.providerMessageMeta,
    };

    const roundTripped = JSON.parse(JSON.stringify(assistantMsg)) as LLMMessage;
    expect(roundTripped.toolCalls?.[0]?.thoughtSignature).toBe('sig_gemini_thought_base64');
    expect(roundTripped.providerMessageMeta).toEqual(response.providerMessageMeta);
  });
});
