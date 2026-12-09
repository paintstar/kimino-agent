import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
  type KiminoConfig,
} from '@kimino/core';
import {
  AttentionGateServiceImpl,
  type AttentionGateOptions,
} from './attention-gate.js';
import {
  ButlerLoopService,
  KIMINO_BUTLER_SERVICE,
  type ButlerLoopOptions,
} from './butler-loop.js';
import {
  KIMINO_PROACTIVE_SERVICE,
  ProactiveEngine,
  type ProactiveEngineOptions,
} from './proactive-engine.js';
import {
  SoulServiceImpl,
  type SoulServiceOptions,
} from './soul-service.js';

declare module 'cordis' {
  interface Context {
    [KIMINO_BUTLER_SERVICE]: ButlerLoopService;
    [KIMINO_PROACTIVE_SERVICE]: ProactiveEngine;
  }
}

export const PACKAGE_NAME = '@kimino/soul' as const;
export const name = 'soul' as const;
export const inject = [
  KIMINO_SERVICES.CONFIG,
  KIMINO_SERVICES.HEALTH,
  KIMINO_SERVICES.APPROVAL,
] as const;

export interface SoulPluginOptions {
  config?: KiminoConfig;
  homeDir?: string;
  soulTemplatesDir?: string;
  now?: () => Date;
  soul?: Omit<SoulServiceOptions, 'config' | 'homeDir' | 'soulTemplatesDir' | 'now'>;
  attention?: Omit<AttentionGateOptions, 'config' | 'homeDir' | 'now'>;
  butler?: Omit<ButlerLoopOptions, 'now'>;
  proactive?: Omit<ProactiveEngineOptions, 'config' | 'now'>;
}

export function apply(ctx: Context, options: SoulPluginOptions = {}): void {
  const sharedBase = {
    ...(options.config ? { config: options.config } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  new SoulServiceImpl(ctx, {
    ...sharedBase,
    ...(options.soulTemplatesDir ? { soulTemplatesDir: options.soulTemplatesDir } : {}),
    ...options.soul,
  });

  new AttentionGateServiceImpl(ctx, {
    ...sharedBase,
    ...options.attention,
  });

  new ButlerLoopService(ctx, {
    ...(options.now ? { now: options.now } : {}),
    ...options.butler,
  });

  new ProactiveEngine(ctx, {
    ...(options.config ? { config: options.config } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...options.proactive,
  });
}

/**
 * Standard `Cordis` plugin registering:
 * - `kimino.soul` (`SoulServiceImpl`)
 * - `kimino.attention` (`AttentionGateServiceImpl`)
 * - `kimino.butler` (`ButlerLoopService`)
 * - `kimino.proactive` (`ProactiveEngine`)
 */
export const SoulPlugin = defineComponent({
  name,
  inject,
  apply,
});

export default SoulPlugin;

export * from './utils.js';
export * from './diff.js';
export * from './soul-service.js';
export * from './context-assembler.js';
export * from './attention-gate.js';
export * from './butler-tools.js';
export * from './butler-loop.js';
export * from './proactive-engine.js';
