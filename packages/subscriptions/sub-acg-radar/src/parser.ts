import RssParser from 'rss-parser';
import type { AcgGameId } from '@kimino/core';
import type {
  AcgRawFeedItemInput,
  AcgRawFeedPayload,
  NormalizedAcgFeedItem,
} from './types.js';

type RssParserCtor = typeof RssParser;
const ResolvedRssParser: RssParserCtor =
  (RssParser as unknown as { default?: RssParserCtor }).default ?? RssParser;

const rssParser = new ResolvedRssParser({
  timeout: 15_000,
  customFields: {
    item: [
      ['content:encoded', 'contentEncoded'],
      ['author', 'author'],
      ['id', 'atomId'],
    ],
  },
});

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

/**
 * Converts HTML fragments from RSS/Atom/Miyoushe/Bilibili feeds into readable plain text
 * while preserving line breaks so code & timestamp extractors operate on clean lines.
 */
export function htmlToPlainText(raw: string): string {
  if (!raw) {
    return '';
  }

  let text = raw
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/(p|div|li|h[1-6]|tr|blockquote)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '');

  text = text.replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|#39);/gi,
    (entity) => HTML_ENTITY_MAP[entity.toLowerCase()] ?? entity,
  );
  text = text.replace(/&#(\d+);/g, (_m, dec: string) => {
    const code = Number(dec);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
  });
  text = text.replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
  });

  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractDynamicIdFromUrl(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  const opusMatch = url.match(/(?:bilibili\.com\/opus\/|t\.bilibili\.com\/)(\d{10,24})/i);
  if (opusMatch?.[1]) {
    return opusMatch[1];
  }
  const dynamicMatch = url.match(/dynamic[/:_-](\d{12,24})/i);
  return dynamicMatch?.[1];
}

function normalizeRawItem(
  raw: AcgRawFeedItemInput,
  index: number,
  meta: { game: AcgGameId; rawSource: string; defaultAuthorUid?: string },
): NormalizedAcgFeedItem | null {
  const sourceUrl = asNonEmptyString(raw.link) ?? asNonEmptyString(raw.url);
  const dynamicId =
    asNonEmptyString(raw.dynamicId) ??
    extractDynamicIdFromUrl(sourceUrl) ??
    extractDynamicIdFromUrl(asNonEmptyString(raw.guid) ?? asNonEmptyString(raw.id));

  const title = htmlToPlainText(raw.title ?? '');
  const content = htmlToPlainText(raw.content ?? raw.summary ?? '');
  if (!title && !content) {
    return null;
  }

  const effectiveTitle =
    title || content.split('\n').find((line) => line.trim().length > 0)?.slice(0, 80) || '官方动态';
  const guid =
    asNonEmptyString(raw.guid) ??
    asNonEmptyString(raw.id) ??
    dynamicId ??
    sourceUrl ??
    `${meta.rawSource}#${index}:${effectiveTitle.slice(0, 40)}`;

  return {
    guid,
    game: meta.game,
    title: effectiveTitle,
    content: content || effectiveTitle,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...((asNonEmptyString(raw.authorUid) ?? meta.defaultAuthorUid)
      ? { authorUid: asNonEmptyString(raw.authorUid) ?? meta.defaultAuthorUid }
      : {}),
    ...(dynamicId ? { dynamicId } : {}),
    ...(asNonEmptyString(raw.publishedAt) ? { publishedAt: asNonEmptyString(raw.publishedAt) } : {}),
    rawSource: meta.rawSource,
  };
}

/**
 * Extracts items from structured JSON feed formats:
 * - JSON Feed v1.1 (`{ items: [...] }`)
 * - Bilibili Polymer Dynamic API (`{ data: { items: [...] } }`)
 * - Miyoushe Official News API (`{ data: { list: [{ post: { ... } }] } }`)
 * - KuroBBS Official Post List (`{ data: { postList: [...] } }` / `{ data: { list: [...] } }`)
 */
function parseJsonFeedObject(
  obj: Record<string, unknown>,
  meta: { game: AcgGameId; rawSource: string; defaultAuthorUid?: string },
): NormalizedAcgFeedItem[] {
  const rawItems: AcgRawFeedItemInput[] = [];

  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      const rec = asRecord(entry);
      if (!rec) continue;
      rawItems.push({
        guid: asNonEmptyString(rec.guid) ?? asNonEmptyString(rec.id),
        title: asNonEmptyString(rec.title),
        content:
          asNonEmptyString(rec.content_html) ??
          asNonEmptyString(rec.content_text) ??
          asNonEmptyString(rec.content) ??
          asNonEmptyString(rec.summary),
        link: asNonEmptyString(rec.url) ?? asNonEmptyString(rec.link),
        publishedAt:
          asNonEmptyString(rec.date_published) ??
          asNonEmptyString(rec.pubDate) ??
          asNonEmptyString(rec.publishedAt),
        authorUid: asNonEmptyString(rec.authorUid),
        dynamicId: asNonEmptyString(rec.dynamicId),
      });
    }
  }

  const data = asRecord(obj.data);
  if (data) {
    // Bilibili polymer dynamic JSON (`data.items`)
    if (Array.isArray(data.items)) {
      for (const entry of data.items) {
        const item = asRecord(entry);
        if (!item) continue;
        const idStr = asNonEmptyString(item.id_str) ?? (typeof item.id === 'number' ? String(item.id) : undefined);
        const modules = asRecord(item.modules);
        const author = asRecord(modules?.module_author);
        const authorMid =
          asNonEmptyString(author?.mid) ??
          (typeof author?.mid === 'number' ? String(author.mid) : undefined);
        const pubTs = typeof author?.pub_ts === 'number' ? new Date(author.pub_ts * 1000).toISOString() : undefined;

        const dyn = asRecord(modules?.module_dynamic);
        const desc = asRecord(dyn?.desc);
        const major = asRecord(dyn?.major);
        const opus = asRecord(major?.opus);
        const opusSummary = asRecord(opus?.summary);
        const archive = asRecord(major?.archive);

        const title =
          asNonEmptyString(opus?.title) ??
          asNonEmptyString(archive?.title) ??
          asNonEmptyString(item.title);
        const bodyText =
          asNonEmptyString(opusSummary?.text) ??
          asNonEmptyString(desc?.text) ??
          asNonEmptyString(archive?.desc) ??
          asNonEmptyString(item.content);
        const jumpUrlRaw = asNonEmptyString(opus?.jump_url) ?? asNonEmptyString(archive?.jump_url);
        const jumpUrl = jumpUrlRaw
          ? jumpUrlRaw.startsWith('//')
            ? `https:${jumpUrlRaw}`
            : jumpUrlRaw
          : idStr
            ? `https://www.bilibili.com/opus/${idStr}`
            : undefined;

        rawItems.push({
          guid: idStr,
          dynamicId: idStr,
          title,
          content: bodyText,
          link: jumpUrl,
          publishedAt: pubTs,
          authorUid: authorMid,
        });
      }
    }

    // KuroBBS / Miyoushe list formats (`data.list` or `data.postList`)
    const listCandidate = Array.isArray(data.list)
      ? data.list
      : Array.isArray(data.postList)
        ? data.postList
        : undefined;

    if (listCandidate) {
      for (const entry of listCandidate) {
        const rec = asRecord(entry);
        if (!rec) continue;
        const post = asRecord(rec.post) ?? rec;
        const postId =
          asNonEmptyString(post.post_id) ??
          asNonEmptyString(post.postId) ??
          (typeof post.post_id === 'number' ? String(post.post_id) : undefined) ??
          asNonEmptyString(post.id);
        const subject = asNonEmptyString(post.subject) ?? asNonEmptyString(post.postTitle) ?? asNonEmptyString(post.title);
        const body =
          asNonEmptyString(post.content) ??
          asNonEmptyString(post.postContent) ??
          asNonEmptyString(post.summary) ??
          asNonEmptyString(rec.summary);
        const createdAtSec =
          typeof post.created_at === 'number'
            ? post.created_at
            : typeof post.createTime === 'number'
              ? Math.floor(post.createTime / 1000)
              : undefined;

        const link =
          asNonEmptyString(post.url) ??
          (postId
            ? meta.game === 'wuthering_waves'
              ? `https://www.kurobbs.com/ww/detail/${postId}`
              : `https://www.miyoushe.com/ys/article/${postId}`
            : undefined);

        rawItems.push({
          guid: postId,
          title: subject,
          content: body,
          link,
          ...(createdAtSec ? { publishedAt: new Date(createdAtSec * 1000).toISOString() } : {}),
        });
      }
    }
  }

  const normalized: NormalizedAcgFeedItem[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (!item) continue;
    const mapped = normalizeRawItem(item, i, meta);
    if (mapped) {
      normalized.push(mapped);
    }
  }
  return normalized;
}

/**
 * Parses standard RSS 2.0 / Atom XML or JSON dynamic/community payloads into `NormalizedAcgFeedItem[]`.
 */
export async function parseAcgFeedPayload(
  payload: string | AcgRawFeedPayload,
  meta: { game: AcgGameId; rawSource: string; defaultAuthorUid?: string },
): Promise<NormalizedAcgFeedItem[]> {
  if (typeof payload !== 'string') {
    return parseJsonFeedObject(payload as unknown as Record<string, unknown>, meta);
  }

  const trimmed = payload.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsedJson = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsedJson)) {
      return parseJsonFeedObject({ items: parsedJson }, meta);
    }
    const obj = asRecord(parsedJson);
    return obj ? parseJsonFeedObject(obj, meta) : [];
  }

  const parsedFeed = await rssParser.parseString(trimmed);
  const normalized: NormalizedAcgFeedItem[] = [];

  for (let i = 0; i < parsedFeed.items.length; i += 1) {
    const entry = parsedFeed.items[i] as Record<string, unknown> | undefined;
    if (!entry) continue;

    const mapped = normalizeRawItem(
      {
        guid:
          asNonEmptyString(entry.guid) ??
          asNonEmptyString(entry.atomId) ??
          asNonEmptyString(entry.id) ??
          asNonEmptyString(entry.link),
        title: asNonEmptyString(entry.title),
        content:
          asNonEmptyString(entry.contentEncoded) ??
          asNonEmptyString(entry.content) ??
          asNonEmptyString(entry.summary) ??
          asNonEmptyString(entry.contentSnippet),
        link: asNonEmptyString(entry.link),
        publishedAt: asNonEmptyString(entry.isoDate) ?? asNonEmptyString(entry.pubDate),
      },
      i,
      meta,
    );
    if (mapped) {
      normalized.push(mapped);
    }
  }

  return normalized;
}
