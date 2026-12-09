import fs from 'node:fs';
import path from 'node:path';
import type {
  CoreContextSnapshot,
  EpisodicLogEntry,
  MemoryService,
} from '@kimino/core';
import type { LocalKnowledgeSearchHit, LocalKnowledgeService } from './knowledge-service.js';
import { formatMarkdownWithFrontmatter, parseMarkdownDocument } from './markdown-chunker.js';
import type { SqliteStore, TaskRow } from './sqlite-store.js';

const DATE_SLUG_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface SoulDocumentsSnapshot {
  soulMd: string;
  userMd: string;
  relationshipMd: string;
}

export interface LocalCoreContextSnapshot extends CoreContextSnapshot {
  soul: SoulDocumentsSnapshot;
}

export interface LocalMemoryServiceOptions {
  vaultDir: string;
  knowledgeService: LocalKnowledgeService;
  store?: SqliteStore;
  timezone?: string;
  now?: () => Date;
}

function formatDateInTimezone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback to UTC ISO slice if an invalid timezone string was supplied
  }
  return date.toISOString().slice(0, 10);
}

function formatTimeInTimezone(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

function assertValidDateSlug(dateSlug: string): string {
  const trimmed = dateSlug.trim();
  if (!DATE_SLUG_PATTERN.test(trimmed)) {
    throw new Error(`Invalid daily log date "${dateSlug}" (expected YYYY-MM-DD)`);
  }
  return trimmed;
}

function extractFocusBulletsFromMarkdown(rawMd: string): string[] {
  if (!rawMd.trim()) {
    return [];
  }
  const parsed = parseMarkdownDocument(rawMd, 'soul/RELATIONSHIP.md');
  const lines = parsed.body.split(/\r?\n/);
  const items: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (!bulletMatch?.[1]) {
      continue;
    }
    const text = bulletMatch[1].trim();
    // Skip placeholder template lines or empty group headers ending with a colon
    if (
      text.includes('初始化占位') ||
      text.includes('待填写') ||
      /[：:]\s*$/.test(text)
    ) {
      continue;
    }
    const cleaned = text.replace(/\*\*/g, '').trim();
    if (cleaned.length > 0) {
      items.push(cleaned);
    }
  }

  return items;
}

/**
 * `LocalMemoryService` (`kimino.memory`) — 3-Tier local memory engine:
 * - Tier 1: Permanent resident soul & relationship context (`soul/SOUL.md`, `soul/USER.md`, `soul/RELATIONSHIP.md`)
 * - Tier 2: Chronological daily episodic logs (`daily/YYYY-MM-DD.md`)
 * - Tier 3: Hybrid `FTS5 + sqlite-vec` RRF archival recall across the Vault
 */
export class LocalMemoryService implements MemoryService {
  readonly vaultDir: string;
  private readonly knowledgeService: LocalKnowledgeService;
  private readonly store?: SqliteStore;
  private readonly timezone: string;
  private readonly nowFn: () => Date;

  constructor(options: LocalMemoryServiceOptions) {
    this.vaultDir = path.resolve(options.vaultDir);
    this.knowledgeService = options.knowledgeService;
    this.store = options.store;
    this.timezone = options.timezone ?? 'Asia/Shanghai';
    this.nowFn = options.now ?? (() => new Date());
  }

  /**
   * Reads Tier-1 resident persona & user context files directly from `soul/`.
   */
  async getTier1SoulDocuments(): Promise<SoulDocumentsSnapshot> {
    const soulDir = path.join(this.vaultDir, 'soul');
    const readIfExists = (fileName: string): string => {
      const target = path.join(soulDir, fileName);
      return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    };

    return {
      soulMd: readIfExists('SOUL.md'),
      userMd: readIfExists('USER.md'),
      relationshipMd: readIfExists('RELATIONSHIP.md'),
    };
  }

  async getCoreSnapshot(): Promise<LocalCoreContextSnapshot> {
    const todayDate = formatDateInTimezone(this.nowFn(), this.timezone);
    const soul = await this.getTier1SoulDocuments();

    const activeFocusItems: string[] = [];
    const seenFocus = new Set<string>();
    const pushFocus = (item: string): void => {
      const normalized = item.trim();
      if (!normalized || seenFocus.has(normalized)) {
        return;
      }
      seenFocus.add(normalized);
      activeFocusItems.push(normalized);
    };

    // Prioritize high-urgency active tasks from SQLite if available
    if (this.store?.isOpen) {
      const urgentTasks = this.store.db
        .prepare(
          `SELECT title, priority, status
           FROM tasks
           WHERE status = 'doing' OR (status = 'todo' AND priority IN ('P0', 'P1'))
           ORDER BY
             CASE status WHEN 'doing' THEN 0 ELSE 1 END ASC,
             CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
             created_at ASC
           LIMIT 5`,
        )
        .all() as Array<Pick<TaskRow, 'title' | 'priority' | 'status'>>;

      for (const t of urgentTasks) {
        pushFocus(`[${t.priority}/${t.status}] ${t.title}`);
      }
    }

    for (const bullet of extractFocusBulletsFromMarkdown(soul.relationshipMd)) {
      if (activeFocusItems.length >= 10) break;
      pushFocus(bullet);
    }

    const recentDailySummary = this.resolveRecentDailySummary(todayDate);

    return {
      todayDate,
      ...(recentDailySummary !== undefined ? { recentDailySummary } : {}),
      activeFocusItems,
      soul,
    };
  }

  async appendDailyEpisode(entry: EpisodicLogEntry, date?: string): Promise<void> {
    const parsedTs = new Date(entry.timestamp);
    const validDateObj = Number.isNaN(parsedTs.getTime()) ? this.nowFn() : parsedTs;

    const targetDate = date
      ? assertValidDateSlug(date)
      : formatDateInTimezone(validDateObj, this.timezone);

    const dailyDir = path.join(this.vaultDir, 'daily');
    fs.mkdirSync(dailyDir, { recursive: true });

    const relativePath = `daily/${targetDate}.md`;
    const absPath = path.join(this.vaultDir, relativePath);

    if (!fs.existsSync(absPath)) {
      const headerDoc = formatMarkdownWithFrontmatter(
        {
          title: `Daily Episodic Log — ${targetDate}`,
          date: targetDate,
          tags: ['daily', 'episodic'],
        },
        `# ${targetDate} 地球日常记录\n`,
      );
      fs.writeFileSync(absPath, headerDoc, 'utf8');
    }

    const timeLabel = formatTimeInTimezone(validDateObj, this.timezone);
    const channelBadge = entry.channel ? `${entry.category}:${entry.channel}` : entry.category;
    const normalizedSummary = entry.summary
      .trim()
      .split(/\r?\n/)
      .map((line, idx) => (idx === 0 ? line : `  ${line}`))
      .join('\n');

    const logLine = `- **[${timeLabel}]** \`[${channelBadge}]\` ${normalizedSummary}\n`;
    fs.appendFileSync(absPath, logLine, 'utf8');

    await this.knowledgeService.indexFile(relativePath);
  }

  async readDailyLog(date: string): Promise<string | null> {
    const targetDate = assertValidDateSlug(date);
    const absPath = path.join(this.vaultDir, 'daily', `${targetDate}.md`);
    if (!fs.existsSync(absPath)) {
      return null;
    }
    return fs.readFileSync(absPath, 'utf8');
  }

  async recallArchival(query: string, limit: number = 8): Promise<LocalKnowledgeSearchHit[]> {
    return this.knowledgeService.search(query, { limit });
  }

  private resolveRecentDailySummary(todayDate: string): string | undefined {
    const dailyDir = path.join(this.vaultDir, 'daily');
    if (!fs.existsSync(dailyDir)) {
      return undefined;
    }

    const todayFile = path.join(dailyDir, `${todayDate}.md`);
    let targetFile: string | undefined;

    if (fs.existsSync(todayFile)) {
      targetFile = todayFile;
    } else {
      const files = fs
        .readdirSync(dailyDir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .reverse();
      if (files[0]) {
        targetFile = path.join(dailyDir, files[0]);
      }
    }

    if (!targetFile) {
      return undefined;
    }

    const raw = fs.readFileSync(targetFile, 'utf8');
    const parsed = parseMarkdownDocument(raw, `daily/${path.basename(targetFile)}`);
    const entryLines = parsed.body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    if (entryLines.length === 0) {
      return undefined;
    }

    // Return the most recent episodic entries (up to last 8 lines / 800 chars)
    const tail = entryLines.slice(-8).join('\n');
    return tail.length > 800 ? `${tail.slice(-800)}` : tail;
  }
}
