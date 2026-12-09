import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KIMINO_SERVICES, KiminoHost } from '@kimino/core';
import {
  AiPlugin,
  ResourceTracker,
  createAbortError,
  isAbortError,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

function countActiveChildProcesses(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'ChildProcess').length;
}

describe('AiPlugin Cordis Lifecycle & Zero-Leak Teardown', () => {
  it('aborts in-flight LLM streams, HTTP embedding timers, and spawned child processes on unload with zero handle leaks', async () => {
    const baselineTimers = countActiveTimers();
    const baselineProcesses = countActiveChildProcesses();

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-ai-lifecycle-'));
    const dummyAudioFile = path.join(tempDir, 'hanging-input.ogg');
    await fs.promises.writeFile(dummyAudioFile, 'OggS-test');

    // Create a tiny executable Node script simulating a slow `ffmpeg` subprocess so we verify
    // real OS ChildProcess termination when `AiPlugin` is unloaded mid-transcode.
    const slowBinPath = path.join(tempDir, 'slow-ffmpeg-mock.mjs');
    await fs.promises.writeFile(
      slowBinPath,
      '#!/usr/bin/env node\nsetTimeout(() => {}, 30000);\n',
      { mode: 0o755 },
    );

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          embedding: {
            mode: 'cloud_only',
            dimensions: 16,
            cloudFallback: {
              enabled: true,
              provider: 'openai',
              model: 'text-embedding-3-small',
              apiKeyEnv: 'OPENAI_API_KEY',
              baseUrl: 'https://emb.example.com/v1',
            },
          },
          speech: {
            mode: 'local_only',
            ffmpegBin: slowBinPath,
          },
        },
        env: {},
      },
      approvalOptions: { cleanupIntervalMs: 60_000 },
    });

    try {
      await host.start();
      const postHostStartTimers = countActiveTimers();

      const tracker = new ResourceTracker();

      let llmStreamStarted!: () => void;
      const llmStartedPromise = new Promise<void>((resolve) => {
        llmStreamStarted = resolve;
      });

      let embFetchStarted!: () => void;
      const embStartedPromise = new Promise<void>((resolve) => {
        embFetchStarted = resolve;
      });

      const handle = await host.registerPlugin(AiPlugin, {
        env: { OPENAI_API_KEY: 'sk-lifecycle' },
        tracker,
        llm: {
          transport: {
            async *stream(call) {
              llmStreamStarted();
              yield { type: 'text_delta', delta: 'partial...' };
              await new Promise<void>((_resolve, reject) => {
                call.signal.addEventListener(
                  'abort',
                  () => reject(createAbortError('LLM transport aborted on dispose')),
                  { once: true },
                );
              });
            },
          },
        },
        fetchFn: async (_url, init) => {
          embFetchStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(createAbortError('Embedding fetch aborted on dispose')),
              { once: true },
            );
          });
        },
        speech: {
          tempDir,
          timeoutMs: 45_000,
        },
      });

      expect(handle).not.toBeNull();
      expect(host.ctx.get(KIMINO_SERVICES.LLM)).toBeDefined();
      expect(host.ctx.get(KIMINO_SERVICES.EMBEDDING)).toBeDefined();
      expect(host.ctx.get(KIMINO_SERVICES.SPEECH)).toBeDefined();
      expect(host.health.getHealth('ai')?.state).toBe('healthy');

      const llm = host.ctx.get(KIMINO_SERVICES.LLM)!;
      const embedding = host.ctx.get(KIMINO_SERVICES.EMBEDDING)!;
      const speech = host.ctx.get(KIMINO_SERVICES.SPEECH)!;

      // Launch 3 concurrent in-flight operations across all 3 AI services
      const inFlightLlm = llm.generate({
        slot: 'chat',
        messages: [{ role: 'user', content: 'long running stream' }],
      });
      const inFlightEmbedding = embedding.embed('long running http embedding');
      const inFlightSpeech = speech.transcribeFile(dummyAudioFile);

      await Promise.all([llmStartedPromise, embStartedPromise]);
      // Wait briefly until the child process is spawned and registered in tracker
      while (tracker.activeProcessCount === 0) {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(tracker.activeControllerCount).toBeGreaterThanOrEqual(3);
      expect(tracker.activeTimerCount).toBeGreaterThanOrEqual(2);
      expect(tracker.activeProcessCount).toBe(1);

      // Unload AiPlugin while all 3 operations are still running!
      const unloaded = await host.unloadPlugin('ai');
      expect(unloaded).toBe(true);

      const results = await Promise.allSettled([
        inFlightLlm,
        inFlightEmbedding,
        inFlightSpeech,
      ]);

      for (const settled of results) {
        expect(settled.status).toBe('rejected');
        if (settled.status === 'rejected') {
          expect(isAbortError(settled.reason)).toBe(true);
        }
      }

      expect(tracker.isDisposed).toBe(true);
      expect(tracker.activeControllerCount).toBe(0);
      expect(tracker.activeTimerCount).toBe(0);
      expect(tracker.activeProcessCount).toBe(0);

      expect(host.ctx.get(KIMINO_SERVICES.LLM)).toBeUndefined();
      expect(host.ctx.get(KIMINO_SERVICES.EMBEDDING)).toBeUndefined();
      expect(host.ctx.get(KIMINO_SERVICES.SPEECH)).toBeUndefined();
      expect(host.health.getHealth('ai')?.state).toBe('stopped');

      // Verify zero leaked timers or child processes relative to post-host-start
      await new Promise((r) => setTimeout(r, 20));
      expect(countActiveTimers()).toBeLessThanOrEqual(postHostStartTimers);
      expect(countActiveChildProcesses()).toBeLessThanOrEqual(baselineProcesses);

      // Verify hot-reloading AiPlugin restores all 3 services cleanly
      const reloadedTracker = new ResourceTracker();
      await host.registerPlugin(AiPlugin, {
        tracker: reloadedTracker,
      });
      expect(host.ctx.get(KIMINO_SERVICES.LLM)).toBeDefined();
      expect(host.ctx.get(KIMINO_SERVICES.EMBEDDING)).toBeDefined();
      expect(host.ctx.get(KIMINO_SERVICES.SPEECH)).toBeDefined();

      await host.stop();
      expect(reloadedTracker.isDisposed).toBe(true);
      expect(countActiveTimers()).toBeLessThanOrEqual(baselineTimers);
      expect(countActiveChildProcesses()).toBeLessThanOrEqual(baselineProcesses);
    } finally {
      await host.stop().catch(() => undefined);
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
