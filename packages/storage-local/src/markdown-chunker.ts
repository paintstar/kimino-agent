import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const CJK_OR_WORD_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu;

export interface ParsedMarkdownDocument {
  fileHash: string;
  title: string;
  tags: string[];
  sourceUrl?: string;
  summary?: string;
  frontmatter: Record<string, unknown>;
  body: string;
  /** 1-based line number in the raw file where `body` starts. */
  bodyStartLine: number;
}

export interface MarkdownChunk {
  chunkId: string;
  chunkIndex: number;
  relativePath: string;
  title: string;
  heading?: string;
  content: string;
  contentHash: string;
  startLine: number;
  endLine: number;
}

export interface ChunkMarkdownOptions {
  maxChunkChars?: number;
}

export function computeSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function normalizeTags(raw: unknown): string[] {
  const candidates: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' || typeof item === 'number') {
        candidates.push(String(item));
      }
    }
  } else if (typeof raw === 'string') {
    candidates.push(...raw.split(/[,，]/));
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawTag of candidates) {
    const cleaned = rawTag.trim().replace(/^#+/, '').trim();
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(cleaned);
    }
  }
  return normalized;
}

/**
 * Extracts YAML frontmatter (`--- ... ---`), normalizes document metadata,
 * and tracks exact 1-based line offsets into the Markdown body.
 */
export function parseMarkdownDocument(
  rawContent: string,
  relativePath: string,
): ParsedMarkdownDocument {
  const fileHash = computeSha256(rawContent);
  const lines = rawContent.split(/\r?\n/);

  let frontmatter: Record<string, unknown> = {};
  let bodyStartIdx = 0;

  if (lines[0]?.trim() === '---') {
    let closingIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i]?.trim();
      if (trimmed === '---' || trimmed === '...') {
        closingIdx = i;
        break;
      }
    }

    if (closingIdx > 0) {
      const yamlBlock = lines.slice(1, closingIdx).join('\n');
      try {
        const parsed = parseYaml(yamlBlock);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          frontmatter = parsed as Record<string, unknown>;
        }
      } catch {
        // Malformed YAML frontmatter falls back gracefully without crashing indexing
        frontmatter = {};
      }
      bodyStartIdx = closingIdx + 1;
    }
  }

  const bodyLines = lines.slice(bodyStartIdx);
  const body = bodyLines.join('\n');

  let firstH1: string | undefined;
  let inFence = false;
  for (const line of bodyLines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      const m = line.match(/^#\s+(.+?)\s*$/);
      if (m?.[1]) {
        firstH1 = m[1].trim();
        break;
      }
    }
  }

  const fmTitle =
    typeof frontmatter.title === 'string' && frontmatter.title.trim().length > 0
      ? frontmatter.title.trim()
      : undefined;
  const fallbackStem = path.basename(relativePath, path.extname(relativePath)) || relativePath;
  const title = fmTitle ?? firstH1 ?? fallbackStem;

  const tags = normalizeTags(frontmatter.tags);

  const rawSourceUrl = frontmatter.source_url ?? frontmatter.sourceUrl;
  const sourceUrl =
    typeof rawSourceUrl === 'string' && rawSourceUrl.trim().length > 0
      ? rawSourceUrl.trim()
      : undefined;

  const summary =
    typeof frontmatter.summary === 'string' && frontmatter.summary.trim().length > 0
      ? frontmatter.summary.trim()
      : undefined;

  return {
    fileHash,
    title,
    tags,
    sourceUrl,
    summary,
    frontmatter,
    body,
    bodyStartLine: bodyStartIdx + 1,
  };
}

/**
 * Formats YAML frontmatter + Markdown body into a canonical `.md` file string.
 */
export function formatMarkdownWithFrontmatter(
  frontmatter: Record<string, unknown>,
  markdownBody: string,
): string {
  const cleanFm: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value !== undefined) {
      cleanFm[key] = value;
    }
  }

  const trimmedBody = markdownBody.replace(/^\r?\n+/, '').trimEnd();
  if (Object.keys(cleanFm).length === 0) {
    return `${trimmedBody}\n`;
  }

  const yamlText = stringifyYaml(cleanFm).trimEnd();
  return `---\n${yamlText}\n---\n\n${trimmedBody}\n`;
}

interface RawSection {
  heading?: string;
  lines: string[];
  startLine: number;
}

interface ParagraphBlock {
  lines: string[];
  startLine: number;
  endLine: number;
  text: string;
}

function splitSectionIntoParagraphBlocks(section: RawSection): ParagraphBlock[] {
  const blocks: ParagraphBlock[] = [];
  let currentLines: string[] = [];
  let blockStartLine = section.startLine;
  let inFence = false;

  const flush = (endLineIndex: number): void => {
    // Trim leading/trailing blank lines inside block while adjusting line offsets accurately
    let firstNonEmpty = 0;
    while (firstNonEmpty < currentLines.length && currentLines[firstNonEmpty]?.trim() === '') {
      firstNonEmpty += 1;
    }
    let lastNonEmpty = currentLines.length - 1;
    while (lastNonEmpty >= firstNonEmpty && currentLines[lastNonEmpty]?.trim() === '') {
      lastNonEmpty -= 1;
    }

    if (firstNonEmpty <= lastNonEmpty) {
      const sliced = currentLines.slice(firstNonEmpty, lastNonEmpty + 1);
      blocks.push({
        lines: sliced,
        startLine: blockStartLine + firstNonEmpty,
        endLine: blockStartLine + lastNonEmpty,
        text: sliced.join('\n'),
      });
    }
    currentLines = [];
    blockStartLine = section.startLine + endLineIndex + 1;
  };

  for (let i = 0; i < section.lines.length; i += 1) {
    const line = section.lines[i] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }

    if (!inFence && line.trim() === '') {
      if (currentLines.length > 0) {
        flush(i);
      } else {
        blockStartLine = section.startLine + i + 1;
      }
      continue;
    }

    currentLines.push(line);
  }

  if (currentLines.length > 0) {
    flush(section.lines.length - 1);
  }

  return blocks;
}

function splitOversizedBlock(
  block: ParagraphBlock,
  maxChars: number,
): Array<{ content: string; startLine: number; endLine: number }> {
  if (block.text.length <= maxChars) {
    return [{ content: block.text, startLine: block.startLine, endLine: block.endLine }];
  }

  const pieces: Array<{ content: string; startLine: number; endLine: number }> = [];
  let bufLines: string[] = [];
  let bufChars = 0;
  let pieceStartLine = block.startLine;

  for (let i = 0; i < block.lines.length; i += 1) {
    const line = block.lines[i] ?? '';
    const lineNo = block.startLine + i;

    if (line.length > maxChars) {
      if (bufLines.length > 0) {
        pieces.push({
          content: bufLines.join('\n'),
          startLine: pieceStartLine,
          endLine: lineNo - 1,
        });
        bufLines = [];
        bufChars = 0;
      }

      for (let offset = 0; offset < line.length; offset += maxChars) {
        pieces.push({
          content: line.slice(offset, offset + maxChars),
          startLine: lineNo,
          endLine: lineNo,
        });
      }
      pieceStartLine = lineNo + 1;
      continue;
    }

    const projected = bufChars === 0 ? line.length : bufChars + 1 + line.length;
    if (projected > maxChars && bufLines.length > 0) {
      pieces.push({
        content: bufLines.join('\n'),
        startLine: pieceStartLine,
        endLine: lineNo - 1,
      });
      bufLines = [line];
      bufChars = line.length;
      pieceStartLine = lineNo;
    } else {
      if (bufLines.length === 0) {
        pieceStartLine = lineNo;
      }
      bufLines.push(line);
      bufChars = projected;
    }
  }

  if (bufLines.length > 0) {
    pieces.push({
      content: bufLines.join('\n'),
      startLine: pieceStartLine,
      endLine: block.endLine,
    });
  }

  return pieces;
}

/**
 * Parses and splits a Markdown document into heading- & paragraph-aware chunks
 * with SHA-256 content hashes and 1-based source file line ranges.
 */
export function chunkMarkdownDocument(
  rawContent: string,
  relativePath: string,
  options: ChunkMarkdownOptions = {},
): { document: ParsedMarkdownDocument; chunks: MarkdownChunk[] } {
  const maxChunkChars = Math.max(200, options.maxChunkChars ?? 1200);
  const document = parseMarkdownDocument(rawContent, relativePath);
  const bodyLines = document.body.split('\n');

  const sections: RawSection[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  let currentLines: string[] = [];
  let currentHeading: string | undefined;
  let currentStartLine = document.bodyStartLine;
  let inFence = false;

  const pushCurrentSection = (): void => {
    if (currentLines.some((l) => l.trim().length > 0 && !/^---+$/.test(l.trim()))) {
      sections.push({
        heading: currentHeading,
        lines: currentLines,
        startLine: currentStartLine,
      });
    }
  };

  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i] ?? '';
    const lineNo = document.bodyStartLine + i;

    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
      if (headingMatch?.[1] && headingMatch[2]) {
        pushCurrentSection();

        const level = headingMatch[1].length;
        const headingText = headingMatch[2].trim();

        while (headingStack.length > 0 && (headingStack[headingStack.length - 1]?.level ?? 0) >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text: headingText });

        const filteredCrumbs = headingStack
          .filter((h, idx) => !(idx === 0 && h.level === 1 && h.text === document.title))
          .map((h) => h.text);

        currentHeading =
          filteredCrumbs.length > 0
            ? filteredCrumbs.join(' > ')
            : headingText !== document.title
              ? headingText
              : undefined;
        currentLines = [line];
        currentStartLine = lineNo;
        continue;
      }
    }

    currentLines.push(line);
  }
  pushCurrentSection();

  const rawPieces: Array<{ heading?: string; content: string; startLine: number; endLine: number }> =
    [];

  for (const section of sections) {
    const blocks = splitSectionIntoParagraphBlocks(section);
    if (blocks.length === 0) {
      continue;
    }

    let accText = '';
    let accStartLine = blocks[0]!.startLine;
    let accEndLine = blocks[0]!.endLine;

    for (const block of blocks) {
      if (block.text.length > maxChunkChars) {
        if (accText.length > 0) {
          rawPieces.push({
            heading: section.heading,
            content: accText,
            startLine: accStartLine,
            endLine: accEndLine,
          });
          accText = '';
        }
        for (const sub of splitOversizedBlock(block, maxChunkChars)) {
          rawPieces.push({
            heading: section.heading,
            content: sub.content,
            startLine: sub.startLine,
            endLine: sub.endLine,
          });
        }
        continue;
      }

      const candidate = accText.length === 0 ? block.text : `${accText}\n\n${block.text}`;
      if (candidate.length > maxChunkChars && accText.length > 0) {
        rawPieces.push({
          heading: section.heading,
          content: accText,
          startLine: accStartLine,
          endLine: accEndLine,
        });
        accText = block.text;
        accStartLine = block.startLine;
        accEndLine = block.endLine;
      } else {
        if (accText.length === 0) {
          accStartLine = block.startLine;
        }
        accText = candidate;
        accEndLine = block.endLine;
      }
    }

    if (accText.length > 0) {
      rawPieces.push({
        heading: section.heading,
        content: accText,
        startLine: accStartLine,
        endLine: accEndLine,
      });
    }
  }

  // Fallback for frontmatter-only notes with title/summary so metadata remains searchable
  if (rawPieces.length === 0 && (document.summary || document.title)) {
    const fallbackContent = [document.title, document.summary].filter(Boolean).join('\n\n');
    if (fallbackContent.trim().length > 0) {
      rawPieces.push({
        content: fallbackContent,
        startLine: 1,
        endLine: Math.max(1, rawContent.split(/\r?\n/).length),
      });
    }
  }

  const chunks: MarkdownChunk[] = rawPieces.map((piece, index) => {
    const contentHash = computeSha256(
      `${document.title}\n${piece.heading ?? ''}\n${piece.content}`,
    );
    return {
      chunkId: `${relativePath}#${index}`,
      chunkIndex: index,
      relativePath,
      title: document.title,
      heading: piece.heading,
      content: piece.content,
      contentHash,
      startLine: piece.startLine,
      endLine: piece.endLine,
    };
  });

  return { document, chunks };
}

/**
 * Spaces CJK ideographs while preserving Latin/alphanumeric words so SQLite FTS5
 * `unicode61` accurately indexes both multi-character CJK phrases and English tokens.
 */
export function segmentTextForFts(text: string): string {
  return text.replace(CJK_CHAR_PATTERN, ' $& ').replace(/\s+/g, ' ').trim();
}

/**
 * Builds an injection-safe SQLite FTS5 `MATCH` expression from arbitrary user input.
 * Combines quoted CJK contiguous phrases (plus overlapping bigrams for >= 4-char CJK queries)
 * and prefix-enabled Latin tokens so natural-language queries never raise FTS5 syntax errors.
 */
export function buildFtsMatchQuery(rawQuery: string): string | null {
  const runs = rawQuery.match(CJK_OR_WORD_RUN_PATTERN);
  if (!runs || runs.length === 0) {
    return null;
  }

  const clauses: string[] = [];
  const seen = new Set<string>();

  const addClause = (clause: string): void => {
    if (!seen.has(clause)) {
      seen.add(clause);
      clauses.push(clause);
    }
  };

  for (const run of runs) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(run)) {
      const chars = Array.from(run);
      addClause(`"${chars.join(' ')}"`);
      if (chars.length >= 4) {
        for (let i = 0; i < chars.length - 1; i += 1) {
          addClause(`"${chars[i]} ${chars[i + 1]}"`);
        }
      }
    } else {
      const escaped = run.replace(/"/g, '');
      if (escaped.length > 0) {
        addClause(`"${escaped}"*`);
      }
    }
  }

  return clauses.length > 0 ? clauses.join(' OR ') : null;
}
