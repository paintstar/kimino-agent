import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { KIMINO_SERVICES, type Context } from '@kimino/core';

/**
 * Live `.env` + `process.env` / `options.env` resolver for `@kimino/ai` services.
 *
 * Ensures that when API keys or gateway variables are saved via WebUI (`PUT /api/secrets` ->
 * atomic `.env` update + `configService.reload()`) or reloaded from disk, `LLMRouterService`,
 * `EmbeddingService`, and `SpeechService` immediately read the updated secrets on the next call
 * without restarting the daemon or mutating unrelated host environment state.
 */
export class LiveAiEnvResolver {
  private readonly ctx: Context;
  private readonly explicitEnv?: Record<string, string | undefined>;
  private cachedEnvFile?: {
    path: string;
    parsed: Record<string, string | undefined>;
  };

  constructor(ctx: Context, explicitEnv?: Record<string, string | undefined>) {
    this.ctx = ctx;
    this.explicitEnv = explicitEnv;

    ctx.effect(() => {
      const disposeReload = ctx.on('kimino/config-reloaded', () => {
        this.cachedEnvFile = undefined;
      });
      return () => {
        disposeReload();
        this.cachedEnvFile = undefined;
      };
    }, 'kimino.ai:env-reload');
  }

  getEnv(): Record<string, string | undefined> {
    const fileEnv = this.readAssociatedEnvFile();
    const baseEnv = this.explicitEnv ?? process.env;
    if (!fileEnv) {
      return baseEnv;
    }

    const merged: Record<string, string | undefined> = { ...fileEnv };
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
    return merged;
  }

  private readAssociatedEnvFile(): Record<string, string | undefined> | undefined {
    const envPath = this.ctx.get(KIMINO_SERVICES.CONFIG)?.getEnvPath();
    if (!envPath) {
      return undefined;
    }
    if (this.cachedEnvFile && this.cachedEnvFile.path === envPath) {
      return this.cachedEnvFile.parsed;
    }
    if (!fs.existsSync(envPath)) {
      return undefined;
    }
    try {
      const parsed = parseEnv(fs.readFileSync(envPath, 'utf8'));
      this.cachedEnvFile = { path: envPath, parsed };
      return parsed;
    } catch {
      return undefined;
    }
  }
}
