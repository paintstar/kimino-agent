import type { AcgEventType } from '@kimino/core';
import type {
  ExtractedAcgIntelligence,
  NormalizedAcgFeedItem,
  Stage1FilterResult,
} from './types.js';

const NON_CODE_UPPERCASE_STOPWORDS = new Set([
  'BILIBILI',
  'MIYOUSHE',
  'KUROBBS',
  'KUROGAMES',
  'HOYOVERSE',
  'MIHOYOBBS',
  'LIVESTREAM',
  'PLAYSTATION',
  'NINTENDO',
  'EPICGAMES',
  'DOWNLOAD',
  'OFFICIAL',
  'YOUTUBE',
  'TWITTER',
  'DISCORD',
  'FACEBOOK',
  'INSTAGRAM',
  'MARKDOWN',
  'WINDOWS',
  'ANDROID',
  'DATETIME',
  'CALENDAR',
  'UNTRUSTED',
  'EXTERNAL',
  'CONTENT',
  'RSSHUB',
  'APPLEMAC',
]);

const REDEMPTION_CONTEXT_CUES = [
  '兑换码',
  '福利码',
  '礼包码',
  '前瞻兑换',
  '前往游戏内兑换',
  '复制兑换',
  '设置-账户-兑换码',
  '【兑换码】',
  '300星声',
  '300原石',
  '300菲林',
  '300星琼',
  '100星声',
  '100原石',
  '100菲林',
  '100星琼',
];

const LIVESTREAM_CUES = [
  '前瞻特别通讯',
  '前瞻特别节目',
  '前瞻直播',
  '版本前瞻',
  '特别通讯',
  '特别节目回顾',
  '前瞻总结',
];

const CONCERT_TICKET_CUES = [
  '开票',
  '放票',
  '抢票',
  '售票',
  '预售开启',
  '正式开售',
  '票务指南',
  '票务公告',
  '购票须知',
];

const CONCERT_EVENT_CUES = [
  '演唱会',
  '音乐会',
  '交响音乐会',
  'FES',
  '嘉年华',
  '星铁LIVE',
  '线下展',
  '漫展套票',
];

const LOTTERY_TRIGGER_CUES = [
  '互动抽奖',
  '转发抽奖',
  '转抽',
  '关注并转发',
  '转发本条动态',
  '评论抽',
  '抽送',
  '揪',
];

const HIGH_VALUE_PRIZE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '演唱会/FES门票', pattern: /(?:演唱会|音乐会|FES|嘉年华|线下展)[^，。；\n]{0,10}门票|门票\s*[×xX*]\s*\d+/i },
  { label: '官方手办/雕像', pattern: /手办|雕像|1\/\d+\s*比例|粘土人|盒蛋整盒/i },
  {
    label: '游戏月卡',
    pattern: /月卡|小月卡|大月卡|月相订阅|空月祝福|列车补给凭证|绳网会员/i,
  },
  {
    label: '现金/京东卡',
    pattern: /\d+\s*元(?:现金|红包|京东卡|严选卡)|京东卡|现金红包|648\s*元|328\s*元/i,
  },
  {
    label: '数码主机大奖',
    pattern: /PS5|PlayStation\s*5|Switch|RTX\s*\d{4}|显卡|iPhone\s*\d+|iPad/i,
  },
  {
    label: '限定典藏礼盒',
    pattern: /(?:限定|典藏|纪念|豪华)[^，。；\n]{0,8}礼盒|周边大礼包/i,
  },
];

const ROUTINE_NOISE_CUES = [
  '壁纸分享',
  '日常壁纸',
  '手机壁纸',
  '电脑壁纸',
  '同人作品',
  '同人创作',
  '二创精选',
  '表情包分享',
  '四格漫画',
  '插画分享',
];

function stripUrlsAndUids(input: string): string {
  return input
    .replace(/https?:\/\/[^\s<>)"'】\]]+/gi, ' ')
    .replace(/bilibili:\/\/[^\s<>)"'】\]]+/gi, ' ')
    .replace(/\bUID\s*[:：]?\s*\d+/gi, ' ');
}

function isPlausibleRedemptionCode(token: string): boolean {
  if (token.length < 8 || token.length > 16) {
    return false;
  }
  if (!/^[A-Z0-9]{8,16}$/.test(token)) {
    return false;
  }
  if (NON_CODE_UPPERCASE_STOPWORDS.has(token)) {
    return false;
  }
  // Exclude Bilibili BV video IDs (uppercase form)
  if (/^BV1[A-Z0-9]{9}$/.test(token)) {
    return false;
  }
  // Require at least 3 uppercase ASCII letters so dates/numbers like 20261209 or 2026FES1 are ignored
  const letterCount = token.match(/[A-Z]/g)?.length ?? 0;
  if (letterCount < 3) {
    return false;
  }
  return true;
}

/**
 * Deterministically extracts 8~16 character uppercase alphanumeric ACG redemption codes
 * while preventing false positives from URLs, Bilibili BVIDs, UIDs, or concert event tags.
 */
export function extractRedemptionCodes(text: string): string[] {
  const cleaned = stripUrlsAndUids(text);
  const found: string[] = [];
  const seen = new Set<string>();

  const pushCode = (candidate: string | undefined): void => {
    if (!candidate) return;
    const upper = candidate.trim();
    if (!isPlausibleRedemptionCode(upper)) return;
    if (!seen.has(upper)) {
      seen.add(upper);
      found.push(upper);
    }
  };

  // 1. Explicitly labeled codes: `兑换码1：MINGCHAO300`, `福利码：【SOLARIS2026】`, etc.
  const labeledPattern =
    /(?:兑换码|福利码|礼包码|直播码|Code)\s*(?:[1-9一二三四①②③④]|[:：\-—])?\s*[:：]?\s*[【\[`"'\s]*([A-Z0-9]{8,16})(?![A-Za-z0-9])/g;
  for (const match of cleaned.matchAll(labeledPattern)) {
    pushCode(match[1]);
  }

  // 2. General uppercase code tokens when the post clearly carries redemption/livestream reward context
  const hasRedemptionContext =
    REDEMPTION_CONTEXT_CUES.some((cue) => cleaned.includes(cue)) ||
    (LIVESTREAM_CUES.some((cue) => cleaned.includes(cue)) &&
      /(?:星声|原石|菲林|星琼|兑换|福利)/.test(cleaned));

  if (hasRedemptionContext) {
    const tokenPattern = /(?<![A-Za-z0-9])([A-Z0-9]{8,16})(?![A-Za-z0-9])/g;
    for (const match of cleaned.matchAll(tokenPattern)) {
      const candidate = match[1];
      if (!candidate) continue;
      // Skip obvious concert year tags like LIVE2026 / FES202699 unless labeled above
      if (/^(?:LIVE|FES|EXPO)\d{4,}$/.test(candidate)) {
        continue;
      }
      pushCode(candidate);
    }
  }

  return found;
}

/**
 * Converts a Bilibili dynamic URL / opus ID / space UID into a mobile one-tap `bilibili://` DeepLink.
 */
export function buildBilibiliDeepLink(input: {
  sourceUrl?: string;
  guid?: string;
  dynamicId?: string;
  content?: string;
  bilibiliUid?: string;
}): string | undefined {
  // 1. Existing explicit bilibili:// URI
  for (const candidate of [input.sourceUrl, input.content]) {
    if (!candidate) continue;
    const directMatch = candidate.match(/bilibili:\/\/(?:opus|space|dynamic)\/\d+/i);
    if (directMatch?.[0]) {
      return directMatch[0].replace(/^bilibili:\/\/dynamic\//i, 'bilibili://opus/');
    }
  }

  // 2. Explicit numeric dynamicId
  if (input.dynamicId && /^\d{10,24}$/.test(input.dynamicId.trim())) {
    return `bilibili://opus/${input.dynamicId.trim()}`;
  }

  // 3. Extract from sourceUrl / guid / content (`bilibili.com/opus/<id>` or `t.bilibili.com/<id>`)
  for (const text of [input.sourceUrl, input.guid, input.content]) {
    if (!text) continue;
    const opusMatch = text.match(
      /(?:bilibili\.com\/opus\/|t\.bilibili\.com\/|bilibili\.com\/dynamic\/)(\d{10,24})/i,
    );
    if (opusMatch?.[1]) {
      return `bilibili://opus/${opusMatch[1]}`;
    }
  }

  // 4. Pure numeric guid from Bilibili dynamic routes
  if (input.guid) {
    const guidDigits = input.guid.match(/^(?:bilibili[-:/_])?(?:opus[-:/_]|dynamic[-:/_])?(\d{12,24})$/i);
    if (guidDigits?.[1]) {
      return `bilibili://opus/${guidDigits[1]}`;
    }
  }

  // 5. Space UID fallback
  if (input.bilibiliUid && /^\d+$/.test(input.bilibiliUid.trim())) {
    return `bilibili://space/${input.bilibiliUid.trim()}`;
  }

  return undefined;
}

/**
 * Evaluates whether an official lottery post contains curated high-value prizes
 * (concert tickets, figures, monthly passes, cash/JD cards, hardware, deluxe boxes)
 * rather than filler badges/in-game coins.
 */
export function evaluateLotteryPrizeTier(text: string): {
  isLottery: boolean;
  isHighValue: boolean;
  prizes: string[];
} {
  const isLottery = LOTTERY_TRIGGER_CUES.some((cue) => text.includes(cue));
  const prizes: string[] = [];

  for (const { label, pattern } of HIGH_VALUE_PRIZE_PATTERNS) {
    if (pattern.test(text)) {
      prizes.push(label);
    }
  }

  return {
    isLottery,
    isHighValue: isLottery && prizes.length > 0,
    prizes,
  };
}

function toIsoWithShanghaiOffset(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  let adjHour = hour;
  let adjMinute = minute;
  let adjSecond = second;
  if (adjHour === 24 && adjMinute === 0) {
    adjHour = 23;
    adjMinute = 59;
    adjSecond = 59;
  }
  if (adjHour < 0 || adjHour > 23 || adjMinute < 0 || adjMinute > 59) {
    return undefined;
  }

  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const isoLocal = `${year}-${pad2(month)}-${pad2(day)}T${pad2(adjHour)}:${pad2(adjMinute)}:${pad2(adjSecond)}+08:00`;
  const ms = Date.parse(isoLocal);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

export interface ExtractedAcgTimestamps {
  deadlineAt?: string;
  reservationAt?: string;
  ticketSaleAt?: string;
  eventAt?: string;
}

/**
 * Deterministically parses Chinese & ISO timestamps from ACG announcements and classifies
 * them by surrounding semantic cues (`deadline`, `reservation`, `ticket_sale`, `event`).
 */
export function extractAcgTimestamps(
  text: string,
  referenceNow: Date = new Date(),
): ExtractedAcgTimestamps {
  // Compute current date components in Asia/Shanghai (+08:00)
  const shanghaiMs = referenceNow.getTime() + 8 * 3_600_000;
  const shanghaiNow = new Date(shanghaiMs);
  const defaultYear = shanghaiNow.getUTCFullYear();

  const candidates: Array<{ iso: string; contextBefore: string; contextAfter: string }> = [];

  // Pattern A: Explicit ISO 8601 with timezone (`2026-12-15T19:00:00+08:00` or `Z`)
  const isoPattern = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/g;
  for (const m of text.matchAll(isoPattern)) {
    const raw = m[1];
    if (!raw || m.index === undefined) continue;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) {
      candidates.push({
        iso: new Date(ms).toISOString(),
        contextBefore: text.slice(Math.max(0, m.index - 36), m.index),
        contextAfter: text.slice(m.index + raw.length, m.index + raw.length + 24),
      });
    }
  }

  // Pattern B: Chinese / slash / dash date + time (`2026年12月10日 23:59`, `12月15日（周二）19:00`, `2026/12/15 12:00`)
  const cnDateTimePattern =
    /(?:(20\d{2})\s*[年/\-.]\s*)?(1[0-2]|0?[1-9])\s*[月/\-.]\s*(3[01]|[12]\d|0?[1-9])\s*日?(?:\s*[（(][^）)]{1,6}[）)])?\s*(?:[T\s]\s*)?([01]?\d|2[0-4])\s*[:：时点]\s*([0-5]\d)(?:\s*[:：分]\s*([0-5]\d)\s*秒?)?/g;

  for (const m of text.matchAll(cnDateTimePattern)) {
    if (m.index === undefined) continue;
    // Avoid double-capturing ISO timestamps already matched by Pattern A
    const afterChar = text[m.index + m[0].length] ?? '';
    if (afterChar === 'Z' || afterChar === '+') {
      continue;
    }

    const year = m[1] ? Number(m[1]) : defaultYear;
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] ? Number(m[6]) : 0;

    const iso = toIsoWithShanghaiOffset(year, month, day, hour, minute, second);
    if (!iso) continue;

    candidates.push({
      iso,
      contextBefore: text.slice(Math.max(0, m.index - 36), m.index),
      contextAfter: text.slice(m.index + m[0].length, m.index + m[0].length + 24),
    });
  }

  // Pattern C: Relative Chinese dates (`明日 12:00`, `次日 12:00`, `今晚 23:59`)
  const relativePattern = /(今日|今天|今晚|明日|明天|次日)\s*([01]?\d|2[0-4])\s*[:：时点]\s*([0-5]\d)/g;
  for (const m of text.matchAll(relativePattern)) {
    if (m.index === undefined || !m[1]) continue;
    const dayOffset = m[1].startsWith('明') || m[1] === '次日' ? 1 : 0;
    const targetDay = new Date(shanghaiMs + dayOffset * 86_400_000);
    const iso = toIsoWithShanghaiOffset(
      targetDay.getUTCFullYear(),
      targetDay.getUTCMonth() + 1,
      targetDay.getUTCDate(),
      Number(m[2]),
      Number(m[3]),
    );
    if (!iso) continue;
    candidates.push({
      iso,
      contextBefore: text.slice(Math.max(0, m.index - 36), m.index),
      contextAfter: text.slice(m.index + m[0].length, m.index + m[0].length + 24),
    });
  }

  const result: ExtractedAcgTimestamps = {};

  for (const c of candidates) {
    // Prioritize immediate same-line context around this timestamp before falling back to wider window
    const sameLineBefore = c.contextBefore.split('\n').pop() ?? c.contextBefore;
    const sameLineAfter = c.contextAfter.split('\n')[0] ?? c.contextAfter;
    const localLineCtx = `${sameLineBefore} ${sameLineAfter}`;
    const fullCtx = `${c.contextBefore} ${c.contextAfter}`;

    if (
      !result.deadlineAt &&
      (/(?:有效|截止|过期|失效|到期|前兑换|前领取)/.test(localLineCtx) ||
        /(?:有效|截止|过期|失效|到期|前兑换|前领取)/.test(sameLineAfter))
    ) {
      result.deadlineAt = c.iso;
      continue;
    }

    if (!result.ticketSaleAt && /(?:正式开票|开票|放票|抢票|开售|售票|公售|预售开启)/.test(localLineCtx)) {
      result.ticketSaleAt = c.iso;
      continue;
    }

    if (!result.reservationAt && /(?:预约|预登记|想看)/.test(localLineCtx)) {
      result.reservationAt = c.iso;
      continue;
    }

    if (!result.deadlineAt && /(?:有效|截止|过期|失效|到期|前兑换|前领取)/.test(fullCtx)) {
      result.deadlineAt = c.iso;
      continue;
    }

    if (!result.eventAt) {
      result.eventAt = c.iso;
    }
  }

  return result;
}

/**
 * Computes default next-day `12:00:00` (`Asia/Shanghai`) redemption code expiry when
 * an announcement omits the exact expiration clock, so `deadline - 2h` fires at `10:00` next morning.
 */
export function computeDefaultNextDayNoonShanghaiIso(referenceNow: Date): string {
  const shanghaiTomorrowMs = referenceNow.getTime() + 8 * 3_600_000 + 86_400_000;
  const shanghaiTomorrow = new Date(shanghaiTomorrowMs);
  return (
    toIsoWithShanghaiOffset(
      shanghaiTomorrow.getUTCFullYear(),
      shanghaiTomorrow.getUTCMonth() + 1,
      shanghaiTomorrow.getUTCDate(),
      12,
      0,
      0,
    ) ?? new Date(referenceNow.getTime() + 24 * 3_600_000).toISOString()
  );
}

export function extractConcertLocation(text: string): string | undefined {
  const match = text.match(/(?:演出(?:场馆|地点)|活动(?:场馆|地点)|场馆|地点)\s*[:：]\s*([^\n。；]{2,50})/);
  return match?.[1]?.trim();
}

/**
 * Deterministic Stage-1 high-SNR fast-track & routine noise check.
 */
export function evaluateDeterministicStage1(item: NormalizedAcgFeedItem): Stage1FilterResult {
  const snippet = `${item.title}\n${item.content.slice(0, 300)}`;
  const fullPreview = `${item.title}\n${item.content}`;

  const codesInSnippet = extractRedemptionCodes(fullPreview);
  if (codesInSnippet.length > 0 || snippet.includes('兑换码')) {
    const isLivestream = LIVESTREAM_CUES.some((cue) => snippet.includes(cue));
    return {
      relevant: true,
      fastTracked: true,
      usedFastSlot: false,
      candidateType: isLivestream ? 'livestream' : 'redemption_code',
      reason: 'High-SNR fast-track: redemption code / livestream reward detected',
    };
  }

  if (LIVESTREAM_CUES.some((cue) => snippet.includes(cue)) || snippet.includes('前瞻')) {
    return {
      relevant: true,
      fastTracked: true,
      usedFastSlot: false,
      candidateType: 'livestream',
      reason: 'High-SNR fast-track: official special program / livestream announcement',
    };
  }

  const hasTicketCue = CONCERT_TICKET_CUES.some((cue) => snippet.includes(cue));
  const hasConcertCue = CONCERT_EVENT_CUES.some((cue) => snippet.includes(cue));
  if (hasTicketCue || (hasConcertCue && /(?:票|预约|场馆|演出时间)/.test(fullPreview))) {
    return {
      relevant: true,
      fastTracked: true,
      usedFastSlot: false,
      candidateType: 'concert_ticket',
      reason: 'High-SNR fast-track: concert / FES / offline ticket announcement',
    };
  }

  const lotteryCheck = evaluateLotteryPrizeTier(fullPreview);
  if (lotteryCheck.isLottery) {
    if (lotteryCheck.isHighValue) {
      return {
        relevant: true,
        fastTracked: true,
        usedFastSlot: false,
        candidateType: 'curated_lottery',
        reason: `High-SNR fast-track: curated official lottery (${lotteryCheck.prizes.join(', ')})`,
      };
    }
    return {
      relevant: false,
      fastTracked: false,
      usedFastSlot: false,
      candidateType: 'noise',
      reason: 'Filtered low-value filler giveaway without high-tier prizes',
    };
  }

  if (ROUTINE_NOISE_CUES.some((cue) => snippet.includes(cue))) {
    return {
      relevant: false,
      fastTracked: false,
      usedFastSlot: false,
      candidateType: 'noise',
      reason: 'Routine wallpaper / fanart / sticker share noise',
    };
  }

  return {
    relevant: false,
    fastTracked: false,
    usedFastSlot: false,
    candidateType: 'noise',
    reason: 'No high-value ACG signal matched deterministic fast-track',
  };
}

/**
 * Deterministic Stage-2 intelligence extractor (used both as offline fallback and merged with `chat` LLM output).
 */
export function extractDeterministicIntelligence(
  item: NormalizedAcgFeedItem,
  options: { bilibiliUid?: string; now?: Date } = {},
): ExtractedAcgIntelligence | null {
  const now = options.now ?? new Date();
  const combined = `${item.title}\n${item.content}`;
  const codes = extractRedemptionCodes(combined);
  const timestamps = extractAcgTimestamps(combined, now);
  const deeplinkUrl = buildBilibiliDeepLink({
    sourceUrl: item.sourceUrl,
    guid: item.guid,
    dynamicId: item.dynamicId,
    content: combined,
    bilibiliUid: item.authorUid ?? options.bilibiliUid,
  });
  const lottery = evaluateLotteryPrizeTier(combined);
  const location = extractConcertLocation(combined);

  const isLivestream = LIVESTREAM_CUES.some((cue) => combined.includes(cue));
  const isConcertTicket =
    CONCERT_TICKET_CUES.some((cue) => combined.includes(cue)) ||
    (CONCERT_EVENT_CUES.some((cue) => combined.includes(cue)) &&
      Boolean(timestamps.ticketSaleAt || timestamps.reservationAt || combined.includes('开票')));

  let eventType: AcgEventType | null = null;
  if (codes.length > 0) {
    eventType = isLivestream ? 'livestream' : 'redemption_code';
  } else if (isConcertTicket) {
    eventType = 'concert_ticket';
  } else if (lottery.isHighValue) {
    eventType = 'curated_lottery';
  } else if (isLivestream) {
    eventType = 'livestream';
  }

  if (!eventType) {
    return null;
  }

  return {
    eventType,
    title: item.title,
    codes,
    ...(timestamps.deadlineAt ? { deadlineAt: timestamps.deadlineAt } : {}),
    ...(timestamps.ticketSaleAt
      ? { ticketSaleAt: timestamps.ticketSaleAt }
      : eventType === 'concert_ticket' && timestamps.eventAt && !timestamps.reservationAt
        ? { ticketSaleAt: timestamps.eventAt }
        : {}),
    ...(timestamps.reservationAt ? { reservationAt: timestamps.reservationAt } : {}),
    ...(location ? { location } : {}),
    ...(deeplinkUrl ? { deeplinkUrl } : {}),
    prizes: lottery.prizes,
    isHighValueLottery: lottery.isHighValue,
  };
}
