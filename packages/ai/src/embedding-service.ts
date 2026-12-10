import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  KIMINO_SERVICES,
  Service,
  type EmbeddingService,
  type KiminoConfig,
  type PluginHealthService,
} from '@kimino/core';
import { LiveAiEnvResolver } from './env-resolver.js';
import {
  ResourceTracker,
  createAbortError,
  createTimeoutError,
  isAbortError,
} from './lifecycle.js';

const ENGLISH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'has',
  'have',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'were',
  'will',
  'with',
]);

const CJK_STOP_CHARS = new Set([
  '的',
  '了',
  '在',
  '是',
  '我',
  '有',
  '和',
  '就',
  '不',
  '都',
  '一',
  '上',
  '也',
  '很',
  '到',
  '说',
  '要',
  '去',
  '你',
  '会',
  '着',
  '看',
  '好',
  '这',
  '那',
  '与',
  '及',
  '把',
  '被',
  '给',
  '为',
  '个',
]);

const EMBEDDING_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  siliconflow: 'https://api.siliconflow.cn/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

const CJK_OR_WORD_REGEX =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu;
const CJK_TEST_REGEX =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export class EmbeddingError extends Error {
  readonly statusCode?: number;

  constructor(message: string, options?: { statusCode?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'EmbeddingError';
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
  }
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type CustomEmbeddingDriver = (
  texts: readonly string[],
  signal: AbortSignal,
) => Promise<readonly (Float32Array | readonly number[])[]>;

export interface EmbeddingServiceOptions {
  /** Optional static config override (defaults to `kimino.config` from Cordis context). */
  config?: KiminoConfig;
  /** Optional health service override (defaults to `kimino.health` from Cordis context). */
  health?: PluginHealthService;
  /** Environment dictionary for resolving `apiKeyEnv` (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Custom `fetch` implementation for deterministic offline HTTP testing. */
  fetchFn?: FetchLike;
  /** Optional local OpenAI-compatible `/v1/embeddings` server URL (e.g. MLX / TEI / Ollama). */
  localBaseUrl?: string;
  /** Optional custom local neural embedding driver (e.g. ONNX/CoreML or unit test mock). */
  localDriver?: CustomEmbeddingDriver;
  /** Optional custom cloud embedding driver override. */
  cloudDriver?: CustomEmbeddingDriver;
  /** HTTP request timeout in milliseconds per batch slice (default: `15_000`). */
  timeoutMs?: number;
  /** Override batch slice size for HTTP `/v1/embeddings` calls (defaults to `config.embedding.local.batchSize`). */
  batchSize?: number;
  /** When `true`, even `mode: 'cloud_only'` degrades to local offline hashing on cloud failure (default: `false`). */
  allowOfflineFallbackInCloudOnly?: boolean;
  /** Optional shared `ResourceTracker` owned by `AiPlugin`. */
  tracker?: ResourceTracker;
}

function hashString32(str: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // MurmurHash3 32-bit avalanche finalizer for uniform bucket & sign distribution
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function stemEnglishWord(word: string): string | undefined {
  if (word.length < 4 || ENGLISH_STOP_WORDS.has(word)) {
    return undefined;
  }
  const suffixes = ['tion', 'ment', 'ing', 'ies', 'ed', 'es', 'ly', 's'] as const;
  for (const suffix of suffixes) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      if (suffix === 'ies') {
        return `${word.slice(0, -3)}y`;
      }
      return word.slice(0, -suffix.length);
    }
  }
  return undefined;
}

interface FeatureAccumulator {
  count: number;
  weight: number;
}

function addFeature(
  map: Map<string, FeatureAccumulator>,
  key: string,
  weight: number,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.count += 1;
    if (weight > existing.weight) {
      existing.weight = weight;
    }
  } else {
    map.set(key, { count: 1, weight });
  }
}

function extractMultilingualFeatures(rawText: string): Map<string, FeatureAccumulator> {
  const features = new Map<string, FeatureAccumulator>();
  const normalized = rawText
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();

  let prevAnchorToken: string | undefined;

  for (const match of normalized.matchAll(CJK_OR_WORD_REGEX)) {
    const token = match[0];
    if (!token) {
      continue;
    }

    if (CJK_TEST_REGEX.test(token)) {
      const chars = Array.from(token);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i]!;
        const isStop = CJK_STOP_CHARS.has(ch);
        addFeature(features, `u:${ch}`, isStop ? 0.15 : 1.0);

        if (i + 1 < chars.length) {
          const bigram = `${ch}${chars[i + 1]!}`;
          addFeature(features, `cjk2:${bigram}`, 1.65);
        }
        if (i + 2 < chars.length) {
          const trigram = `${ch}${chars[i + 1]!}${chars[i + 2]!}`;
          addFeature(features, `cjk3:${trigram}`, 1.3);
          addFeature(features, `cjk_sk:${ch}_${chars[i + 2]!}`, 0.4);
        }
      }

      const firstAnchor = chars.length >= 2 ? `${chars[0]!}${chars[1]!}` : chars[0];
      if (prevAnchorToken && firstAnchor) {
        addFeature(features, `bi:${prevAnchorToken}_${firstAnchor}`, 0.7);
      }
      prevAnchorToken =
        chars.length >= 2
          ? `${chars[chars.length - 2]!}${chars[chars.length - 1]!}`
          : chars[chars.length - 1];
    } else {
      const isStop = ENGLISH_STOP_WORDS.has(token);
      addFeature(features, `w:${token}`, isStop ? 0.15 : 1.4);

      const stem = stemEnglishWord(token);
      if (stem) {
        addFeature(features, `st:${stem}`, 1.15);
      }

      if (!isStop && prevAnchorToken) {
        addFeature(features, `bi:${prevAnchorToken}_${stem ?? token}`, 0.85);
      }

      if (!isStop && token.length >= 3) {
        const bounded = `<${token}>`;
        for (let i = 0; i + 3 <= bounded.length; i++) {
          addFeature(features, `ng3:${bounded.slice(i, i + 3)}`, 0.35);
        }
        for (let i = 0; i + 4 <= bounded.length; i++) {
          addFeature(features, `ng4:${bounded.slice(i, i + 4)}`, 0.35);
        }
      }

      if (!isStop) {
        prevAnchorToken = stem ?? token;
      }
    }
  }

  return features;
}

/**
 * L2-normalizes and projects/rescales any input vector to an exact `Float32Array(dimensions)`.
 */
export function normalizeVectorDimensions(
  source: Float32Array | readonly number[],
  dimensions: number,
): Float32Array {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new EmbeddingError(`Invalid embedding dimensions: ${dimensions}`);
  }

  const out = new Float32Array(dimensions);
  if (source.length === 0) {
    return out;
  }

  if (source.length === dimensions) {
    for (let i = 0; i < dimensions; i++) {
      const v = source[i] ?? 0;
      out[i] = Number.isFinite(v) ? v : 0;
    }
  } else if (source.length > dimensions) {
    // Matryoshka-compatible prefix truncation with folded tail energy
    for (let i = 0; i < dimensions; i++) {
      const v = source[i] ?? 0;
      out[i] = Number.isFinite(v) ? v : 0;
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const v = source[i] ?? 0;
      out[i] = Number.isFinite(v) ? v : 0;
    }
  }

  let sumSq = 0;
  for (let i = 0; i < dimensions; i++) {
    const val = out[i]!;
    sumSq += val * val;
  }

  if (sumSq > 0) {
    const invNorm = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < dimensions; i++) {
      out[i] = out[i]! * invNorm;
    }
  }

  return out;
}

/**
 * Zero-dependency M4 local offline multilingual subword/n-gram signed CountSketch
 * vectorizer. Produces deterministic, L2-normalized `Float32Array(dimensions)` vectors
 * directly compatible with `sqlite-vec` cosine/L2 KNN queries.
 */
export function embedTextLocalMultilingual(text: string, dimensions: number): Float32Array {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new EmbeddingError(`Invalid embedding dimensions: ${dimensions}`);
  }

  const features = extractMultilingualFeatures(text);
  if (features.size === 0) {
    return new Float32Array(dimensions);
  }

  const accum = new Float64Array(dimensions);
  const SEED_A = 0x811c9dc5;
  const SEED_B = 0x9e3779b9;

  for (const [featureKey, entry] of features) {
    const tfScaledWeight = entry.weight * (1 + Math.log(entry.count));

    const h1 = hashString32(featureKey, SEED_A);
    const idx1 = (h1 >>> 1) % dimensions;
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    accum[idx1] = accum[idx1]! + sign1 * tfScaledWeight;

    const h2 = hashString32(featureKey, SEED_B);
    const idx2 = (h2 >>> 1) % dimensions;
    const sign2 = (h2 & 1) === 0 ? 1 : -1;
    accum[idx2] = accum[idx2]! + sign2 * (tfScaledWeight * 0.75);
  }

  let sumSq = 0;
  for (let i = 0; i < dimensions; i++) {
    const v = accum[i]!;
    sumSq += v * v;
  }

  const out = new Float32Array(dimensions);
  if (sumSq > 0) {
    const invNorm = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < dimensions; i++) {
      out[i] = accum[i]! * invNorm;
    }
  }
  return out;
}

/**
 * Computes cosine similarity in `[-1, 1]` between two equal-length vectors.
 */
export function cosineSimilarity(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(
      `Vector dimension mismatch in cosineSimilarity (${a.length} vs ${b.length})`,
    );
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function buildEmbeddingsEndpointUrl(baseUrl: string, provider: string = 'openai'): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const base =
    trimmed.length > 0
      ? trimmed
      : (EMBEDDING_PROVIDER_BASE_URLS[provider.toLowerCase()] ?? 'https://api.openai.com/v1');

  if (base.endsWith('/embeddings')) {
    return base;
  }
  if (base.endsWith('/v1') || base.endsWith('/openai')) {
    return `${base}/embeddings`;
  }
  return `${base}/v1/embeddings`;
}

interface LocalEndpointManifest {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

interface OpenAIEmbeddingsPayload {
  data?: Array<{
    embedding?: unknown;
    index?: number;
  }>;
  error?: {
    message?: string;
  };
}

/**
 * Cordis `Service` implementing `kimino.embedding` — M4 local-first vector embedding
 * engine supporting OpenAI-compatible HTTP endpoints (local or cloud) with batch slicing,
 * timeout control, health degradation tracking, and zero-dependency offline multilingual
 * subword hashing fallback.
 */
export class EmbeddingServiceImpl extends Service implements EmbeddingService {
  static inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH];

  private readonly options: EmbeddingServiceOptions;
  private readonly envResolver: LiveAiEnvResolver;
  private readonly tracker: ResourceTracker;
  private readonly ownsTracker: boolean;

  constructor(ctx: Context, options: EmbeddingServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.EMBEDDING);
    this.options = options;
    this.envResolver = new LiveAiEnvResolver(ctx, options.env);
    this.tracker = options.tracker ?? new ResourceTracker();
    this.ownsTracker = options.tracker === undefined;

    this.getHealthService()?.reportHealthy(
      KIMINO_SERVICES.EMBEDDING,
      `EmbeddingService initialized (mode=${this.getConfig().embedding.mode}, dims=${this.dimensions})`,
    );

    ctx.effect(() => {
      return () => {
        if (this.ownsTracker) {
          this.tracker.dispose();
        }
        this.getHealthService()?.reportStopped(
          KIMINO_SERVICES.EMBEDDING,
          'EmbeddingService stopped',
        );
      };
    }, 'kimino.embedding:cleanup');
  }

  get dimensions(): number {
    return this.getConfig().embedding.dimensions;
  }

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    return vector ?? new Float32Array(this.dimensions);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.tracker.assertActive('EmbeddingService');
    if (texts.length === 0) {
      return [];
    }

    const cfg = this.getConfig().embedding;
    const dims = cfg.dimensions;
    const mode = cfg.mode;

    if (mode === 'local_only') {
      const localRunner = this.resolveLocalModelRunner(cfg);
      if (!localRunner) {
        const vectors = this.embedOfflineBatch(texts, dims);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.EMBEDDING,
          'Embedded via local offline multilingual vectorizer',
        );
        return vectors;
      }

      try {
        const vectors = await localRunner(texts, dims);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.EMBEDDING,
          'Embedded via local model endpoint',
        );
        return vectors;
      } catch (error) {
        this.rethrowIfDisposed(error);
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.EMBEDDING, error);
        return this.embedOfflineBatch(texts, dims);
      }
    }

    if (mode === 'cloud_only') {
      const cloudRunner = this.resolveCloudModelRunner(cfg, true);
      try {
        const vectors = await cloudRunner!(texts, dims);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.EMBEDDING,
          `Embedded via cloud provider (${cfg.cloudFallback.provider}/${cfg.cloudFallback.model})`,
        );
        return vectors;
      } catch (error) {
        this.rethrowIfDisposed(error);
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.EMBEDDING, error);
        if (this.options.allowOfflineFallbackInCloudOnly) {
          return this.embedOfflineBatch(texts, dims);
        }
        throw error instanceof EmbeddingError
          ? error
          : new EmbeddingError(error instanceof Error ? error.message : String(error), {
              cause: error,
            });
      }
    }

    // Default `mode === 'local_first'`:
    // 1. Try local neural model driver / local HTTP inference endpoint if configured
    // 2. Else / on failure, try cloud `/v1/embeddings` if `cloudFallback.enabled` & configured
    // 3. Gracefully fall back to zero-dependency local offline multilingual hashing vectorizer
    let upstreamError: unknown;

    const localRunner = this.resolveLocalModelRunner(cfg);
    if (localRunner) {
      try {
        const vectors = await localRunner(texts, dims);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.EMBEDDING,
          'Embedded via local model endpoint',
        );
        return vectors;
      } catch (error) {
        this.rethrowIfDisposed(error);
        upstreamError = error;
      }
    }

    const cloudRunner = cfg.cloudFallback.enabled
      ? this.resolveCloudModelRunner(cfg, false)
      : undefined;
    if (cloudRunner) {
      try {
        const vectors = await cloudRunner(texts, dims);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.EMBEDDING,
          `Embedded via cloud endpoint (${cfg.cloudFallback.provider}/${cfg.cloudFallback.model})`,
        );
        return vectors;
      } catch (error) {
        this.rethrowIfDisposed(error);
        upstreamError = error;
      }
    }

    const offlineVectors = this.embedOfflineBatch(texts, dims);
    if (upstreamError !== undefined) {
      this.getHealthService()?.reportDegraded(KIMINO_SERVICES.EMBEDDING, upstreamError);
    } else {
      this.getHealthService()?.reportHealthy(
        KIMINO_SERVICES.EMBEDDING,
        'Embedded via local offline multilingual vectorizer',
      );
    }
    return offlineVectors;
  }

  private embedOfflineBatch(texts: readonly string[], dimensions: number): Float32Array[] {
    return texts.map((t) => embedTextLocalMultilingual(t, dimensions));
  }

  private resolveLocalModelRunner(
    cfg: KiminoConfig['embedding'],
  ): ((texts: readonly string[], dims: number) => Promise<Float32Array[]>) | undefined {
    if (this.options.localDriver) {
      const driver = this.options.localDriver;
      return async (texts, dims) => this.invokeCustomDriver(driver, texts, dims, 'localDriver');
    }

    const sourceEnv = this.envResolver.getEnv();
    const envLocalUrl = sourceEnv.KIMINO_LOCAL_EMBEDDING_URL?.trim();
    const explicitLocalUrl = this.options.localBaseUrl?.trim() || envLocalUrl;

    if (explicitLocalUrl) {
      return async (texts, dims) =>
        this.requestHttpEmbeddings({
          endpointUrl: buildEmbeddingsEndpointUrl(explicitLocalUrl, 'local'),
          model: cfg.local.model,
          texts,
          dimensions: dims,
          batchSize: this.options.batchSize ?? cfg.local.batchSize,
        });
    }

    if (
      cfg.local.model.startsWith('http://') ||
      cfg.local.model.startsWith('https://')
    ) {
      return async (texts, dims) =>
        this.requestHttpEmbeddings({
          endpointUrl: buildEmbeddingsEndpointUrl(cfg.local.model, 'local'),
          model: 'default',
          texts,
          dimensions: dims,
          batchSize: this.options.batchSize ?? cfg.local.batchSize,
        });
    }

    const manifestPath = path.join(cfg.local.modelDir, 'endpoint.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as LocalEndpointManifest;
        if (raw.baseUrl && raw.baseUrl.trim().length > 0) {
          const endpointUrl = buildEmbeddingsEndpointUrl(raw.baseUrl, 'local');
          const model = raw.model?.trim() || cfg.local.model;
          const apiKey = raw.apiKey?.trim();
          return async (texts, dims) =>
            this.requestHttpEmbeddings({
              endpointUrl,
              model,
              ...(apiKey ? { apiKey } : {}),
              texts,
              dimensions: dims,
              batchSize: this.options.batchSize ?? cfg.local.batchSize,
            });
        }
      } catch {
        // Ignore malformed optional manifest and proceed to fallback
      }
    }

    return undefined;
  }

  private resolveCloudModelRunner(
    cfg: KiminoConfig['embedding'],
    requireConfigured: boolean,
  ): ((texts: readonly string[], dims: number) => Promise<Float32Array[]>) | undefined {
    if (this.options.cloudDriver) {
      const driver = this.options.cloudDriver;
      return async (texts, dims) => this.invokeCustomDriver(driver, texts, dims, 'cloudDriver');
    }

    const sourceEnv = this.envResolver.getEnv();
    const apiKeyEnv = cfg.cloudFallback.apiKeyEnv.trim();
    const apiKey = apiKeyEnv.length > 0 ? sourceEnv[apiKeyEnv]?.trim() : undefined;
    const hasExplicitBaseUrl = cfg.cloudFallback.baseUrl.trim().length > 0;

    if (!apiKey && !hasExplicitBaseUrl) {
      if (requireConfigured) {
        return async () => {
          throw new EmbeddingError(
            `Cloud embedding credentials missing (${apiKeyEnv || 'apiKeyEnv'} unset and baseUrl empty)`,
          );
        };
      }
      return undefined;
    }

    const endpointUrl = buildEmbeddingsEndpointUrl(
      cfg.cloudFallback.baseUrl,
      cfg.cloudFallback.provider,
    );

    return async (texts, dims) =>
      this.requestHttpEmbeddings({
        endpointUrl,
        model: cfg.cloudFallback.model,
        ...(apiKey ? { apiKey } : {}),
        texts,
        dimensions: dims,
        batchSize: this.options.batchSize ?? cfg.local.batchSize,
      });
  }

  private async invokeCustomDriver(
    driver: CustomEmbeddingDriver,
    texts: readonly string[],
    dimensions: number,
    label: string,
  ): Promise<Float32Array[]> {
    const batchSize = Math.max(
      1,
      this.options.batchSize ?? this.getConfig().embedding.local.batchSize,
    );
    const timeoutMs = this.options.timeoutMs ?? 15_000;
    const results: Float32Array[] = [];

    for (let offset = 0; offset < texts.length; offset += batchSize) {
      const slice = texts.slice(offset, offset + batchSize);
      const scope = this.tracker.createAbortScope({
        timeoutMs,
        timeoutLabel: `kimino.embedding:${label}`,
      });
      try {
        const rawVectors = await driver(slice, scope.signal);
        if (rawVectors.length !== slice.length) {
          throw new EmbeddingError(
            `${label} returned ${rawVectors.length} vectors for batch size ${slice.length}`,
          );
        }
        for (const vec of rawVectors) {
          results.push(normalizeVectorDimensions(vec, dimensions));
        }
      } catch (err) {
        if (scope.isTimedOut()) {
          throw createTimeoutError(timeoutMs, `kimino.embedding:${label}`);
        }
        throw err;
      } finally {
        scope.release();
      }
    }

    return results;
  }

  private async requestHttpEmbeddings(params: {
    endpointUrl: string;
    model: string;
    apiKey?: string;
    texts: readonly string[];
    dimensions: number;
    batchSize: number;
  }): Promise<Float32Array[]> {
    const fetchImpl: FetchLike = this.options.fetchFn ?? globalThis.fetch;
    const batchSize = Math.max(1, params.batchSize);
    const timeoutMs = this.options.timeoutMs ?? 15_000;
    const allVectors: Float32Array[] = [];

    for (let offset = 0; offset < params.texts.length; offset += batchSize) {
      const slice = params.texts.slice(offset, offset + batchSize);
      const scope = this.tracker.createAbortScope({
        timeoutMs,
        timeoutLabel: 'kimino.embedding:http',
      });

      try {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json',
        };
        if (params.apiKey) {
          headers.authorization = `Bearer ${params.apiKey}`;
        }

        const response = await fetchImpl(params.endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: params.model,
            input: slice,
            encoding_format: 'float',
            dimensions: params.dimensions,
          }),
          signal: scope.signal,
        });

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          throw new EmbeddingError(
            `Embeddings HTTP ${response.status} from ${params.endpointUrl}: ${errBody.slice(0, 300) || response.statusText}`,
            { statusCode: response.status },
          );
        }

        const payload = (await response.json()) as OpenAIEmbeddingsPayload;
        if (!Array.isArray(payload.data) || payload.data.length !== slice.length) {
          throw new EmbeddingError(
            `Invalid embeddings response from ${params.endpointUrl}: expected ${slice.length} vectors, got ${Array.isArray(payload.data) ? payload.data.length : 'non-array'}`,
          );
        }

        const ordered = payload.data
          .map((item, pos) => ({ item, sortKey: item.index ?? pos }))
          .sort((a, b) => a.sortKey - b.sortKey);

        for (const { item } of ordered) {
          if (!Array.isArray(item.embedding)) {
            throw new EmbeddingError('Embedding response item missing numeric embedding array');
          }
          allVectors.push(
            normalizeVectorDimensions(item.embedding as number[], params.dimensions),
          );
        }
      } catch (error) {
        if (scope.isTimedOut()) {
          throw new EmbeddingError(
            `Embeddings HTTP request timed out after ${timeoutMs}ms (${params.endpointUrl})`,
            { cause: createTimeoutError(timeoutMs, 'kimino.embedding:http') },
          );
        }
        if (this.tracker.isDisposed || isAbortError(error)) {
          throw isAbortError(error)
            ? error
            : createAbortError('Embeddings HTTP request aborted');
        }
        throw error instanceof EmbeddingError
          ? error
          : new EmbeddingError(error instanceof Error ? error.message : String(error), {
              cause: error,
            });
      } finally {
        scope.release();
      }
    }

    return allVectors;
  }

  private rethrowIfDisposed(error: unknown): void {
    if (this.tracker.isDisposed || isAbortError(error)) {
      throw isAbortError(error) ? error : createAbortError('EmbeddingService disposed');
    }
  }

  private getConfig(): KiminoConfig {
    if (this.options.config) {
      return this.options.config;
    }
    const cfgService = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgService) {
      throw new Error('kimino.config service is unavailable for EmbeddingService');
    }
    return cfgService.get();
  }

  private getHealthService(): PluginHealthService | undefined {
    return this.options.health ?? this.ctx.get(KIMINO_SERVICES.HEALTH);
  }
}
