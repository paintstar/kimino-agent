import {
  KIMINO_SERVICES,
  defineComponent,
  type Context,
  type EmbeddingService,
  type KiminoConfig,
} from '@kimino/core';
import { LocalKnowledgeService } from './knowledge-service.js';
import { LocalMemoryService } from './memory-service.js';
import { KIMINO_STORAGE_SERVICE, SqliteStore } from './sqlite-store.js';
import { LocalTodoService } from './todo-service.js';
import { initializeVault } from './vault-init.js';

export interface LocalStoragePluginOptions {
  /** Optional explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Optional custom Vault soul seed templates directory. */
  soulTemplatesDir?: string;
  /** Optional explicit `EmbeddingService` override (defaults to dynamic `ctx.get('kimino.embedding')`). */
  embeddingService?: EmbeddingService;
  /** Enable `chokidar` reactive watcher on Vault Markdown folders (default: `true`). */
  watch?: boolean;
  /** Debounce interval in milliseconds for `chokidar` file events (default: `60`). */
  debounceMs?: number;
  /** Maximum characters per Markdown chunk (default: `1200`). */
  maxChunkChars?: number;
  /** Run incremental Vault scan on plugin startup (default: `true`). */
  reindexOnStart?: boolean;
  /** Render initial `views/TODO.md` dashboard on startup (default: `true`). */
  renderTodoViewOnStart?: boolean;
  /** Custom HTTP `fetch` implementation for `KnowledgeService.clipUrl`. */
  fetchFn?: typeof globalThis.fetch;
  /** Custom clock supplier for deterministic tests. */
  now?: () => Date;
}

export const PLUGIN_NAME = 'storage-local' as const;
export const inject = [KIMINO_SERVICES.CONFIG] as const;

/**
 * `LocalStoragePlugin` — `Cordis` plugin wiring:
 * - Vault & customizable soul seed initialization (strictly preserving existing `SOUL.md`)
 * - `kimino.storage` (`SqliteStore` / `LocalDatabase`: WAL + FTS5 + `sqlite-vec`)
 * - `kimino.approval` SQLite persistence binding (`approval_tickets`)
 * - `kimino.knowledge` (`LocalKnowledgeService`: incremental chunker, `chokidar`, web clipper, RRF search)
 * - `kimino.memory` (`LocalMemoryService`: 3-tier core/daily/archival memory)
 * - `kimino.todo` (`LocalTodoService`: task state machine + `views/TODO.md` exporter)
 *
 * 100% of file watchers, debounce timers, persistence hooks, and SQLite handles are bound to `Cordis`
 * fiber effects and deterministically released on plugin unload.
 */
export const LocalStoragePlugin = defineComponent({
  name: PLUGIN_NAME,
  inject,
  async apply(ctx: Context, options?: LocalStoragePluginOptions): Promise<void> {
    const config = options?.config ?? ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    if (!config) {
      throw new Error(
        'LocalStoragePlugin requires `kimino.config` on Context or explicit `options.config`',
      );
    }

    initializeVault({
      vaultDir: config.paths.vaultDir,
      runtimePaths: config.paths,
      soulTemplatesDir: options?.soulTemplatesDir,
    });

    const initialEmbedding = options?.embeddingService ?? ctx.get(KIMINO_SERVICES.EMBEDDING);
    const initialDimensions = initialEmbedding?.dimensions ?? config.embedding.dimensions;

    const store = new SqliteStore({
      dbPath: config.paths.dbPath,
      embeddingDimensions: initialDimensions,
    });

    // Registered first -> runs LAST in Cordis LIFO teardown after watcher, persistence hook & index queue drain
    ctx.effect(() => {
      return () => {
        store.close();
      };
    }, 'storage-local:sqlite-connection');

    // Attach SQLite-backed ApprovalTicket persistence and ensure unbinding runs BEFORE store.close()
    const approvalAdapter = store.createApprovalPersistenceAdapter();
    let attachedApprovalSvc = ctx.get(KIMINO_SERVICES.APPROVAL);
    let detachApprovalPersistence = attachedApprovalSvc?.attachPersistence(approvalAdapter);

    ctx.effect(() => {
      return () => {
        detachApprovalPersistence?.();
        detachApprovalPersistence = undefined;
        attachedApprovalSvc = undefined;
      };
    }, 'storage-local:approval-persistence');

    ctx.inject([KIMINO_SERVICES.APPROVAL], (innerCtx) => {
      const nextApprovalSvc = innerCtx.get(KIMINO_SERVICES.APPROVAL);
      if (nextApprovalSvc && nextApprovalSvc !== attachedApprovalSvc && store.isOpen) {
        detachApprovalPersistence?.();
        attachedApprovalSvc = nextApprovalSvc;
        detachApprovalPersistence = nextApprovalSvc.attachPersistence(approvalAdapter);
      }
      innerCtx.effect(() => {
        return () => {
          if (attachedApprovalSvc === nextApprovalSvc) {
            detachApprovalPersistence?.();
            detachApprovalPersistence = undefined;
            attachedApprovalSvc = undefined;
          }
        };
      }, 'storage-local:approval-persistence-inject');
    });

    const knowledgeService = new LocalKnowledgeService({
      vaultDir: config.paths.vaultDir,
      store,
      ctx,
      embeddingService: options?.embeddingService,
      debounceMs: options?.debounceMs,
      maxChunkChars: options?.maxChunkChars,
      fetchFn: options?.fetchFn,
      now: options?.now,
    });

    // Registered second -> runs FIRST in Cordis LIFO teardown (stops watcher, clears timers, drains queue)
    ctx.effect(() => {
      return async () => {
        await knowledgeService.dispose();
      };
    }, 'storage-local:knowledge-watcher');

    const memoryService = new LocalMemoryService({
      vaultDir: config.paths.vaultDir,
      knowledgeService,
      store,
      timezone: config.timezone,
      now: options?.now,
    });

    const todoService = new LocalTodoService({
      vaultDir: config.paths.vaultDir,
      store,
      soulDisplayName: config.soul.displayName,
      now: options?.now,
    });

    ctx.provide(KIMINO_STORAGE_SERVICE, store);
    ctx.provide(KIMINO_SERVICES.KNOWLEDGE, knowledgeService);
    ctx.provide(KIMINO_SERVICES.MEMORY, memoryService);
    ctx.provide(KIMINO_SERVICES.TODO, todoService);

    const hadEmbeddingAtStartup = Boolean(initialEmbedding);

    if (options?.reindexOnStart !== false) {
      await knowledgeService.reindexAll();
    }

    if (options?.renderTodoViewOnStart !== false) {
      await todoService.exportMarkdownView();
    }

    if (options?.watch !== false) {
      await knowledgeService.startWatcher();
    }

    // If `kimino.embedding` was not mounted yet at startup (or hot-swaps later),
    // automatically backfill missing vectors into `chunks_vec` once it becomes available.
    if (!options?.embeddingService) {
      let skipInitialCallback = hadEmbeddingAtStartup;
      ctx.inject([KIMINO_SERVICES.EMBEDDING], () => {
        if (skipInitialCallback) {
          skipInitialCallback = false;
          return;
        }
        void knowledgeService.reindexAll().catch((err) => {
          ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('storage-local:vector-backfill', err);
        });
      });
    }
  },
});
