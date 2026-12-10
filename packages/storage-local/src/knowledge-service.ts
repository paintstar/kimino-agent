import fs from 'node:fs';
import path from 'node:path';
import {
  KIMINO_SERVICES,
  type ClipUrlOptions,
  type Context,
  type EmbeddingService,
  type HybridSearchOptions,
  type KnowledgeDocumentMeta,
  type KnowledgeSearchHit,
  type KnowledgeService,
  type SaveNoteInput,
} from '@kimino/core';
import { watch, type FSWatcher } from 'chokidar';
import {
  buildFtsMatchQuery,
  chunkMarkdownDocument,
  formatMarkdownWithFrontmatter,
  normalizeTags,
  parseMarkdownDocument,
  segmentTextForFts,
} from './markdown-chunker.js';
import {
  float32ToVecBuffer,
  toVecRowId,
  type ChunkRow,
  type SqliteStore,
  type VaultDocumentRow,
} from './sqlite-store.js';
import { INDEXED_VAULT_SUBDIRS } from './vault-init.js';
import { buildClipFileName, extractArticleFromHtml } from './web-clipper.js';

const RRF_K = 60;
const DEFAULT_SNIPPET_MAX_CHARS = 420;
const DEFAULT_UNIT_VEC_MAX_DISTANCE = 1.15;
const QUERY_TERM_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu;

export interface ClipHtmlOptions extends ClipUrlOptions {
  sourceUrl?: string;
  clippedAt?: string;
}

export interface ExtendedClipUrlOptions extends ClipUrlOptions {
  /** Optional pre-fetched HTML payload (skips network fetch when provided). */
  html?: string;
}

export interface LocalKnowledgeSearchHit extends KnowledgeSearchHit {
  startLine: number;
  endLine: number;
  tags: string[];
  sourceUrl?: string;
}

export interface LocalKnowledgeServiceOptions {
  vaultDir: string;
  store: SqliteStore;
  ctx?: Context;
  embeddingService?: EmbeddingService;
  debounceMs?: number;
  maxChunkChars?: number;
  fetchFn?: typeof globalThis.fetch;
  now?: () => Date;
}

function toPosixRelativePath(p: string): string {
  return p.split(path.sep).join('/').replace(/^\/+/, '');
}

function escapeSqliteLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isAllowedIndexedRelativePath(posixRel: string): boolean {
  if (!posixRel.toLowerCase().endsWith('.md')) {
    return false;
  }
  const segments = posixRel.split('/');
  if (segments.length < 2) {
    return false;
  }
  if (segments.some((seg) => seg.startsWith('.') || seg === '..' || seg.length === 0)) {
    return false;
  }
  const topDir = segments[0];
  return (INDEXED_VAULT_SUBDIRS as readonly string[]).includes(topDir ?? '');
}

function buildSnippet(content: string, maxChars: number = DEFAULT_SNIPPET_MAX_CHARS): string {
  const normalized = content.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * `LocalKnowledgeService` (`kimino.knowledge`) — Markdown Vault document manager,
 * `chokidar` reactive incremental indexer (strictly excluding `views/`),
 * `Readability + Turndown` web clipper, and `FTS5 + sqlite-vec` RRF hybrid search engine.
 */
export class LocalKnowledgeService implements KnowledgeService {
  readonly vaultDir: string;
  private readonly store: SqliteStore;
  private readonly ctx?: Context;
  private readonly explicitEmbeddingService?: EmbeddingService;
  private readonly debounceMs: number;
  private readonly maxChunkChars: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly nowFn: () => Date;

  private watcher: FSWatcher | null = null;
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private serialQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: LocalKnowledgeServiceOptions) {
    this.vaultDir = path.resolve(options.vaultDir);
    this.store = options.store;
    this.ctx = options.ctx;
    this.explicitEmbeddingService = options.embeddingService;
    this.debounceMs = Math.max(10, options.debounceMs ?? 60);
    this.maxChunkChars = options.maxChunkChars ?? 1200;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.nowFn = options.now ?? (() => new Date());
  }

  get isWatching(): boolean {
    return this.watcher !== null && !this.watcher.closed && !this.disposed;
  }

  get pendingDebounceCount(): number {
    return this.debounceTimers.size;
  }

  /**
   * Waits for all currently queued or in-flight indexing operations to complete.
   */
  async waitForIdle(): Promise<void> {
    await this.serialQueue;
  }

  /**
   * Starts the `chokidar` file watcher on `soul/`, `daily/`, `inbox/`, and `knowledge/` only.
   * Never watches `views/` to prevent generated dashboard write-loops.
   */
  async startWatcher(): Promise<void> {
    if (this.disposed) {
      throw new Error('Cannot start watcher on a disposed LocalKnowledgeService');
    }
    if (this.watcher && !this.watcher.closed) {
      return;
    }

    const watchedRoots = INDEXED_VAULT_SUBDIRS.map((sub) => {
      const dir = path.join(this.vaultDir, sub);
      fs.mkdirSync(dir, { recursive: true });
      return fs.realpathSync(dir);
    });

    const watcher = watch(watchedRoots, {
      ignoreInitial: true,
      ignored: (targetPath, stats) => {
        const base = path.basename(targetPath);
        if (base.startsWith('.')) {
          return true;
        }
        const rel = this.resolveRelativeFromFsPath(targetPath);
        if (rel === 'views' || rel?.startsWith('views/')) {
          return true;
        }
        if (stats?.isFile() && !targetPath.toLowerCase().endsWith('.md')) {
          return true;
        }
        return false;
      },
    });

    const onFsEvent = (absPath: string): void => {
      if (this.disposed) {
        return;
      }
      const rel = this.tryGetIndexedRelativePath(absPath);
      if (!rel) {
        return;
      }
      this.scheduleDebouncedSync(rel);
    };

    watcher.on('add', (p) => onFsEvent(p));
    watcher.on('change', (p) => onFsEvent(p));
    watcher.on('unlink', (p) => onFsEvent(p));
    watcher.on('error', (err) => {
      this.ctx?.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('storage-local:watcher', err);
    });

    this.watcher = watcher;

    await new Promise<void>((resolve, reject) => {
      const onReady = (): void => {
        watcher.off('error', onError);
        resolve();
      };
      const onError = (err: unknown): void => {
        watcher.off('ready', onReady);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      watcher.once('ready', onReady);
      watcher.once('error', onError);
    });
  }

  /**
   * Flushes any pending debounced file events and waits for in-flight indexing to finish.
   */
  async flushPending(): Promise<void> {
    const pendingPaths = Array.from(this.debounceTimers.keys());
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    for (const rel of pendingPaths) {
      this.enqueueSyncForRelativePath(rel);
    }

    await this.serialQueue;
  }

  /**
   * Cleanly cancels all debounce timers, closes the `chokidar` watcher, and awaits
   * any in-flight indexing operation so `SqliteStore` can close safely afterwards.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    const activeWatcher = this.watcher;
    this.watcher = null;
    if (activeWatcher) {
      activeWatcher.removeAllListeners();
      await activeWatcher.close();
    }

    await this.serialQueue.catch(() => undefined);
  }

  /**
   * Clips a web page from raw HTML directly into `knowledge/` or `inbox/` as clean Markdown
   * with `title`, `source_url`, `clipped_at`, and `tags` YAML frontmatter, and indexes immediately.
   */
  async clipHtml(html: string, options: ClipHtmlOptions = {}): Promise<KnowledgeDocumentMeta> {
    const folder = options.folder ?? 'knowledge';
    if (folder !== 'knowledge' && folder !== 'inbox') {
      throw new Error(`Invalid clip folder "${String(folder)}" (expected "knowledge" or "inbox")`);
    }

    const clippedAt = options.clippedAt ?? this.nowFn().toISOString();
    const extracted = extractArticleFromHtml({
      html,
      sourceUrl: options.sourceUrl,
      customTitle: options.customTitle,
      tags: options.tags,
      clippedAt,
    });

    let fileName = buildClipFileName(extracted.title, clippedAt);
    let relativePath = `${folder}/${fileName}`;
    const absCandidate = this.resolveSafeVaultPath(relativePath);

    if (fs.existsSync(absCandidate)) {
      const existingRaw = fs.readFileSync(absCandidate, 'utf8');
      const existingParsed = parseMarkdownDocument(existingRaw, relativePath);
      if (existingParsed.sourceUrl !== extracted.sourceUrl) {
        fileName = buildClipFileName(
          extracted.title,
          clippedAt,
          extracted.sourceUrl ?? `${extracted.title}:${clippedAt}:${Math.random()}`,
        );
        relativePath = `${folder}/${fileName}`;
      }
    }

    const absTarget = this.resolveSafeVaultPath(relativePath);
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    fs.writeFileSync(absTarget, extracted.fullMarkdown, 'utf8');

    await this.indexFile(relativePath);
    const meta = this.getIndexedDocumentMeta(relativePath);
    if (meta) {
      return meta;
    }

    return {
      relativePath,
      title: extracted.title,
      tags: extracted.tags,
      sourceUrl: extracted.sourceUrl,
      summary: extracted.summary,
      updatedAt: clippedAt,
    };
  }

  /**
   * Fetches a URL (or uses `options.html` when pre-supplied), extracts readable content via
   * `@mozilla/readability` + `jsdom` + `turndown`, writes to Vault, and indexes immediately.
   */
  async clipUrl(url: string, options: ExtendedClipUrlOptions = {}): Promise<KnowledgeDocumentMeta> {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      throw new Error('clipUrl requires a non-empty URL');
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmedUrl);
    } catch {
      throw new Error(`Invalid URL passed to clipUrl: ${trimmedUrl}`);
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}" in clipUrl`);
    }

    let html = options.html;
    if (html === undefined) {
      const response = await this.fetchFn(parsedUrl.toString(), {
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'User-Agent': 'KiminoAgent-Clipper/0.1 (+local-first-vault)',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch URL ${trimmedUrl}: HTTP ${response.status}`);
      }
      html = await response.text();
    }

    return this.clipHtml(html, {
      ...options,
      sourceUrl: parsedUrl.toString(),
    });
  }

  async saveNote(input: SaveNoteInput): Promise<KnowledgeDocumentMeta> {
    const normalizedRel = this.normalizeAndValidateEditableNotePath(input.relativePath);
    const absPath = this.resolveSafeVaultPath(normalizedRel);

    const updatedAt = this.nowFn().toISOString();
    const tags = normalizeTags(input.tags ?? []);
    const frontmatter: Record<string, unknown> = {
      title: input.title.trim(),
      tags,
      ...(input.sourceUrl ? { source_url: input.sourceUrl.trim() } : {}),
      ...(input.summary ? { summary: input.summary.trim() } : {}),
      updated_at: updatedAt,
    };

    const fullMarkdown = formatMarkdownWithFrontmatter(frontmatter, input.markdownBody);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, fullMarkdown, 'utf8');

    await this.indexFile(normalizedRel);

    return (
      this.getIndexedDocumentMeta(normalizedRel) ?? {
        relativePath: normalizedRel,
        title: input.title.trim(),
        tags,
        sourceUrl: input.sourceUrl?.trim(),
        summary: input.summary?.trim(),
        updatedAt,
      }
    );
  }

  async readNote(
    relativePath: string,
  ): Promise<{ meta: KnowledgeDocumentMeta; content: string } | null> {
    const normalizedRel = this.normalizeRelativePath(relativePath);
    const absPath = this.resolveSafeVaultPath(normalizedRel);

    if (!fs.existsSync(absPath)) {
      return null;
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      return null;
    }

    const rawContent = fs.readFileSync(absPath, 'utf8');
    const parsed = parseMarkdownDocument(rawContent, normalizedRel);

    const meta: KnowledgeDocumentMeta = {
      relativePath: normalizedRel,
      title: parsed.title,
      tags: parsed.tags,
      ...(parsed.sourceUrl !== undefined ? { sourceUrl: parsed.sourceUrl } : {}),
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      updatedAt: new Date(stat.mtimeMs).toISOString(),
    };

    return { meta, content: rawContent };
  }

  /**
   * Executes Reciprocal Rank Fusion (RRF, `k = 60`) across `FTS5` BM25 keyword results
   * and `sqlite-vec` KNN vector similarity results, supporting directory & tag filtering.
   * Gracefully falls back to FTS5-only ranking when `kimino.embedding` is not mounted.
   */
  async search(
    query: string,
    options: HybridSearchOptions = {},
  ): Promise<LocalKnowledgeSearchHit[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const limit = Math.max(1, Math.min(options.limit ?? 10, 100));
    const candidateLimit = Math.max(limit * 4, 32);

    const normalizedPrefix = options.pathPrefix
      ? toPosixRelativePath(options.pathPrefix).replace(/^\.\//, '')
      : undefined;
    const filterTagsLower =
      options.tags && options.tags.length > 0
        ? new Set(normalizeTags(options.tags).map((t) => t.toLowerCase()))
        : null;

    const matchesFilters = (row: ChunkRow): boolean => {
      if (normalizedPrefix && !row.relative_path.startsWith(normalizedPrefix)) {
        return false;
      }
      if (filterTagsLower && filterTagsLower.size > 0) {
        const docTags = this.parseTagsJson(row.tags_json);
        const hit = docTags.some((tag) => filterTagsLower.has(tag.toLowerCase()));
        if (!hit) {
          return false;
        }
      }
      return true;
    };

    const chunkMap = new Map<number, ChunkRow>();
    const bm25Ranks = new Map<number, number>();
    const vectorRanks = new Map<number, number>();

    // 1. FTS5 BM25 Keyword Retrieval
    const ftsQuery = buildFtsMatchQuery(trimmedQuery);
    if (ftsQuery) {
      const ftsSql = normalizedPrefix
        ? `SELECT c.*, bm25(chunks_fts, 0.0, 0.0, 5.0, 3.0, 1.0, 2.0) AS bm25_score
           FROM chunks_fts
           JOIN chunks c ON c.rowid = chunks_fts.rowid
           WHERE chunks_fts MATCH ? AND c.relative_path LIKE ? ESCAPE '\\'
           ORDER BY bm25_score ASC
           LIMIT ?`
        : `SELECT c.*, bm25(chunks_fts, 0.0, 0.0, 5.0, 3.0, 1.0, 2.0) AS bm25_score
           FROM chunks_fts
           JOIN chunks c ON c.rowid = chunks_fts.rowid
           WHERE chunks_fts MATCH ?
           ORDER BY bm25_score ASC
           LIMIT ?`;

      const rawFtsRows = (
        normalizedPrefix
          ? this.store.db
              .prepare(ftsSql)
              .all(ftsQuery, `${escapeSqliteLike(normalizedPrefix)}%`, candidateLimit * 2)
          : this.store.db.prepare(ftsSql).all(ftsQuery, candidateLimit * 2)
      ) as Array<ChunkRow & { bm25_score: number }>;

      let rank = 0;
      for (const row of rawFtsRows) {
        if (!matchesFilters(row)) {
          continue;
        }
        rank += 1;
        chunkMap.set(row.rowid, row);
        bm25Ranks.set(row.rowid, rank);
        if (rank >= candidateLimit) {
          break;
        }
      }
    }

    // 2. sqlite-vec KNN Semantic Vector Retrieval (when kimino.embedding is active & vectors exist)
    const embeddingService = this.resolveEmbeddingService();
    if (embeddingService) {
      const vecCountRow = this.store.db
        .prepare('SELECT COUNT(*) AS total FROM chunks WHERE has_vector = 1')
        .get() as { total: number };

      if (
        vecCountRow.total > 0 &&
        embeddingService.dimensions === this.store.embeddingDimensions
      ) {
        try {
          const queryVector = await embeddingService.embed(trimmedQuery);
          if (queryVector.length === this.store.embeddingDimensions) {
            let normSq = 0;
            for (const val of queryVector) {
              normSq += val * val;
            }
            const queryNorm = Math.sqrt(normSq);
            const enforceUnitDistanceCutoff = queryNorm >= 0.9 && queryNorm <= 1.1;

            const k = Math.min(vecCountRow.total, Math.max(candidateLimit * 3, 64));
            const vecHits = this.store.db
              .prepare(
                `SELECT rowid, distance
                 FROM chunks_vec
                 WHERE embedding MATCH ? AND k = ?
                 ORDER BY distance ASC`,
              )
              .all(float32ToVecBuffer(queryVector), k) as Array<{
              rowid: number | bigint;
              distance: number;
            }>;

            const selectChunkByRowId = this.store.db.prepare(
              'SELECT * FROM chunks WHERE rowid = ?',
            );

            let vRank = 0;
            for (const vecHit of vecHits) {
              if (enforceUnitDistanceCutoff && vecHit.distance > DEFAULT_UNIT_VEC_MAX_DISTANCE) {
                continue;
              }
              const numericRowId = Number(vecHit.rowid);
              const chunkRow =
                chunkMap.get(numericRowId) ??
                (selectChunkByRowId.get(numericRowId) as ChunkRow | undefined);
              if (!chunkRow || !matchesFilters(chunkRow)) {
                continue;
              }
              vRank += 1;
              chunkMap.set(numericRowId, chunkRow);
              vectorRanks.set(numericRowId, vRank);
              if (vRank >= candidateLimit) {
                break;
              }
            }
          }
        } catch (error) {
          this.ctx
            ?.get(KIMINO_SERVICES.HEALTH)
            ?.reportDegraded('storage-local:vector-search', error);
        }
      }
    }

    // 3. Reciprocal Rank Fusion (RRF) with exact query-term coverage boost
    const rawQueryTerms = (trimmedQuery.match(QUERY_TERM_RUN_PATTERN) ?? []).map((t) =>
      t.toLowerCase(),
    );
    const fusedHits: LocalKnowledgeSearchHit[] = [];
    for (const [rowid, row] of chunkMap.entries()) {
      const bm25Rank = bm25Ranks.get(rowid);
      const vectorRank = vectorRanks.get(rowid);

      const bm25Contribution = bm25Rank !== undefined ? 1 / (RRF_K + bm25Rank) : 0;
      const vecContribution = vectorRank !== undefined ? 1 / (RRF_K + vectorRank) : 0;

      let exactCoverageBonus = 0;
      if (rawQueryTerms.length > 0) {
        const haystack = `${row.title}\n${row.heading ?? ''}\n${row.content}`.toLowerCase();
        let matchedCount = 0;
        for (const term of rawQueryTerms) {
          if (haystack.includes(term)) {
            matchedCount += 1;
          }
        }
        if (matchedCount > 0) {
          const coverageRatio = matchedCount / rawQueryTerms.length;
          exactCoverageBonus = (coverageRatio * 0.5) / (RRF_K + (bm25Rank ?? 1));
        }
      }

      const rrfScore = bm25Contribution + vecContribution + exactCoverageBonus;

      const tags = this.parseTagsJson(row.tags_json);
      fusedHits.push({
        chunkId: row.chunk_id,
        relativePath: row.relative_path,
        title: row.title,
        ...(row.heading ? { heading: row.heading } : {}),
        snippet: buildSnippet(row.content),
        rrfScore,
        ...(bm25Rank !== undefined ? { bm25Rank } : {}),
        ...(vectorRank !== undefined ? { vectorRank } : {}),
        startLine: row.start_line,
        endLine: row.end_line,
        tags,
        ...(row.source_url ? { sourceUrl: row.source_url } : {}),
      });
    }

    fusedHits.sort((a, b) => {
      if (b.rrfScore !== a.rrfScore) {
        return b.rrfScore - a.rrfScore;
      }
      const bestA = Math.min(a.bm25Rank ?? Infinity, a.vectorRank ?? Infinity);
      const bestB = Math.min(b.bm25Rank ?? Infinity, b.vectorRank ?? Infinity);
      if (bestA !== bestB) {
        return bestA - bestB;
      }
      return a.chunkId.localeCompare(b.chunkId);
    });

    return fusedHits.slice(0, limit);
  }

  /**
   * Incrementally scans all `.md` files under `soul/`, `daily/`, `inbox/`, and `knowledge/`,
   * prunes deleted files from SQLite, and skips unchanged files via SHA-256 content hashes.
   */
  async reindexAll(): Promise<{ indexedFiles: number; indexedChunks: number }> {
    return this.enqueueTask(async () => {
      if (!this.store.isOpen) {
        return { indexedFiles: 0, indexedChunks: 0 };
      }

      const embeddingService = this.resolveEmbeddingService();
      if (embeddingService) {
        this.store.ensureVectorDimensions(embeddingService.dimensions);
      }

      const discoveredRelativePaths = this.scanVaultMarkdownFiles();
      const discoveredSet = new Set(discoveredRelativePaths);

      // Remove index rows for files that no longer exist on disk (or were invalidly indexed)
      const indexedDocs = this.store.db
        .prepare('SELECT relative_path FROM vault_documents')
        .all() as Array<{ relative_path: string }>;

      for (const row of indexedDocs) {
        if (!discoveredSet.has(row.relative_path)) {
          this.removeIndexedFileSync(row.relative_path);
        }
      }

      for (const relPath of discoveredRelativePaths) {
        await this.indexFileInternal(relPath);
      }

      const fileCountRow = this.store.db
        .prepare('SELECT COUNT(*) AS count FROM vault_documents')
        .get() as { count: number };
      const chunkCountRow = this.store.db
        .prepare('SELECT COUNT(*) AS count FROM chunks')
        .get() as { count: number };

      return {
        indexedFiles: fileCountRow.count,
        indexedChunks: chunkCountRow.count,
      };
    });
  }

  /**
   * Incrementally indexes or updates a single Vault `.md` file by relative path.
   */
  async indexFile(relativePath: string): Promise<boolean> {
    const normalizedRel = this.normalizeRelativePath(relativePath);
    if (!isAllowedIndexedRelativePath(normalizedRel)) {
      return false;
    }

    return this.enqueueTask(async () => {
      if (!this.store.isOpen) {
        return false;
      }
      return this.indexFileInternal(normalizedRel);
    });
  }

  /**
   * Removes a deleted Vault `.md` file from `vault_documents`, `chunks`, `chunks_fts`, and `chunks_vec`.
   */
  async removeIndexedFile(relativePath: string): Promise<void> {
    const normalizedRel = this.normalizeRelativePath(relativePath);
    return this.enqueueTask(async () => {
      if (!this.store.isOpen) {
        return;
      }
      this.removeIndexedFileSync(normalizedRel);
    });
  }

  private scheduleDebouncedSync(relativePath: string): void {
    const existing = this.debounceTimers.get(relativePath);
    if (existing) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(relativePath);
      if (this.disposed || !this.store.isOpen) {
        return;
      }
      this.enqueueSyncForRelativePath(relativePath);
    }, this.debounceMs);

    this.debounceTimers.set(relativePath, timer);
  }

  private enqueueSyncForRelativePath(relativePath: string): void {
    void this.enqueueTask(async () => {
      if (this.disposed || !this.store.isOpen) {
        return;
      }
      const absPath = this.resolveSafeVaultPath(relativePath);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        await this.indexFileInternal(relativePath);
      } else {
        this.removeIndexedFileSync(relativePath);
      }
    }).catch((err) => {
      this.ctx?.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('storage-local:indexer', err);
    });
  }

  private enqueueTask<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialQueue.then(fn, fn);
    this.serialQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private resolveEmbeddingService(): EmbeddingService | undefined {
    if (this.explicitEmbeddingService) {
      return this.explicitEmbeddingService;
    }
    return this.ctx?.get(KIMINO_SERVICES.EMBEDDING);
  }

  private async indexFileInternal(relativePath: string): Promise<boolean> {
    if (!isAllowedIndexedRelativePath(relativePath)) {
      return false;
    }

    const absPath = this.resolveSafeVaultPath(relativePath);
    if (!fs.existsSync(absPath)) {
      this.removeIndexedFileSync(relativePath);
      return false;
    }

    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      return false;
    }

    const rawContent = fs.readFileSync(absPath, 'utf8');
    const { document, chunks } = chunkMarkdownDocument(rawContent, relativePath, {
      maxChunkChars: this.maxChunkChars,
    });

    const embeddingService = this.resolveEmbeddingService();
    if (embeddingService) {
      this.store.ensureVectorDimensions(embeddingService.dimensions);
    }

    const existingDoc = this.store.db
      .prepare('SELECT * FROM vault_documents WHERE relative_path = ?')
      .get(relativePath) as VaultDocumentRow | undefined;

    // Fast SHA-256 skip: file unchanged and vector state already matches current embedding availability
    if (existingDoc && existingDoc.file_hash === document.fileHash) {
      if (!embeddingService) {
        return false;
      }
      if (existingDoc.embedded_dimensions === embeddingService.dimensions) {
        return false;
      }
    }

    // Collect cached vectors for unchanged chunk contentHashes so single-section edits don't re-embed unchanged chunks
    const cachedVectorByHash = new Map<string, Buffer>();
    if (embeddingService && embeddingService.dimensions === this.store.embeddingDimensions) {
      const lookupCachedChunk = this.store.db.prepare(
        'SELECT rowid FROM chunks WHERE content_hash = ? AND has_vector = 1 LIMIT 1',
      );
      const lookupVecBlob = this.store.db.prepare(
        'SELECT embedding FROM chunks_vec WHERE rowid = ?',
      );

      for (const chunk of chunks) {
        if (cachedVectorByHash.has(chunk.contentHash)) {
          continue;
        }
        const match = lookupCachedChunk.get(chunk.contentHash) as { rowid: number } | undefined;
        if (match) {
          const vecRow = lookupVecBlob.get(toVecRowId(match.rowid)) as
            | { embedding: Buffer }
            | undefined;
          if (
            vecRow?.embedding &&
            vecRow.embedding.byteLength === embeddingService.dimensions * 4
          ) {
            cachedVectorByHash.set(chunk.contentHash, Buffer.from(vecRow.embedding));
          }
        }
      }

      const hashesToEmbed: string[] = [];
      const textsToEmbed: string[] = [];
      const seenHashes = new Set<string>();

      for (const chunk of chunks) {
        if (!cachedVectorByHash.has(chunk.contentHash) && !seenHashes.has(chunk.contentHash)) {
          seenHashes.add(chunk.contentHash);
          hashesToEmbed.push(chunk.contentHash);
          const embedInput = [document.title, chunk.heading, chunk.content]
            .filter(Boolean)
            .join('\n');
          textsToEmbed.push(embedInput);
        }
      }

      if (textsToEmbed.length > 0) {
        try {
          const vectors = await embeddingService.embedBatch(textsToEmbed);
          if (vectors.length === hashesToEmbed.length) {
            for (let i = 0; i < hashesToEmbed.length; i += 1) {
              const vec = vectors[i];
              const hash = hashesToEmbed[i];
              if (vec && hash && vec.length === embeddingService.dimensions) {
                cachedVectorByHash.set(hash, float32ToVecBuffer(vec));
              }
            }
          }
        } catch (error) {
          this.ctx?.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('storage-local:embedding', error);
        }
      }
    }

    if (!this.store.isOpen) {
      return false;
    }

    const nowIso = this.nowFn().toISOString();
    const tagsJson = JSON.stringify(document.tags);
    const ftsTagsText = segmentTextForFts(document.tags.join(' '));
    const allChunksHaveVectors =
      Boolean(embeddingService) &&
      chunks.every((c) => cachedVectorByHash.has(c.contentHash));

    this.store.transaction(() => {
      this.deleteFileChunksInTx(relativePath);

      const insertChunk = this.store.db.prepare(
        `INSERT INTO chunks (
           chunk_id, relative_path, chunk_index, title, heading, content,
           content_hash, tags_json, source_url, start_line, end_line, has_vector, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.store.db.prepare(
        `INSERT INTO chunks_fts (
           rowid, chunk_id, relative_path, title, heading, content, tags
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertVec = this.store.db.prepare(
        'INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)',
      );

      for (const chunk of chunks) {
        const vecBuffer = cachedVectorByHash.get(chunk.contentHash);
        const hasVector = vecBuffer ? 1 : 0;

        const info = insertChunk.run(
          chunk.chunkId,
          relativePath,
          chunk.chunkIndex,
          chunk.title,
          chunk.heading ?? null,
          chunk.content,
          chunk.contentHash,
          tagsJson,
          document.sourceUrl ?? null,
          chunk.startLine,
          chunk.endLine,
          hasVector,
          nowIso,
        );

        const rowid = toVecRowId(info.lastInsertRowid);
        insertFts.run(
          rowid,
          chunk.chunkId,
          relativePath,
          segmentTextForFts(chunk.title),
          segmentTextForFts(chunk.heading ?? ''),
          segmentTextForFts(chunk.content),
          ftsTagsText,
        );

        if (vecBuffer) {
          insertVec.run(rowid, vecBuffer);
        }
      }

      this.store.db
        .prepare(
          `INSERT INTO vault_documents (
             relative_path, file_hash, title, tags_json, source_url, summary,
             frontmatter_json, mtime_ms, indexed_at, embedded_dimensions
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(relative_path) DO UPDATE SET
             file_hash = excluded.file_hash,
             title = excluded.title,
             tags_json = excluded.tags_json,
             source_url = excluded.source_url,
             summary = excluded.summary,
             frontmatter_json = excluded.frontmatter_json,
             mtime_ms = excluded.mtime_ms,
             indexed_at = excluded.indexed_at,
             embedded_dimensions = excluded.embedded_dimensions`,
        )
        .run(
          relativePath,
          document.fileHash,
          document.title,
          tagsJson,
          document.sourceUrl ?? null,
          document.summary ?? null,
          JSON.stringify(document.frontmatter),
          Math.trunc(stat.mtimeMs),
          nowIso,
          allChunksHaveVectors && embeddingService ? embeddingService.dimensions : null,
        );
    });

    return true;
  }

  private removeIndexedFileSync(relativePath: string): void {
    this.store.transaction(() => {
      this.deleteFileChunksInTx(relativePath);
      this.store.db
        .prepare('DELETE FROM vault_documents WHERE relative_path = ?')
        .run(relativePath);
    });
  }

  private deleteFileChunksInTx(relativePath: string): void {
    const oldRows = this.store.db
      .prepare('SELECT rowid, has_vector FROM chunks WHERE relative_path = ?')
      .all(relativePath) as Array<{ rowid: number; has_vector: number }>;

    if (oldRows.length === 0) {
      return;
    }

    const deleteFts = this.store.db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
    const deleteVec = this.store.db.prepare('DELETE FROM chunks_vec WHERE rowid = ?');
    const deleteChunk = this.store.db.prepare('DELETE FROM chunks WHERE rowid = ?');

    for (const old of oldRows) {
      const vecId = toVecRowId(old.rowid);
      deleteFts.run(vecId);
      if (old.has_vector) {
        deleteVec.run(vecId);
      }
      deleteChunk.run(old.rowid);
    }
  }

  private scanVaultMarkdownFiles(): string[] {
    const results: string[] = [];

    const walk = (absDir: string): void => {
      if (!fs.existsSync(absDir)) {
        return;
      }
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) {
          continue;
        }
        const fullPath = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const rel = toPosixRelativePath(path.relative(this.vaultDir, fullPath));
          if (isAllowedIndexedRelativePath(rel)) {
            results.push(rel);
          }
        }
      }
    };

    for (const sub of INDEXED_VAULT_SUBDIRS) {
      walk(path.join(this.vaultDir, sub));
    }

    results.sort((a, b) => a.localeCompare(b));
    return results;
  }

  private getIndexedDocumentMeta(relativePath: string): KnowledgeDocumentMeta | undefined {
    const row = this.store.db
      .prepare('SELECT * FROM vault_documents WHERE relative_path = ?')
      .get(relativePath) as VaultDocumentRow | undefined;

    if (!row) {
      return undefined;
    }

    return {
      relativePath: row.relative_path,
      title: row.title,
      tags: this.parseTagsJson(row.tags_json),
      ...(row.source_url ? { sourceUrl: row.source_url } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      updatedAt: row.indexed_at,
    };
  }

  private parseTagsJson(tagsJson: string): string[] {
    try {
      const parsed = JSON.parse(tagsJson);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      return [];
    }
  }

  private resolveRelativeFromFsPath(absPath: string): string | null {
    const resolved = path.resolve(absPath);
    const directRel = path.relative(this.vaultDir, resolved);
    if (!directRel.startsWith('..') && !path.isAbsolute(directRel)) {
      return toPosixRelativePath(directRel);
    }

    // Handle macOS symlinked paths (e.g. /var/folders -> /private/var/folders), including unlinked files
    const realVault = fs.existsSync(this.vaultDir) ? fs.realpathSync(this.vaultDir) : this.vaultDir;
    let cursor = resolved;
    const tailSegments: string[] = [];
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      tailSegments.unshift(path.basename(cursor));
      cursor = parent;
    }

    const realBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
    const realFull =
      tailSegments.length > 0 ? path.join(realBase, ...tailSegments) : realBase;

    const realRel = path.relative(realVault, realFull);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return null;
    }
    return toPosixRelativePath(realRel);
  }

  private tryGetIndexedRelativePath(absPath: string): string | null {
    const posixRel = this.resolveRelativeFromFsPath(absPath);
    if (!posixRel) {
      return null;
    }
    return isAllowedIndexedRelativePath(posixRel) ? posixRel : null;
  }

  private normalizeRelativePath(relativePath: string): string {
    const trimmed = relativePath.trim().replace(/^[/\\]+/, '');
    if (!trimmed) {
      throw new Error('Vault relativePath cannot be empty');
    }
    const withExt = trimmed.toLowerCase().endsWith('.md') ? trimmed : `${trimmed}.md`;
    return toPosixRelativePath(path.posix.normalize(withExt.replace(/\\/g, '/')));
  }

  private normalizeAndValidateEditableNotePath(relativePath: string): string {
    const normalized = this.normalizeRelativePath(relativePath);
    if (normalized.toLowerCase() === 'soul/soul.md') {
      throw new Error(
        'SOUL.md is physically write-locked and cannot be overwritten via KnowledgeService.saveNote',
      );
    }
    if (normalized === 'views' || normalized.startsWith('views/')) {
      throw new Error(
        'views/*.md are read-only SQLite views and cannot be edited via KnowledgeService.saveNote',
      );
    }
    if (!isAllowedIndexedRelativePath(normalized)) {
      throw new Error(
        `Note path "${normalized}" must reside inside one of: ${INDEXED_VAULT_SUBDIRS.join(', ')}`,
      );
    }
    return normalized;
  }

  private resolveSafeVaultPath(posixRelativePath: string): string {
    const resolved = path.resolve(this.vaultDir, posixRelativePath);
    const relativeCheck = path.relative(this.vaultDir, resolved);
    if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      throw new Error(`Path traversal outside Vault is prohibited: ${posixRelativePath}`);
    }
    return resolved;
  }
}
