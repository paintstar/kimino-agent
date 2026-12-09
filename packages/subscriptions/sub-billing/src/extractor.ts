import type { BillingCycle } from '@kimino/core';
import type { ExtractedInvoiceSubscription, InvoiceMailInput } from './types.js';

const KNOWN_SERVICES: ReadonlyArray<{ pattern: RegExp; canonical: string }> = [
  { pattern: /claude\s*pro|anthropic/i, canonical: 'Claude Pro' },
  { pattern: /chatgpt\s*plus|openai\s*plus/i, canonical: 'ChatGPT Plus' },
  { pattern: /github\s*copilot/i, canonical: 'GitHub Copilot' },
  { pattern: /cursor\s*pro/i, canonical: 'Cursor Pro' },
  { pattern: /icloud\+|icloud\s*storage|apple\s*icloud/i, canonical: 'iCloud+' },
  { pattern: /apple\s*music/i, canonical: 'Apple Music' },
  { pattern: /apple\s*one/i, canonical: 'Apple One' },
  { pattern: /youtube\s*premium/i, canonical: 'YouTube Premium' },
  { pattern: /netflix/i, canonical: 'Netflix' },
  { pattern: /spotify/i, canonical: 'Spotify' },
  { pattern: /bilibili\s*大会员|哔哩哔哩大会员|大会员续费/i, canonical: '哔哩哔哩大会员' },
  { pattern: /1password/i, canonical: '1Password' },
  { pattern: /notion/i, canonical: 'Notion' },
  { pattern: /vercel/i, canonical: 'Vercel Pro' },
  { pattern: /cloudflare/i, canonical: 'Cloudflare' },
  { pattern: /tailscale/i, canonical: 'Tailscale' },
  { pattern: /raycast/i, canonical: 'Raycast Pro' },
  { pattern: /obsidian\s*sync/i, canonical: 'Obsidian Sync' },
  { pattern: /飞书|feishu|lark/i, canonical: 'Feishu Pro' },
  { pattern: /百度网盘|baidu\s*netdisk/i, canonical: '百度网盘超级会员' },
  { pattern: /京东\s*plus/i, canonical: '京东 PLUS 会员' },
];

export function addBillingCycleMonths(anchorIsoOrYmd: string, cycle: BillingCycle): string {
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(anchorIsoOrYmd.trim());
  const parsedMs = isDateOnly
    ? Date.parse(`${anchorIsoOrYmd.trim()}T00:00:00.000Z`)
    : Date.parse(anchorIsoOrYmd.trim());

  if (Number.isNaN(parsedMs)) {
    throw new Error(`Invalid billing date: "${anchorIsoOrYmd}"`);
  }

  const base = new Date(parsedMs);
  const monthsToAdd = cycle === 'monthly' ? 1 : cycle === 'quarterly' ? 3 : 12;

  const totalMonths = base.getUTCFullYear() * 12 + base.getUTCMonth() + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(base.getUTCDate(), maxDay);

  const rolled = new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );

  if (isDateOnly) {
    return rolled.toISOString().slice(0, 10);
  }
  return rolled.toISOString();
}

function inferServiceName(invoice: InvoiceMailInput): string | undefined {
  const combined = `${invoice.subject}\n${invoice.fromAddr ?? ''}\n${invoice.body.slice(0, 600)}`;
  for (const { pattern, canonical } of KNOWN_SERVICES) {
    if (pattern.test(combined)) {
      return canonical;
    }
  }

  // Extract from subject patterns like `[Receipt] Your Acme Cloud subscription` or `【账单】某某会员自动续费通知`
  const cnBracket = invoice.subject.match(/【([^】]{2,24})】/);
  if (cnBracket?.[1] && !/^(?:账单|发票|收据|续费|扣款|通知)$/.test(cnBracket[1].trim())) {
    return cnBracket[1].trim();
  }

  const receiptFor = combined.match(
    /(?:receipt\s+from|invoice\s+from|subscription\s+(?:to|for)|服务名称\s*[:：]|订阅项目\s*[:：]|商户名称\s*[:：])\s*([A-Za-z0-9\u4e00-\u9fa5+_.\- ]{2,36})/i,
  );
  if (receiptFor?.[1]) {
    return receiptFor[1].trim().replace(/\s+(?:receipt|invoice|subscription)$/i, '').trim();
  }

  if (invoice.fromAddr) {
    const displayMatch = invoice.fromAddr.match(/^"?([^"<@]{2,32})"?\s*</);
    if (displayMatch?.[1]) {
      return displayMatch[1].replace(/\b(?:billing|noreply|no-reply|support|payments)\b/gi, '').trim() || undefined;
    }
    const domainMatch = invoice.fromAddr.match(/@([a-z0-9-]+)\./i);
    if (domainMatch?.[1] && !/^(gmail|icloud|qq|163|outlook|hotmail)$/.test(domainMatch[1].toLowerCase())) {
      const name = domainMatch[1];
      return name.charAt(0).toUpperCase() + name.slice(1);
    }
  }

  return undefined;
}

function inferAmountAndCurrency(text: string): { amount: number; currency: string } | null {
  const patterns: ReadonlyArray<{ regex: RegExp; currencyGroup?: number; amountGroup: number; fixedCurrency?: string }> = [
    // Explicit ISO code prefix: `USD 20.00`, `CNY 68`, `JPY 1,200`, `HKD 78.00`
    {
      regex: /\b(USD|CNY|RMB|EUR|JPY|HKD|GBP|TWD|SGD|CAD|AUD)\s*\$?\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/i,
      currencyGroup: 1,
      amountGroup: 2,
    },
    // Explicit ISO code suffix: `20.00 USD`, `68.00 CNY`
    {
      regex: /([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*(USD|CNY|RMB|EUR|JPY|HKD|GBP|TWD|SGD|CAD|AUD)\b/i,
      amountGroup: 1,
      currencyGroup: 2,
    },
    // `HK$ 78.00` / `US$ 20.00`
    {
      regex: /\bHK\$\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/i,
      amountGroup: 1,
      fixedCurrency: 'HKD',
    },
    {
      regex: /\bUS\$\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/i,
      amountGroup: 1,
      fixedCurrency: 'USD',
    },
    // Dollar symbol `$20.00`
    {
      regex: /(?:^|[\s:：(（])\$([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/m,
      amountGroup: 1,
      fixedCurrency: 'USD',
    },
    // Euro symbol `€9.99`
    {
      regex: /€\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/,
      amountGroup: 1,
      fixedCurrency: 'EUR',
    },
    // Chinese RMB: `¥68.00`, `￥198`, `人民币 68 元`, `扣款 25.00 元`
    {
      regex: /(?:人民币|[¥￥])\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)(?!\s*円)/,
      amountGroup: 1,
      fixedCurrency: 'CNY',
    },
    {
      regex: /(?:金额|扣款|支付|续费|总计|实付)\s*[:：]?\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*元/,
      amountGroup: 1,
      fixedCurrency: 'CNY',
    },
    // Japanese Yen: `1,200円`
    {
      regex: /([0-9]{1,7}(?:,[0-9]{3})*)\s*円/,
      amountGroup: 1,
      fixedCurrency: 'JPY',
    },
  ];

  for (const p of patterns) {
    const match = text.match(p.regex);
    if (!match) continue;
    const rawNum = match[p.amountGroup]?.replace(/,/g, '');
    if (!rawNum) continue;
    const amount = Number.parseFloat(rawNum);
    if (!Number.isFinite(amount) || amount <= 0) continue;

    let currency = p.fixedCurrency ?? (p.currencyGroup ? match[p.currencyGroup]?.toUpperCase() : 'CNY') ?? 'CNY';
    if (currency === 'RMB') {
      currency = 'CNY';
    }
    return { amount, currency };
  }

  return null;
}

function inferBillingCycle(text: string): BillingCycle {
  if (/(?:annual|annually|yearly|per\s+year|\/\s*yr|\/\s*year|包年|年付|年度|每年|12\s*个月)/i.test(text)) {
    return 'yearly';
  }
  if (/(?:quarterly|per\s+quarter|every\s+3\s+months|包季|季付|季度|连续包季|每季)/i.test(text)) {
    return 'quarterly';
  }
  return 'monthly';
}

function inferNextBillingDate(
  text: string,
  cycle: BillingCycle,
  receivedAtIso: string,
): string {
  // 1. Explicit next billing / renewal date in Chinese or English
  const cnNext = text.match(
    /(?:下次(?:扣款|续费|账单|计费)(?:日期|时间)?|有效期至|到期(?:日|时间))\s*[:：]?\s*(20\d{2})\s*[年/\-.]\s*(1[0-2]|0?[1-9])\s*[月/\-.]\s*(3[01]|[12]\d|0?[1-9])\s*日?/,
  );
  if (cnNext?.[1] && cnNext[2] && cnNext[3]) {
    const pad = (s: string): string => s.padStart(2, '0');
    return `${cnNext[1]}-${pad(cnNext[2])}-${pad(cnNext[3])}`;
  }

  const isoNext = text.match(
    /(?:next\s+(?:billing|renewal|payment|charge)(?:\s+date)?|renews?\s+on)\s*[:：]?\s*(20\d{2}-\d{2}-\d{2})/i,
  );
  if (isoNext?.[1]) {
    return isoNext[1];
  }

  const enMonthMap: Record<string, string> = {
    jan: '01',
    feb: '02',
    mar: '03',
    apr: '04',
    may: '05',
    jun: '06',
    jul: '07',
    aug: '08',
    sep: '09',
    oct: '10',
    nov: '11',
    dec: '12',
  };
  const enNext = text.match(
    /(?:next\s+(?:billing|renewal|payment|charge)(?:\s+date)?|renews?\s+on)\s*[:：]?\s*(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(20\d{2})/i,
  );
  if (enNext?.[1] && enNext[2] && enNext[3]) {
    const monthNum = enMonthMap[enNext[1].slice(0, 3).toLowerCase()];
    if (monthNum) {
      return `${enNext[3]}-${monthNum}-${enNext[2].padStart(2, '0')}`;
    }
  }

  // 2. Otherwise roll forward 1 billing cycle from the invoice's receivedAt date
  const anchorYmd = receivedAtIso.slice(0, 10);
  return addBillingCycleMonths(anchorYmd, cycle);
}

/**
 * Deterministic invoice extractor (used as baseline & offline fallback alongside `kimino.llm`).
 */
export function extractInvoiceDeterministically(
  invoice: InvoiceMailInput,
  now: Date = new Date(),
): ExtractedInvoiceSubscription | null {
  const combined = `${invoice.subject}\n${invoice.body}`;
  const serviceName = inferServiceName(invoice);
  const price = inferAmountAndCurrency(combined);
  if (!serviceName || !price) {
    return null;
  }

  const cycle = inferBillingCycle(combined);
  const receivedAt =
    invoice.receivedAt && !Number.isNaN(Date.parse(invoice.receivedAt))
      ? new Date(Date.parse(invoice.receivedAt)).toISOString()
      : now.toISOString();
  const nextBillingAt = inferNextBillingDate(combined, cycle, receivedAt);

  return {
    serviceName,
    amount: price.amount,
    currency: price.currency,
    cycle,
    nextBillingAt,
  };
}
