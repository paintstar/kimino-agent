import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
} from '@kimino/core';
import {
  EmbeddingServiceImpl,
  type EmbeddingServiceOptions,
  type FetchLike,
} from './embedding-service.js';
import {
  ResourceTracker,
  type ExecFileRunner,
} from './lifecycle.js';
import {
  LLMRouterServiceImpl,
  type LLMRouterServiceOptions,
} from './llm-router.js';
import {
  SpeechServiceImpl,
  type SpeechServiceOptions,
} from './speech-service.js';

export const PACKAGE_NAME = '@kimino/ai' as const;
export const name = 'ai';
export const inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH] as const;

export interface AiPluginOptions {
  /** Shared environment dictionary override for API key resolution across all AI services. */
  env?: Record<string, string | undefined>;
  /** Shared custom `fetch` implementation for `EmbeddingService` & `SpeechService`. */
  fetchFn?: FetchLike;
  /** Shared custom `execFile` runner for `SpeechService` (`ffmpeg` / `whisper-cli`). */
  execFileFn?: ExecFileRunner;
  /** Per-service configuration overrides for `kimino.llm`. */
  llm?: Omit<LLMRouterServiceOptions, 'tracker'>;
  /** Per-service configuration overrides for `kimino.embedding`. */
  embedding?: Omit<EmbeddingServiceOptions, 'tracker'>;
  /** Per-service configuration overrides for `kimino.speech`. */
  speech?: Omit<SpeechServiceOptions, 'tracker'>;
  /** Optional external `ResourceTracker` for lifecycle inspection in tests. */
  tracker?: ResourceTracker;
}

export function apply(ctx: Context, options: AiPluginOptions = {}): void {
  const tracker = options.tracker ?? new ResourceTracker();

  new LLMRouterServiceImpl(ctx, {
    ...(options.env ? { env: options.env } : {}),
    ...options.llm,
    tracker,
  });

  new EmbeddingServiceImpl(ctx, {
    ...(options.env ? { env: options.env } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...options.embedding,
    tracker,
  });

  new SpeechServiceImpl(ctx, {
    ...(options.env ? { env: options.env } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.execFileFn ? { execFileFn: options.execFileFn } : {}),
    ...options.speech,
    tracker,
  });

  ctx.effect(() => {
    return () => {
      tracker.dispose();
    };
  }, 'kimino.ai:dispose');
}

/**
 * Standard `Cordis` plugin registering `kimino.llm`, `kimino.embedding`, and `kimino.speech`
 * with deterministic teardown of all active `AbortController`s, timers, and child processes.
 */
export const AiPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default AiPlugin;

export * from './env-resolver.js';
export * from './lifecycle.js';
export * from './llm-router.js';
export * from './embedding-service.js';
export * from './speech-service.js';
