import path from 'node:path';
import {
  DEFAULT_KNOWN_ENV_KEYS,
  SECRET_MASK,
  expandHomePath,
  inspectEnvSecrets,
  upsertEnvFileSecrets,
  type EnvSecretMetadata,
  type KiminoConfig,
  type KiminoConfigService,
} from '@kimino/core';
import type {
  LlmKeyReadiness,
  SecretGroupId,
  SecretGroupView,
  SecretItemView,
} from './types.js';

interface KnownKeyMeta {
  group: SecretGroupId;
  label: string;
  description: string;
}

const KNOWN_KEY_CATALOG: Readonly<Record<string, KnownKeyMeta>> = {
  ANTHROPIC_API_KEY: {
    group: 'llm',
    label: 'Anthropic API Key (Claude)',
    description: '用于 Claude Sonnet / Opus 系列模型推理（默认 chat 与 dream 槽位）',
  },
  GEMINI_API_KEY: {
    group: 'llm',
    label: 'Google Gemini API Key',
    description: '用于 Gemini Flash / Pro 系列模型推理（默认 fast 省流初筛槽位）',
  },
  OPENAI_API_KEY: {
    group: 'llm',
    label: 'OpenAI API Key',
    description: '用于 GPT 系列模型及 Embedding / Whisper 云端语音转写回退',
  },
  OPENAI_BASE_URL: {
    group: 'llm',
    label: 'OpenAI 兼容网关 Base URL',
    description: '可选自定义 OpenAI 兼容聚合网关或本地推理服务地址（非密钥项）',
  },
  DEEPSEEK_API_KEY: {
    group: 'llm',
    label: 'DeepSeek API Key',
    description: '用于 DeepSeek Chat / Reasoner 高性价比推理槽位',
  },
  FEISHU_APP_ID: {
    group: 'channels',
    label: '飞书自建应用 App ID',
    description: '飞书开放平台企业自建机器人 App ID（非密钥标识）',
  },
  FEISHU_APP_SECRET: {
    group: 'channels',
    label: '飞书自建应用 App Secret',
    description: '飞书开放平台机器人长连接与流式卡片凭证密钥',
  },
  TELEGRAM_BOT_TOKEN: {
    group: 'channels',
    label: 'Telegram Bot Token',
    description: '由 @BotFather 签发的 Telegram 机器人访问令牌',
  },
  QQ_BOT_APP_ID: {
    group: 'channels',
    label: 'QQ 官方机器人 App ID',
    description: 'QQ 开放平台机器人 App ID（非密钥标识）',
  },
  QQ_BOT_CLIENT_SECRET: {
    group: 'channels',
    label: 'QQ 官方机器人 Client Secret',
    description: 'QQ 开放平台机器人 WebSocket 鉴权密钥',
  },
  MAIL_PRIMARY_ADDRESS: {
    group: 'pim',
    label: '主邮箱地址',
    description: '用于收发与账单/订阅归档的主邮箱地址',
  },
  MAIL_PRIMARY_USER: {
    group: 'pim',
    label: '主邮箱登录用户名',
    description: 'IMAP / SMTP 登录账号（通常与邮箱地址相同）',
  },
  MAIL_PRIMARY_PASSWORD: {
    group: 'pim',
    label: '主邮箱应用专用密码',
    description: 'IMAP / SMTP 授权码或应用专用密码',
  },
  CALDAV_ICLOUD_USER: {
    group: 'pim',
    label: 'CalDAV 日历账号',
    description: 'iCloud / Fastmail / Nextcloud 等 CalDAV 同步账号',
  },
  CALDAV_ICLOUD_APP_PASSWORD: {
    group: 'pim',
    label: 'CalDAV 应用专用密码',
    description: '用于日历双向同步的独立应用专用密码',
  },
};

const GROUP_METADATA: ReadonlyArray<{
  id: SecretGroupId;
  title: string;
  description: string;
}> = [
  {
    id: 'llm',
    title: '模型与网关密钥',
    description: '配置 chat / fast / dream 三槽位大模型 API Key 与兼容网关地址',
  },
  {
    id: 'channels',
    title: 'IM 通道凭证',
    description: '飞书、Telegram、QQ 官方机器人凭证（微信官方通道使用网页扫码会话）',
  },
  {
    id: 'pim',
    title: '邮箱与日历凭证',
    description: 'IMAP/SMTP 邮件同步与 CalDAV 日历同步专用授权凭证',
  },
  {
    id: 'custom',
    title: '自定义环境变量',
    description: '在 .env 中自定义扩展的模型网关或其他外部服务密钥（供 config.yaml ${VAR} 引用）',
  },
];

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveEffectiveEnvPath(configService: KiminoConfigService): string {
  const explicit = configService.getEnvPath();
  if (explicit) {
    return explicit;
  }
  const runtimeDir = expandHomePath(configService.get().paths.runtimeDir);
  return path.resolve(runtimeDir, '.env');
}

function buildKnownKeysForConfig(config: KiminoConfig): string[] {
  const set = new Set<string>(DEFAULT_KNOWN_ENV_KEYS);
  for (const slot of ['chat', 'fast', 'dream'] as const) {
    const keyEnv = config.llm.slots[slot].apiKeyEnv?.trim();
    if (keyEnv && ENV_KEY_REGEX.test(keyEnv)) {
      set.add(keyEnv);
    }
  }
  const embKey = config.embedding.cloudFallback.apiKeyEnv?.trim();
  if (embKey && ENV_KEY_REGEX.test(embKey)) {
    set.add(embKey);
  }
  const sttKey = config.speech.cloudFallback.apiKeyEnv?.trim();
  if (sttKey && ENV_KEY_REGEX.test(sttKey)) {
    set.add(sttKey);
  }
  return Array.from(set);
}

function classifySecretItem(meta: EnvSecretMetadata, config: KiminoConfig): SecretItemView {
  const known = KNOWN_KEY_CATALOG[meta.key];
  if (known) {
    return {
      key: meta.key,
      label: known.label,
      description: known.description,
      group: known.group,
      isSecret: meta.isSecret,
      configured: meta.configured,
      source: meta.source,
      maskedValue: meta.maskedValue,
    };
  }

  // Check if referenced by an LLM slot's `apiKeyEnv`
  const referencedSlots = (['chat', 'fast', 'dream'] as const).filter(
    (s) => config.llm.slots[s].apiKeyEnv === meta.key,
  );
  if (referencedSlots.length > 0) {
    return {
      key: meta.key,
      label: `${meta.key} (${referencedSlots.join('/')} 槽位密钥)`,
      description: `当前在 config.yaml 中绑定至 ${referencedSlots.join(', ')} 模型槽位`,
      group: 'llm',
      isSecret: meta.isSecret,
      configured: meta.configured,
      source: meta.source,
      maskedValue: meta.maskedValue,
    };
  }

  return {
    key: meta.key,
    label: meta.key,
    description: meta.isSecret ? '自定义敏感密钥变量（自动脱敏保护）' : '自定义公开配置变量',
    group: 'custom',
    isSecret: meta.isSecret,
    configured: meta.configured,
    source: meta.source,
    maskedValue: meta.maskedValue,
  };
}

export function evaluateLlmKeyReadiness(
  config: KiminoConfig,
  items: readonly SecretItemView[],
): LlmKeyReadiness {
  const byKey = new Map<string, SecretItemView>(items.map((item) => [item.key, item]));

  const isKeyConfigured = (envName: string): boolean => {
    const trimmed = envName.trim();
    if (!trimmed) {
      // Local provider (e.g. Ollama) with empty apiKeyEnv does not require an API key
      return true;
    }
    return byKey.get(trimmed)?.configured ?? false;
  };

  const missingSlotKeys: LlmKeyReadiness['missingSlotKeys'] = [];
  for (const slot of ['chat', 'fast', 'dream'] as const) {
    const slotCfg = config.llm.slots[slot];
    if (!isKeyConfigured(slotCfg.apiKeyEnv)) {
      missingSlotKeys.push({
        slot,
        provider: slotCfg.provider,
        model: slotCfg.model,
        apiKeyEnv: slotCfg.apiKeyEnv,
      });
    }
  }

  const chatApiKeyEnv = config.llm.slots.chat.apiKeyEnv;
  const chatSlotKeyConfigured = isKeyConfigured(chatApiKeyEnv);
  const anyLlmKeyConfigured =
    chatSlotKeyConfigured ||
    items.some((i) => i.group === 'llm' && i.isSecret && i.configured);

  return {
    anyLlmKeyConfigured,
    chatSlotKeyConfigured,
    chatApiKeyEnv,
    missingSlotKeys,
  };
}

export function buildGroupedSecretsResponse(
  configService: KiminoConfigService,
  liveEnv: NodeJS.ProcessEnv = process.env,
): {
  groups: SecretGroupView[];
  items: SecretItemView[];
  llmReady: LlmKeyReadiness;
} {
  const config = configService.get();
  const envPath = resolveEffectiveEnvPath(configService);
  const knownKeys = buildKnownKeysForConfig(config);
  const rawList = inspectEnvSecrets(envPath, knownKeys, liveEnv);
  const items = rawList.map((meta) => classifySecretItem(meta, config));

  const groups: SecretGroupView[] = GROUP_METADATA.map((g) => ({
    id: g.id,
    title: g.title,
    description: g.description,
    items: items.filter((item) => item.group === g.id),
  }));

  const llmReady = evaluateLlmKeyReadiness(config, items);
  return { groups, items, llmReady };
}

export interface SecretMutationEntry {
  key: string;
  value?: string;
  clear?: boolean;
}

/**
 * Parses flexible `PUT /api/secrets` request payloads, writes `.env` atomically with `0o600`
 * permissions via `upsertEnvFileSecrets`, updates `liveEnv` (`process.env`), and triggers
 * `configService.reload()` so new keys take effect immediately.
 */
export function applySecretsUpdate(
  configService: KiminoConfigService,
  rawBody: unknown,
  liveEnv: NodeJS.ProcessEnv = process.env,
): {
  updatedKeys: string[];
  clearedKeys: string[];
  groups: SecretGroupView[];
  items: SecretItemView[];
  llmReady: LlmKeyReadiness;
} {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new Error('Request body must be a JSON object');
  }
  const body = rawBody as Record<string, unknown>;
  const entries: SecretMutationEntry[] = [];

  if (Array.isArray(body.secrets)) {
    for (const item of body.secrets) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.key === 'string') {
          entries.push({
            key: rec.key.trim(),
            ...(typeof rec.value === 'string' ? { value: rec.value } : {}),
            ...(rec.clear === true ? { clear: true } : {}),
          });
        }
      }
    }
  } else if (Array.isArray(body.entries)) {
    for (const item of body.entries) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.key === 'string') {
          entries.push({
            key: rec.key.trim(),
            ...(typeof rec.value === 'string' ? { value: rec.value } : {}),
            ...(rec.clear === true ? { clear: true } : {}),
          });
        }
      }
    }
  } else if (body.updates && typeof body.updates === 'object' && !Array.isArray(body.updates)) {
    for (const [k, v] of Object.entries(body.updates as Record<string, unknown>)) {
      if (v === null) {
        entries.push({ key: k.trim(), clear: true });
      } else if (typeof v === 'string') {
        entries.push({ key: k.trim(), value: v });
      } else if (v && typeof v === 'object') {
        const rec = v as Record<string, unknown>;
        entries.push({
          key: k.trim(),
          ...(typeof rec.value === 'string' ? { value: rec.value } : {}),
          ...(rec.clear === true ? { clear: true } : {}),
        });
      }
    }
  } else if (typeof body.key === 'string') {
    entries.push({
      key: body.key.trim(),
      ...(typeof body.value === 'string' ? { value: body.value } : {}),
      ...(body.clear === true ? { clear: true } : {}),
    });
  }

  const updatesToPersist: Record<string, string | null> = {};
  const updatedKeys: string[] = [];
  const clearedKeys: string[] = [];

  for (const entry of entries) {
    if (!entry.key) {
      continue;
    }
    if (!ENV_KEY_REGEX.test(entry.key)) {
      throw new Error(`Invalid environment variable key "${entry.key}"`);
    }

    if (entry.clear === true) {
      updatesToPersist[entry.key] = null;
      clearedKeys.push(entry.key);
      continue;
    }

    if (typeof entry.value === 'string') {
      const trimmedVal = entry.value.trim();
      // Ignore blank inputs unless `clear: true` was explicitly set, and ignore masked previews
      if (trimmedVal.length === 0 || trimmedVal.includes(SECRET_MASK)) {
        continue;
      }
      updatesToPersist[entry.key] = trimmedVal;
      updatedKeys.push(entry.key);
    }
  }

  if (Object.keys(updatesToPersist).length > 0) {
    const envPath = resolveEffectiveEnvPath(configService);
    upsertEnvFileSecrets(envPath, updatesToPersist, liveEnv);
    configService.reload(liveEnv);
  }

  const snapshot = buildGroupedSecretsResponse(configService, liveEnv);
  return {
    updatedKeys,
    clearedKeys,
    ...snapshot,
  };
}
