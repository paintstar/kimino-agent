import {
  Context,
  KIMINO_SERVICES,
  LLM_SLOTS,
  Service,
  type JsonObject,
  type JsonValue,
  type KiminoConfig,
  type LLMGenerateRequest,
  type LLMGenerateResponse,
  type LLMMessage,
  type LLMRouterService,
  type LLMSlot,
  type LLMStreamChunk,
  type LLMToolCall,
  type LLMToolDefinition,
  type LLMUsage,
  type PluginHealthService,
} from '@kimino/core';
import {
  Type,
  getEnvApiKey,
  getModel,
  getModels,
  stream as piStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type CacheRetention,
  type Context as PiContext,
  type KnownProvider,
  type Message as PiMessage,
  type Model as PiModel,
  type ProviderStreamOptions,
  type Tool as PiTool,
  type ToolCall as PiToolCall,
  type Usage as PiUsage,
} from '@mariozechner/pi-ai';
import { LiveAiEnvResolver } from './env-resolver.js';
import {
  ResourceTracker,
  createAbortError,
  isAbortError,
} from './lifecycle.js';

export type LLMSlotConfig = KiminoConfig['llm']['slots'][LLMSlot];

interface ProviderEndpointSpec {
  api: Api;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  defaultEnvKeys: readonly string[];
  baseUrlEnvKeys: readonly string[];
}

const PROVIDER_FALLBACK_ENDPOINTS: Record<string, ProviderEndpointSpec> = {
  anthropic: {
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    contextWindow: 200_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['ANTHROPIC_API_KEY'],
    baseUrlEnvKeys: ['ANTHROPIC_BASE_URL'],
  },
  google: {
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    defaultEnvKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    baseUrlEnvKeys: ['GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'],
  },
  gemini: {
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    defaultEnvKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    baseUrlEnvKeys: ['GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'],
  },
  'google-vertex': {
    api: 'google-vertex',
    baseUrl: '',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    defaultEnvKeys: ['GOOGLE_CLOUD_API_KEY'],
    baseUrlEnvKeys: [],
  },
  openai: {
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['OPENAI_API_KEY'],
    baseUrlEnvKeys: ['OPENAI_BASE_URL'],
  },
  'openai-responses': {
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['OPENAI_API_KEY'],
    baseUrlEnvKeys: ['OPENAI_BASE_URL'],
  },
  deepseek: {
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['DEEPSEEK_API_KEY'],
    baseUrlEnvKeys: ['DEEPSEEK_BASE_URL'],
  },
  openrouter: {
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['OPENROUTER_API_KEY'],
    baseUrlEnvKeys: ['OPENROUTER_BASE_URL'],
  },
  siliconflow: {
    api: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['SILICONFLOW_API_KEY'],
    baseUrlEnvKeys: ['SILICONFLOW_BASE_URL'],
  },
  mistral: {
    api: 'mistral-conversations',
    baseUrl: 'https://api.mistral.ai',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['MISTRAL_API_KEY'],
    baseUrlEnvKeys: ['MISTRAL_BASE_URL'],
  },
  groq: {
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['GROQ_API_KEY'],
    baseUrlEnvKeys: ['GROQ_BASE_URL'],
  },
  xai: {
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: ['XAI_API_KEY'],
    baseUrlEnvKeys: ['XAI_BASE_URL'],
  },
  'amazon-bedrock': {
    api: 'bedrock-converse-stream',
    baseUrl: '',
    contextWindow: 200_000,
    maxTokens: 16_384,
    defaultEnvKeys: [],
    baseUrlEnvKeys: [],
  },
};

const OPENAI_REASONING_MODEL_ID_REGEX = /(?:^|\/)o(?:1|3|4)(?:$|[-_])/i;

const RESPONSES_ONLY_OPENAI_MODEL_REGEX =
  /(?:^|\/)(?:o1-pro|o3-pro|o3-deep-research|o4-mini-deep-research|gpt-5(?:\.\d+)?-pro|gpt-5(?:\.\d+)?-codex(?:-[a-z0-9]+)*)(?:$|[-_])/i;

const HISTORY_UNSIGNED_MARKER = 'history-unsigned';

const ZERO_PI_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

export class LLMRouterError extends Error {
  readonly slot: LLMSlot;
  readonly provider: string;
  readonly model: string;

  constructor(
    message: string,
    details: { slot: LLMSlot; provider: string; model: string; cause?: unknown },
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'LLMRouterError';
    this.slot = details.slot;
    this.provider = details.provider;
    this.model = details.model;
  }
}

export type PiStreamTransport = (
  model: PiModel<Api>,
  context: PiContext,
  options?: ProviderStreamOptions,
) => AsyncIterable<AssistantMessageEvent>;

export interface LLMTransportCallContext {
  slot: LLMSlot;
  slotConfig: LLMSlotConfig;
  model: PiModel<Api>;
  piContext: PiContext;
  request: LLMGenerateRequest;
  temperature: number;
  maxTokens: number;
  apiKey?: string;
  signal: AbortSignal;
}

/**
 * Optional high-level adapter hook allowing deterministic offline mocking
 * or custom local LLM transports while retaining slot resolution, lifecycle abort
 * tracking, and `kimino.health` reporting.
 */
export interface LLMTransportAdapter {
  stream?(ctx: LLMTransportCallContext): AsyncIterable<LLMStreamChunk>;
  generate?(ctx: LLMTransportCallContext): Promise<LLMGenerateResponse>;
}

export interface LLMRouterServiceOptions {
  /** Optional static config override (defaults to `kimino.config` from Cordis context). */
  config?: KiminoConfig;
  /** Optional health service override (defaults to `kimino.health` from Cordis context). */
  health?: PluginHealthService;
  /** Environment dictionary for resolving `apiKeyEnv` (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Custom `@mariozechner/pi-ai` stream function (defaults to `pi-ai`'s `stream`). */
  piStreamFn?: PiStreamTransport;
  /** High-level mock/custom transport adapter for offline testing or local gateways. */
  transport?: LLMTransportAdapter;
  /** Optional per-slot `@mariozechner/pi-ai` model overrides (e.g. `registerFauxProvider` models). */
  slotModels?: Partial<Record<LLMSlot, PiModel<Api>>>;
  /** Custom model resolver hook. */
  resolveModel?: (slot: LLMSlot, slotConfig: LLMSlotConfig) => PiModel<Api> | undefined;
  /** Prompt cache retention hint forwarded to `@mariozechner/pi-ai` (default: `'short'`). */
  cacheRetention?: CacheRetention;
  /** Prefix for deterministic per-slot session cache keys (default: `'kimino-slot'`). */
  sessionIdPrefix?: string;
  /** Default request timeout in milliseconds (optional). */
  timeoutMs?: number;
  /** Optional shared `ResourceTracker` owned by `AiPlugin`. */
  tracker?: ResourceTracker;
}

function sanitizeJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === 'object') {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

export function normalizeToolArguments(rawArgs: unknown): JsonObject {
  if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeJsonValue(v);
      }
    }
    return out;
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return normalizeToolArguments(parsed);
      } catch {
        // Fall through to wrapped value
      }
    }
  }
  if (rawArgs === undefined || rawArgs === null) {
    return {};
  }
  return { value: sanitizeJsonValue(rawArgs) };
}

function toLLMToolCall(tc: PiToolCall): LLMToolCall {
  return {
    id: tc.id,
    name: tc.name,
    arguments: normalizeToolArguments(tc.arguments),
    ...(typeof tc.thoughtSignature === 'string' && tc.thoughtSignature.length > 0
      ? { thoughtSignature: tc.thoughtSignature }
      : {}),
  };
}

function stripResponsesToolCallItemId(id: string): string {
  const pipeIndex = id.indexOf('|');
  if (pipeIndex <= 0) {
    return id;
  }
  return id.slice(0, pipeIndex);
}

interface ParsedProviderMessageMeta {
  provider: string;
  model: string;
  api: Api;
  responseId?: string;
  content: AssistantMessage['content'];
}

export function buildProviderMessageMeta(
  message: AssistantMessage,
  piModel: PiModel<Api>,
): JsonObject {
  const sanitizedContent: JsonValue[] = [];

  for (const block of message.content) {
    if (block.type === 'thinking') {
      const thinking = typeof block.thinking === 'string' ? block.thinking : '';
      const thinkingSignature =
        typeof block.thinkingSignature === 'string' && block.thinkingSignature.length > 0
          ? block.thinkingSignature
          : undefined;
      const redacted = block.redacted === true ? true : undefined;

      if (thinking.length === 0 && thinkingSignature === undefined && redacted === undefined) {
        continue;
      }

      const item: JsonObject = {
        type: 'thinking',
        thinking,
        ...(thinkingSignature !== undefined ? { thinkingSignature } : {}),
        ...(redacted !== undefined ? { redacted } : {}),
      };
      sanitizedContent.push(item);
      continue;
    }

    if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : '';
      const textSignature =
        typeof block.textSignature === 'string' && block.textSignature.length > 0
          ? block.textSignature
          : undefined;

      if (text.length === 0 && textSignature === undefined) {
        continue;
      }

      const item: JsonObject = {
        type: 'text',
        text,
        ...(textSignature !== undefined ? { textSignature } : {}),
      };
      sanitizedContent.push(item);
      continue;
    }

    if (block.type === 'toolCall') {
      const thoughtSignature =
        typeof block.thoughtSignature === 'string' && block.thoughtSignature.length > 0
          ? block.thoughtSignature
          : undefined;

      const item: JsonObject = {
        type: 'toolCall',
        id: block.id,
        name: block.name,
        arguments: normalizeToolArguments(block.arguments),
        ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
      };
      sanitizedContent.push(item);
    }
  }

  return {
    provider: piModel.provider,
    model: piModel.id,
    api: piModel.api,
    ...(typeof message.responseId === 'string' && message.responseId.length > 0
      ? { responseId: message.responseId }
      : {}),
    content: sanitizedContent,
  };
}

function parseProviderMessageMeta(
  rawMeta: JsonObject | undefined,
): ParsedProviderMessageMeta | undefined {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    return undefined;
  }
  const provider = rawMeta['provider'];
  const model = rawMeta['model'];
  const api = rawMeta['api'];
  const rawContent = rawMeta['content'];
  const responseId = rawMeta['responseId'];

  if (
    typeof provider !== 'string' ||
    provider.length === 0 ||
    typeof model !== 'string' ||
    model.length === 0 ||
    typeof api !== 'string' ||
    api.length === 0 ||
    !Array.isArray(rawContent)
  ) {
    return undefined;
  }

  const content: AssistantMessage['content'] = [];
  for (const rawBlock of rawContent) {
    if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
      continue;
    }
    const blockObj = rawBlock as Record<string, unknown>;
    const blockType = blockObj['type'];

    if (blockType === 'thinking') {
      const thinking = typeof blockObj['thinking'] === 'string' ? blockObj['thinking'] : '';
      const thinkingSignature =
        typeof blockObj['thinkingSignature'] === 'string' &&
        blockObj['thinkingSignature'].length > 0
          ? blockObj['thinkingSignature']
          : undefined;
      const redacted = typeof blockObj['redacted'] === 'boolean' ? blockObj['redacted'] : undefined;
      content.push({
        type: 'thinking',
        thinking,
        ...(thinkingSignature !== undefined ? { thinkingSignature } : {}),
        ...(redacted !== undefined ? { redacted } : {}),
      });
      continue;
    }

    if (blockType === 'text') {
      const text = typeof blockObj['text'] === 'string' ? blockObj['text'] : '';
      const textSignature =
        typeof blockObj['textSignature'] === 'string' && blockObj['textSignature'].length > 0
          ? blockObj['textSignature']
          : undefined;
      content.push({
        type: 'text',
        text,
        ...(textSignature !== undefined ? { textSignature } : {}),
      });
      continue;
    }

    if (blockType === 'toolCall') {
      const id = blockObj['id'];
      const name = blockObj['name'];
      if (typeof id !== 'string' || typeof name !== 'string') {
        continue;
      }
      const thoughtSignature =
        typeof blockObj['thoughtSignature'] === 'string' &&
        blockObj['thoughtSignature'].length > 0
          ? blockObj['thoughtSignature']
          : undefined;
      content.push({
        type: 'toolCall',
        id,
        name,
        arguments: normalizeToolArguments(blockObj['arguments']),
        ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
      });
    }
  }

  return {
    provider,
    model,
    api: api as Api,
    ...(typeof responseId === 'string' && responseId.length > 0 ? { responseId } : {}),
    content,
  };
}

function buildFallbackAssistantBlocks(
  msg: LLMMessage,
  options: { preserveToolThoughtSignature: boolean },
): AssistantMessage['content'] {
  const blocks: AssistantMessage['content'] = [];
  if (msg.content.length > 0) {
    blocks.push({ type: 'text', text: msg.content });
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      blocks.push({
        type: 'toolCall',
        id: stripResponsesToolCallItemId(tc.id),
        name: tc.name,
        arguments: tc.arguments,
        ...(options.preserveToolThoughtSignature &&
        typeof tc.thoughtSignature === 'string' &&
        tc.thoughtSignature.length > 0
          ? { thoughtSignature: tc.thoughtSignature }
          : {}),
      });
    }
  }
  return blocks;
}

function toPiTools(tools: readonly LLMToolDefinition[] | undefined): PiTool[] | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  return tools.map((tool) => {
    const rawSchema = tool.parametersJsonSchema;
    const normalizedSchema: Record<string, unknown> = {
      type: 'object',
      properties: {},
      ...rawSchema,
    };
    return {
      name: tool.name,
      description: tool.description,
      parameters: Type.Unsafe(normalizedSchema),
    };
  });
}

/**
 * Converts a `kimino` `LLMGenerateRequest` into a `@mariozechner/pi-ai` `Context`
 * while preserving prompt-cache prefix stability (`AGENTS.md` Section 3):
 * - Contiguous leading `system` messages are joined deterministically into `systemPrompt`
 *   so Anthropic `cache_control`, OpenAI prefix KV cache, and Gemini `systemInstruction`
 *   all hit on the static `SOUL.md` + semi-static `USER.md`/`RELATIONSHIP.md` prefix.
 * - Any volatile mid-turn `system` notice appearing *after* user/assistant messages stays
 *   in the volatile message tail rather than mutating `systemPrompt` and invalidating KV cache.
 * - Tool schemas preserve exact caller ordering without key shuffling.
 */
export function convertRequestToPiContext(
  messages: readonly LLMMessage[],
  tools: readonly LLMToolDefinition[] | undefined,
  model: PiModel<Api>,
): PiContext {
  const leadingSystemBlocks: string[] = [];
  let cursor = 0;

  while (cursor < messages.length) {
    const candidate = messages[cursor];
    if (!candidate || candidate.role !== 'system') {
      break;
    }
    if (candidate.content.length > 0) {
      leadingSystemBlocks.push(candidate.content);
    }
    cursor++;
  }

  const piMessages: PiMessage[] = [];
  const toolNameByCallId = new Map<string, string>();
  const callIdRewriteMap = new Map<string, string>();

  for (let i = cursor; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) {
      continue;
    }

    if (msg.role === 'system') {
      // Keep mid-conversation system notices in the volatile tail so the static
      // systemPrompt prefix remains 100% cache-identical across turns.
      piMessages.push({
        role: 'user',
        content: `[System Notice]\n${msg.content}`,
        timestamp: 0,
      });
      continue;
    }

    if (msg.role === 'user') {
      piMessages.push({
        role: 'user',
        content: msg.content,
        timestamp: 0,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const parsedMeta = parseProviderMessageMeta(msg.providerMessageMeta);
      const isSameProviderAndApi =
        parsedMeta !== undefined &&
        parsedMeta.provider === model.provider &&
        parsedMeta.api === model.api;
      const isExactSameModel = isSameProviderAndApi && parsedMeta.model === model.id;

      if (parsedMeta && isSameProviderAndApi) {
        const sourceBlocks =
          parsedMeta.content.length > 0
            ? parsedMeta.content
            : buildFallbackAssistantBlocks(msg, {
                preserveToolThoughtSignature: isExactSameModel,
              });

        const restoredBlocks: AssistantMessage['content'] = sourceBlocks.map((block) => {
          if (block.type !== 'toolCall') {
            return block;
          }
          if (isExactSameModel) {
            toolNameByCallId.set(block.id, block.name);
            callIdRewriteMap.set(block.id, block.id);
            const stripped = stripResponsesToolCallItemId(block.id);
            if (stripped !== block.id) {
              toolNameByCallId.set(stripped, block.name);
              callIdRewriteMap.set(stripped, block.id);
            }
            return block;
          }

          const strippedId = stripResponsesToolCallItemId(block.id);
          toolNameByCallId.set(block.id, block.name);
          toolNameByCallId.set(strippedId, block.name);
          callIdRewriteMap.set(block.id, strippedId);
          callIdRewriteMap.set(strippedId, strippedId);
          return {
            ...block,
            id: strippedId,
          };
        });

        const hasToolCalls = restoredBlocks.some((b) => b.type === 'toolCall');
        piMessages.push({
          role: 'assistant',
          content: restoredBlocks,
          api: parsedMeta.api,
          provider: parsedMeta.provider,
          model: parsedMeta.model,
          ...(parsedMeta.responseId !== undefined ? { responseId: parsedMeta.responseId } : {}),
          usage: ZERO_PI_USAGE,
          stopReason: hasToolCalls ? 'toolUse' : 'stop',
          timestamp: 0,
        });
        continue;
      }

      if (parsedMeta) {
        // Cross-provider or cross-API history: preserve origin metadata so `pi-ai` treats
        // the turn as foreign, and strip OpenAI Responses `|fc_...` item suffixes.
        const sourceBlocks =
          parsedMeta.content.length > 0
            ? parsedMeta.content
            : buildFallbackAssistantBlocks(msg, { preserveToolThoughtSignature: false });

        const foreignBlocks: AssistantMessage['content'] = sourceBlocks.map((block) => {
          if (block.type !== 'toolCall') {
            return block;
          }
          const strippedId = stripResponsesToolCallItemId(block.id);
          toolNameByCallId.set(block.id, block.name);
          toolNameByCallId.set(strippedId, block.name);
          callIdRewriteMap.set(block.id, strippedId);
          callIdRewriteMap.set(strippedId, strippedId);
          return {
            ...block,
            id: strippedId,
          };
        });

        const hasToolCalls = foreignBlocks.some((b) => b.type === 'toolCall');
        const foreignModelTag =
          parsedMeta.provider === model.provider && parsedMeta.model === model.id
            ? `${parsedMeta.model}@${parsedMeta.api}`
            : parsedMeta.model;

        piMessages.push({
          role: 'assistant',
          content: foreignBlocks,
          api: parsedMeta.api,
          provider: parsedMeta.provider,
          model: foreignModelTag,
          usage: ZERO_PI_USAGE,
          stopReason: hasToolCalls ? 'toolUse' : 'stop',
          timestamp: 0,
        });
        continue;
      }

      // No `providerMessageMeta` attached: check whether caller explicitly supplied tool-level
      // `thoughtSignature` for a `thoughtSignature`-compatible API; otherwise mark unsigned/foreign
      // and strip Responses API `|fc_...` suffixes so `pi-ai` applies safe cross-model fallback.
      const supportsDirectToolThoughtSignature =
        model.api === 'google-generative-ai' ||
        model.api === 'google-vertex' ||
        model.api === 'openai-completions';
      const hasExplicitToolThoughtSignature =
        supportsDirectToolThoughtSignature &&
        Boolean(
          msg.toolCalls?.some(
            (tc) => typeof tc.thoughtSignature === 'string' && tc.thoughtSignature.length > 0,
          ),
        );

      const contentBlocks = buildFallbackAssistantBlocks(msg, {
        preserveToolThoughtSignature: hasExplicitToolThoughtSignature,
      });
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          const strippedId = stripResponsesToolCallItemId(tc.id);
          toolNameByCallId.set(tc.id, tc.name);
          toolNameByCallId.set(strippedId, tc.name);
          callIdRewriteMap.set(tc.id, strippedId);
          callIdRewriteMap.set(strippedId, strippedId);
        }
      }

      piMessages.push({
        role: 'assistant',
        content: contentBlocks,
        api: hasExplicitToolThoughtSignature ? model.api : (HISTORY_UNSIGNED_MARKER as Api),
        provider: hasExplicitToolThoughtSignature ? model.provider : HISTORY_UNSIGNED_MARKER,
        model: hasExplicitToolThoughtSignature ? model.id : HISTORY_UNSIGNED_MARKER,
        usage: ZERO_PI_USAGE,
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? 'toolUse' : 'stop',
        timestamp: 0,
      });
      continue;
    }

    if (msg.role === 'tool') {
      const rawCallId = msg.toolCallId ?? `tool_call_${i}`;
      const callId = callIdRewriteMap.get(rawCallId) ?? stripResponsesToolCallItemId(rawCallId);
      const resolvedToolName =
        msg.name ?? toolNameByCallId.get(rawCallId) ?? toolNameByCallId.get(callId) ?? 'tool';
      piMessages.push({
        role: 'toolResult',
        toolCallId: callId,
        toolName: resolvedToolName,
        content: [{ type: 'text', text: msg.content }],
        isError: false,
        timestamp: 0,
      });
    }
  }

  const systemPrompt =
    leadingSystemBlocks.length > 0 ? leadingSystemBlocks.join('\n\n') : undefined;
  const piTools = toPiTools(tools);

  return {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    messages: piMessages,
    ...(piTools !== undefined ? { tools: piTools } : {}),
  };
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveSlotCustomBaseUrl(
  provider: string,
  configuredBaseUrl: string,
  env?: Record<string, string | undefined>,
): string | undefined {
  const direct = normalizeBaseUrl(configuredBaseUrl);
  if (direct !== undefined) {
    return direct;
  }
  if (!env) {
    return undefined;
  }
  const envKeys = PROVIDER_FALLBACK_ENDPOINTS[provider]?.baseUrlEnvKeys ?? [];
  for (const key of envKeys) {
    const candidate = normalizeBaseUrl(env[key]);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

export function isOfficialOpenAiBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return /(?:^|\/\/)api\.openai\.com(?:\/|:|$)/i.test(trimmed);
  }
}

export function isResponsesOnlyOpenAiModel(modelId: string): boolean {
  return RESPONSES_ONLY_OPENAI_MODEL_REGEX.test(modelId.trim());
}

export function isReasoningModel(model: Pick<PiModel<Api>, 'id' | 'reasoning'>): boolean {
  return model.reasoning === true || OPENAI_REASONING_MODEL_ID_REGEX.test(model.id);
}

/**
 * Resolves a `@mariozechner/pi-ai` `Model<Api>` from a slot configuration, supporting
 * both built-in catalog models and custom / OpenAI-compatible gateway models.
 */
export function resolvePiModelForSlot(
  slotConfig: LLMSlotConfig,
  requestedMaxTokens?: number,
  env?: Record<string, string | undefined>,
): PiModel<Api> {
  const provider = slotConfig.provider.trim();
  const modelId = slotConfig.model.trim();
  const customBaseUrl = resolveSlotCustomBaseUrl(provider, slotConfig.baseUrl, env);
  const effectiveMaxTokens = Math.max(slotConfig.maxTokens, requestedMaxTokens ?? 0);

  const catalogProvider =
    provider === 'gemini'
      ? 'google'
      : provider === 'openai-responses'
        ? 'openai'
        : provider;

  const lookupBuiltin = getModel as unknown as (
    p: string,
    m: string,
  ) => PiModel<Api> | undefined;
  const exactBuiltInModel = lookupBuiltin(catalogProvider, modelId);

  if (exactBuiltInModel) {
    const cloned = structuredClone(exactBuiltInModel);
    const resolvedBaseUrl = customBaseUrl ?? cloned.baseUrl;
    let resolvedApi: Api = cloned.api;

    // Third-party OpenAI-compatible gateways (OneAPI, SiliconFlow, LiteLLM, vLLM, DashScope)
    // serve `/v1/chat/completions` and return 404 on `/v1/responses`. Switch built-in OpenAI
    // models to `openai-completions` whenever `baseUrl` targets a non-official host, unless
    // the model is strictly Responses-API-only or `provider: 'openai-responses'` was specified.
    if (
      provider === 'openai' &&
      resolvedApi === 'openai-responses' &&
      !isOfficialOpenAiBaseUrl(resolvedBaseUrl) &&
      !isResponsesOnlyOpenAiModel(modelId)
    ) {
      resolvedApi = 'openai-completions';
      delete (cloned as { compat?: unknown }).compat;
    }

    return {
      ...cloned,
      api: resolvedApi,
      baseUrl: resolvedBaseUrl,
      maxTokens: Math.max(cloned.maxTokens, effectiveMaxTokens),
    };
  }

  const knownFallback = PROVIDER_FALLBACK_ENDPOINTS[provider];
  const providerCatalogModels = knownFallback
    ? []
    : (getModels as unknown as (p: KnownProvider) => PiModel<Api>[])(
        catalogProvider as KnownProvider,
      );
  const templateModel = providerCatalogModels[0];

  const fallbackSpec: ProviderEndpointSpec = knownFallback ?? {
    api:
      templateModel?.api && templateModel.api !== 'openai-responses'
        ? templateModel.api
        : ('openai-completions' as Api),
    baseUrl: templateModel?.baseUrl || 'https://api.openai.com/v1',
    contextWindow: 128_000,
    maxTokens: 16_384,
    defaultEnvKeys: [],
    baseUrlEnvKeys: [],
  };

  const resolvedProvider =
    provider === 'gemini'
      ? 'google'
      : provider === 'openai-responses'
        ? 'openai'
        : provider;

  return {
    id: modelId,
    name: modelId,
    api: fallbackSpec.api,
    provider: resolvedProvider,
    baseUrl: customBaseUrl ?? fallbackSpec.baseUrl,
    reasoning: OPENAI_REASONING_MODEL_ID_REGEX.test(modelId),
    input: ['text', 'image'],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: fallbackSpec.contextWindow,
    maxTokens: Math.max(effectiveMaxTokens, fallbackSpec.maxTokens),
  };
}

function resolveSlotApiKey(
  slotConfig: LLMSlotConfig,
  env: Record<string, string | undefined> | undefined,
  allowPiProcessEnvFallback: boolean = env === undefined,
): string | undefined {
  const sourceEnv = env ?? process.env;

  if (slotConfig.apiKeyEnv.trim().length > 0) {
    const direct = sourceEnv[slotConfig.apiKeyEnv.trim()];
    if (direct && direct.trim().length > 0) {
      return direct.trim();
    }
  }

  const fallbackKeys = PROVIDER_FALLBACK_ENDPOINTS[slotConfig.provider]?.defaultEnvKeys ?? [];
  for (const key of fallbackKeys) {
    const candidate = sourceEnv[key];
    if (candidate && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  if (allowPiProcessEnvFallback) {
    const piResolved = getEnvApiKey(slotConfig.provider);
    if (piResolved && piResolved.trim().length > 0) {
      return piResolved.trim();
    }
  }

  return undefined;
}

function mapFinishReason(
  stopReason: AssistantMessage['stopReason'],
  toolCallCount: number,
): LLMGenerateResponse['finishReason'] {
  if (stopReason === 'toolUse' || (stopReason === 'stop' && toolCallCount > 0)) {
    return 'tool_calls';
  }
  if (stopReason === 'length') {
    return 'length';
  }
  if (stopReason === 'error' || stopReason === 'aborted') {
    return 'error';
  }
  return 'stop';
}

function mapUsage(usage: PiUsage | undefined): LLMUsage | undefined {
  if (!usage) {
    return undefined;
  }
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
  };
}

function extractTextFromAssistantMessage(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

function extractToolCallsFromAssistantMessage(message: AssistantMessage): LLMToolCall[] {
  const calls: LLMToolCall[] = [];
  for (const block of message.content) {
    if (block.type === 'toolCall') {
      calls.push(toLLMToolCall(block));
    }
  }
  return calls;
}

/**
 * Cordis `Service` implementing `kimino.llm` — 3-slot (`chat`, `fast`, `dream`)
 * inference router backed by `@mariozechner/pi-ai`.
 */
export class LLMRouterServiceImpl extends Service implements LLMRouterService {
  static inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH];

  private readonly options: LLMRouterServiceOptions;
  private readonly envResolver: LiveAiEnvResolver;
  private readonly tracker: ResourceTracker;
  private readonly ownsTracker: boolean;

  constructor(ctx: Context, options: LLMRouterServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.LLM);
    this.options = options;
    this.envResolver = new LiveAiEnvResolver(ctx, options.env);
    this.tracker = options.tracker ?? new ResourceTracker();
    this.ownsTracker = options.tracker === undefined;

    this.getHealthService()?.reportHealthy(
      KIMINO_SERVICES.LLM,
      '3-slot LLM router initialized (chat, fast, dream)',
    );

    ctx.effect(() => {
      return () => {
        if (this.ownsTracker) {
          this.tracker.dispose();
        }
        this.getHealthService()?.reportStopped(KIMINO_SERVICES.LLM, 'LLM router stopped');
      };
    }, 'kimino.llm:cleanup');
  }

  getSlotModelInfo(slot: LLMSlot): { provider: string; model: string } {
    const slotConfig = this.getSlotConfig(slot);
    return {
      provider: slotConfig.provider,
      model: slotConfig.model,
    };
  }

  async generate(request: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    this.tracker.assertActive('LLMRouterService');

    let finalResponse: LLMGenerateResponse | undefined;
    let accumulatedText = '';
    const collectedToolCalls: LLMToolCall[] = [];

    for await (const chunk of this.stream(request)) {
      if (chunk.type === 'text_delta') {
        accumulatedText += chunk.delta;
      } else if (chunk.type === 'tool_call') {
        collectedToolCalls.push(chunk.toolCall);
      } else if (chunk.type === 'done') {
        finalResponse = chunk.response;
      }
    }

    if (finalResponse) {
      return finalResponse;
    }

    const info = this.getSlotModelInfo(request.slot);
    return {
      slot: request.slot,
      provider: info.provider,
      model: info.model,
      text: accumulatedText,
      toolCalls: collectedToolCalls,
      finishReason: collectedToolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }

  async *stream(request: LLMGenerateRequest): AsyncIterable<LLMStreamChunk> {
    this.tracker.assertActive('LLMRouterService');

    const slotConfig = this.getSlotConfig(request.slot);
    const model = this.resolveModel(request.slot, slotConfig, request.maxTokens);
    const piContext = convertRequestToPiContext(request.messages, request.tools, model);
    const temperature = request.temperature ?? slotConfig.temperature;
    const maxTokens = request.maxTokens ?? slotConfig.maxTokens;
    const apiKey = resolveSlotApiKey(
      slotConfig,
      this.envResolver.getEnv(),
      this.options.env === undefined,
    );

    const scope = this.tracker.createAbortScope({
      ...(request.abortSignal ? { parentSignal: request.abortSignal } : {}),
      ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      timeoutLabel: `kimino.llm[${request.slot}]`,
    });

    const callCtx: LLMTransportCallContext = {
      slot: request.slot,
      slotConfig,
      model,
      piContext,
      request,
      temperature,
      maxTokens,
      ...(apiKey !== undefined ? { apiKey } : {}),
      signal: scope.signal,
    };

    try {
      if (scope.signal.aborted) {
        throw scope.isTimedOut()
          ? (scope.signal.reason instanceof Error
              ? scope.signal.reason
              : new Error(`LLM request timed out for slot "${request.slot}"`))
          : createAbortError(`LLM request aborted for slot "${request.slot}"`);
      }

      if (this.options.transport?.stream) {
        let sawDone = false;
        let accText = '';
        const accTools: LLMToolCall[] = [];

        for await (const chunk of this.options.transport.stream(callCtx)) {
          if (scope.signal.aborted) {
            throw createAbortError(`LLM stream aborted for slot "${request.slot}"`);
          }
          if (chunk.type === 'text_delta') {
            accText += chunk.delta;
          } else if (chunk.type === 'tool_call') {
            accTools.push(chunk.toolCall);
          } else if (chunk.type === 'done') {
            sawDone = true;
          }
          yield chunk;
        }

        if (!sawDone) {
          yield {
            type: 'done',
            response: {
              slot: request.slot,
              provider: slotConfig.provider,
              model: slotConfig.model,
              text: accText,
              toolCalls: accTools,
              finishReason: accTools.length > 0 ? 'tool_calls' : 'stop',
            },
          };
        }

        this.reportHealthySlot(request.slot, slotConfig);
        return;
      }

      if (this.options.transport?.generate) {
        const response = await this.options.transport.generate(callCtx);
        if (scope.signal.aborted) {
          throw createAbortError(`LLM generation aborted for slot "${request.slot}"`);
        }
        if (response.text.length > 0) {
          yield { type: 'text_delta', delta: response.text };
        }
        for (const tc of response.toolCalls) {
          yield { type: 'tool_call', toolCall: tc };
        }
        yield { type: 'done', response };
        this.reportHealthySlot(request.slot, slotConfig);
        return;
      }

      const streamFn: PiStreamTransport = this.options.piStreamFn ?? piStream;
      const sessionPrefix = this.options.sessionIdPrefix ?? 'kimino-slot';
      const omitTemperature = isReasoningModel(model);
      const streamOptions: ProviderStreamOptions = {
        ...(omitTemperature ? {} : { temperature }),
        maxTokens,
        signal: scope.signal,
        cacheRetention: this.options.cacheRetention ?? 'short',
        sessionId: `${sessionPrefix}:${request.slot}`,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      };

      const eventStream = streamFn(model, piContext, streamOptions);

      let accumulatedText = '';
      let sawTextDelta = false;
      const emittedToolIds = new Set<string>();
      const collectedToolCalls: LLMToolCall[] = [];
      let terminalResponse: LLMGenerateResponse | undefined;

      for await (const event of eventStream) {
        if (event.type === 'text_delta') {
          if (event.delta.length > 0) {
            sawTextDelta = true;
            accumulatedText += event.delta;
            yield { type: 'text_delta', delta: event.delta };
          }
          continue;
        }

        if (event.type === 'toolcall_end') {
          const normalizedCall = toLLMToolCall(event.toolCall);
          if (!emittedToolIds.has(normalizedCall.id)) {
            emittedToolIds.add(normalizedCall.id);
            collectedToolCalls.push(normalizedCall);
            yield { type: 'tool_call', toolCall: normalizedCall };
          }
          continue;
        }

        if (event.type === 'error') {
          if (event.reason === 'aborted' || (scope.signal.aborted && !scope.isTimedOut())) {
            throw createAbortError(
              event.error.errorMessage ?? `LLM stream aborted for slot "${request.slot}"`,
            );
          }

          if (scope.isTimedOut()) {
            const timeoutErr =
              scope.signal.reason instanceof Error
                ? scope.signal.reason
                : new Error(`LLM stream timed out for slot "${request.slot}"`);
            throw new LLMRouterError(timeoutErr.message, {
              slot: request.slot,
              provider: slotConfig.provider,
              model: slotConfig.model,
              cause: timeoutErr,
            });
          }

          if (event.error.errorMessage) {
            throw new LLMRouterError(event.error.errorMessage, {
              slot: request.slot,
              provider: slotConfig.provider,
              model: slotConfig.model,
            });
          }

          // Model returned a clean safety/refusal stopReason='error' with no transport exception
          const refusalText =
            extractTextFromAssistantMessage(event.error) || accumulatedText;
          if (!sawTextDelta && refusalText.length > 0) {
            yield { type: 'text_delta', delta: refusalText };
          }
          const usage = mapUsage(event.error.usage);
          terminalResponse = {
            slot: request.slot,
            provider: slotConfig.provider,
            model: slotConfig.model,
            text: refusalText,
            toolCalls: collectedToolCalls,
            finishReason: 'error',
            ...(usage !== undefined ? { usage } : {}),
          };
          yield { type: 'done', response: terminalResponse };
          break;
        }

        if (event.type === 'done') {
          const messageText = extractTextFromAssistantMessage(event.message);
          const finalText = messageText.length > 0 ? messageText : accumulatedText;

          if (!sawTextDelta && finalText.length > 0) {
            yield { type: 'text_delta', delta: finalText };
          }

          for (const tc of extractToolCallsFromAssistantMessage(event.message)) {
            if (!emittedToolIds.has(tc.id)) {
              emittedToolIds.add(tc.id);
              collectedToolCalls.push(tc);
              yield { type: 'tool_call', toolCall: tc };
            } else if (tc.thoughtSignature) {
              const existing = collectedToolCalls.find((c) => c.id === tc.id);
              if (existing && !existing.thoughtSignature) {
                existing.thoughtSignature = tc.thoughtSignature;
              }
            }
          }

          const usage = mapUsage(event.message.usage);
          const providerMessageMeta = buildProviderMessageMeta(event.message, model);
          terminalResponse = {
            slot: request.slot,
            provider: slotConfig.provider,
            model: slotConfig.model,
            text: finalText,
            toolCalls: collectedToolCalls,
            finishReason: mapFinishReason(event.message.stopReason, collectedToolCalls.length),
            ...(usage !== undefined ? { usage } : {}),
            providerMessageMeta,
          };
          yield { type: 'done', response: terminalResponse };
          break;
        }
      }

      if (!terminalResponse) {
        if (scope.signal.aborted && !scope.isTimedOut()) {
          throw createAbortError(`LLM stream aborted for slot "${request.slot}"`);
        }
        yield {
          type: 'done',
          response: {
            slot: request.slot,
            provider: slotConfig.provider,
            model: slotConfig.model,
            text: accumulatedText,
            toolCalls: collectedToolCalls,
            finishReason: collectedToolCalls.length > 0 ? 'tool_calls' : 'stop',
          },
        };
      }

      this.reportHealthySlot(request.slot, slotConfig);
    } catch (error) {
      if (!scope.isTimedOut() && (isAbortError(error) || scope.signal.aborted)) {
        throw isAbortError(error)
          ? error
          : createAbortError(
              error instanceof Error ? error.message : `LLM stream aborted for slot "${request.slot}"`,
            );
      }

      const routerError =
        error instanceof LLMRouterError
          ? error
          : new LLMRouterError(
              error instanceof Error ? error.message : String(error),
              {
                slot: request.slot,
                provider: slotConfig.provider,
                model: slotConfig.model,
                cause: error,
              },
            );

      this.getHealthService()?.reportDegraded(KIMINO_SERVICES.LLM, routerError);
      throw routerError;
    } finally {
      scope.release();
    }
  }

  private getConfig(): KiminoConfig {
    if (this.options.config) {
      return this.options.config;
    }
    const cfgService = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgService) {
      throw new Error('kimino.config service is unavailable for LLMRouterService');
    }
    return cfgService.get();
  }

  private getHealthService(): PluginHealthService | undefined {
    return this.options.health ?? this.ctx.get(KIMINO_SERVICES.HEALTH);
  }

  private getSlotConfig(slot: LLMSlot): LLMSlotConfig {
    if (!(LLM_SLOTS as readonly string[]).includes(slot)) {
      throw new LLMRouterError(`Invalid LLM routing slot "${String(slot)}"`, {
        slot,
        provider: 'unknown',
        model: 'unknown',
      });
    }
    return this.getConfig().llm.slots[slot];
  }

  private resolveModel(
    slot: LLMSlot,
    slotConfig: LLMSlotConfig,
    requestedMaxTokens?: number,
  ): PiModel<Api> {
    const currentEnv = this.envResolver.getEnv();
    const slotOverride = this.options.slotModels?.[slot];
    if (slotOverride) {
      const customBaseUrl = resolveSlotCustomBaseUrl(
        slotConfig.provider.trim(),
        slotConfig.baseUrl,
        currentEnv,
      );
      return {
        ...slotOverride,
        ...(customBaseUrl !== undefined ? { baseUrl: customBaseUrl } : {}),
      };
    }

    const hookResolved = this.options.resolveModel?.(slot, slotConfig);
    if (hookResolved) {
      return hookResolved;
    }

    return resolvePiModelForSlot(slotConfig, requestedMaxTokens, currentEnv);
  }

  private reportHealthySlot(slot: LLMSlot, slotConfig: LLMSlotConfig): void {
    this.getHealthService()?.reportHealthy(
      KIMINO_SERVICES.LLM,
      `Slot "${slot}" (${slotConfig.provider}/${slotConfig.model}) healthy`,
    );
  }
}
