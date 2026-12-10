import type { Context } from '@kimino/core';
import {
  LocalStoragePlugin,
  PLUGIN_NAME,
  inject,
  type LocalStoragePluginOptions,
} from './plugin.js';

export const PACKAGE_NAME = '@kimino/storage-local' as const;
export const name = PLUGIN_NAME;
export { inject };

export async function apply(
  ctx: Context,
  options?: LocalStoragePluginOptions,
): Promise<void> {
  await LocalStoragePlugin.apply(ctx, options);
}

export {
  VAULT_SUBDIRS,
  INDEXED_VAULT_SUBDIRS,
  SOUL_SEED_FILES,
  resolveDefaultSoulTemplatesDir,
  initializeVault,
  type VaultSubdir,
  type IndexedVaultSubdir,
  type SoulSeedFileName,
  type InitializeVaultOptions,
  type VaultInitResult,
} from './vault-init.js';

export {
  KIMINO_STORAGE_SERVICE,
  SCHEMA_VERSION,
  DEFAULT_EMBEDDING_DIMENSIONS,
  SqliteStore,
  LocalDatabase,
  createSqliteApprovalPersistenceAdapter,
  float32ToVecBuffer,
  toVecRowId,
  type SqliteStoreOptions,
  type VaultDocumentRow,
  type ChunkRow,
  type TaskRow,
  type MailMessageRow,
  type CalendarEventRow,
  type AcgEventRow,
  type BillingSubscriptionRow,
  type WorkerTaskRow,
  type ApprovalTicketRow,
} from './sqlite-store.js';

export {
  computeSha256,
  normalizeTags,
  parseMarkdownDocument,
  formatMarkdownWithFrontmatter,
  chunkMarkdownDocument,
  segmentTextForFts,
  buildFtsMatchQuery,
  type ParsedMarkdownDocument,
  type MarkdownChunk,
  type ChunkMarkdownOptions,
} from './markdown-chunker.js';

export {
  buildClipFileName,
  extractArticleFromHtml,
  type ExtractArticleInput,
  type ExtractedWebArticle,
} from './web-clipper.js';

export {
  LocalKnowledgeService,
  type ClipHtmlOptions,
  type ExtendedClipUrlOptions,
  type LocalKnowledgeSearchHit,
  type LocalKnowledgeServiceOptions,
} from './knowledge-service.js';

export {
  LocalMemoryService,
  type SoulDocumentsSnapshot,
  type LocalCoreContextSnapshot,
  type LocalMemoryServiceOptions,
} from './memory-service.js';

export {
  LocalTodoService,
  computeNextRecurrenceIso,
  type LocalTodoServiceOptions,
} from './todo-service.js';

export {
  LocalStoragePlugin,
  PLUGIN_NAME,
  type LocalStoragePluginOptions,
} from './plugin.js';

export default LocalStoragePlugin;
