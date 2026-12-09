import { sanitizeUntrustedBody } from '@kimino/core';
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import TurndownService from 'turndown';
import {
  computeSha256,
  formatMarkdownWithFrontmatter,
  normalizeTags,
} from './markdown-chunker.js';

export interface ExtractArticleInput {
  html: string;
  sourceUrl?: string;
  customTitle?: string;
  tags?: string[];
  clippedAt?: string;
}

export interface ExtractedWebArticle {
  title: string;
  sourceUrl?: string;
  clippedAt: string;
  tags: string[];
  summary?: string;
  byline?: string;
  siteName?: string;
  markdownBody: string;
  fullMarkdown: string;
}

function createConfiguredTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  td.remove(['script', 'style', 'noscript', 'iframe']);
  return td;
}

/**
 * Generates a filesystem-safe, Obsidian-friendly `.md` filename preserving Unicode letters
 * (Chinese / Japanese / English) and date prefix (`YYYY-MM-DD-<slug>.md`).
 */
export function buildClipFileName(
  title: string,
  clippedAtIso: string,
  disambiguationSeed?: string,
): string {
  const datePart = /^\d{4}-\d{2}-\d{2}/.exec(clippedAtIso)?.[0] ?? clippedAtIso.slice(0, 10);
  const rawSlug = title
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');

  const safeSlug = rawSlug.length > 0 ? rawSlug : 'clipped-article';
  if (disambiguationSeed) {
    const shortHash = computeSha256(disambiguationSeed).slice(0, 6);
    return `${datePart}-${safeSlug}-${shortHash}.md`;
  }
  return `${datePart}-${safeSlug}.md`;
}

/**
 * Extracts main readable article content from raw HTML via `@mozilla/readability` + `jsdom`,
 * converts it to clean Markdown via `turndown`, neutralizes prompt-injection spoofing tags,
 * and attaches `title`, `source_url`, `clipped_at`, and `tags` YAML frontmatter.
 */
export function extractArticleFromHtml(input: ExtractArticleInput): ExtractedWebArticle {
  const clippedAt = input.clippedAt ?? new Date().toISOString();
  const sourceUrl = input.sourceUrl?.trim() || undefined;
  const tags = normalizeTags(input.tags ?? []);

  const dom = new JSDOM(input.html, {
    url: sourceUrl ?? 'https://clip.kimino.local/',
  });

  try {
    const doc = dom.window.document;
    const rawDomTitle = doc.title?.trim() || undefined;

    // Clone document before Readability mutates DOM nodes so fallback stays clean
    const readerDoc = doc.cloneNode(true) as Document;
    const reader = new Readability(readerDoc);
    const parsed = reader.parse();

    const turndown = createConfiguredTurndown();
    let htmlToConvert = parsed?.content ?? '';

    if (!htmlToConvert || htmlToConvert.trim().length === 0) {
      for (const badNode of Array.from(
        doc.querySelectorAll('script, style, noscript, nav, footer, iframe'),
      )) {
        badNode.remove();
      }
      htmlToConvert = doc.body?.innerHTML ?? input.html;
    }

    const rawMarkdown = turndown.turndown(htmlToConvert);
    const sanitizedMarkdown = sanitizeUntrustedBody(rawMarkdown)
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const fallbackUrlTitle = (() => {
      if (!sourceUrl) return undefined;
      try {
        const u = new URL(sourceUrl);
        return u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : '');
      } catch {
        return sourceUrl;
      }
    })();

    const title = sanitizeUntrustedBody(
      input.customTitle?.trim() ||
        parsed?.title?.trim() ||
        rawDomTitle ||
        fallbackUrlTitle ||
        'Untitled Web Clip',
    ).trim();

    const rawSummary = parsed?.excerpt?.trim();
    const summary =
      rawSummary && rawSummary.length > 0
        ? sanitizeUntrustedBody(rawSummary).replace(/\s+/g, ' ').trim().slice(0, 400)
        : undefined;

    const byline = parsed?.byline?.trim() ? sanitizeUntrustedBody(parsed.byline.trim()) : undefined;
    const siteName = parsed?.siteName?.trim()
      ? sanitizeUntrustedBody(parsed.siteName.trim())
      : undefined;

    const bodyWithHeading = sanitizedMarkdown.startsWith(`# `)
      ? sanitizedMarkdown
      : `# ${title}\n\n${sanitizedMarkdown}`;

    const frontmatter: Record<string, unknown> = {
      title,
      ...(sourceUrl !== undefined ? { source_url: sourceUrl } : {}),
      clipped_at: clippedAt,
      tags,
      ...(summary !== undefined ? { summary } : {}),
      ...(byline !== undefined ? { author: byline } : {}),
      ...(siteName !== undefined ? { site_name: siteName } : {}),
    };

    const fullMarkdown = formatMarkdownWithFrontmatter(frontmatter, bodyWithHeading);

    return {
      title,
      sourceUrl,
      clippedAt,
      tags,
      summary,
      byline,
      siteName,
      markdownBody: bodyWithHeading,
      fullMarkdown,
    };
  } finally {
    dom.window.close();
  }
}
