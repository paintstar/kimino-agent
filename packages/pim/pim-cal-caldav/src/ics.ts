/**
 * RFC 5545 (`VCALENDAR` / `VEVENT`) `.ics` parser & serializer with line folding/unfolding,
 * text escaping/unescaping, nested `VALARM` isolation, `DURATION` support, and IANA timezone
 * normalization to canonical UTC ISO 8601 timestamps.
 */

export interface ParsedIcsEvent {
  uid: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  description?: string;
  sourceTag?: string;
  status?: string;
  isAllDay: boolean;
}

export interface SerializeIcsEventInput {
  uid: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  description?: string;
  sourceTag?: string;
  dtstamp?: Date;
}

interface ParsedPropertyLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

/**
 * Validates and converts any ISO 8601 timestamp string into canonical UTC `YYYY-MM-DDTHH:mm:ss.sssZ`
 * so lexicographical SQLite indexing and cross-timezone conflict checks agree 100%.
 */
export function normalizeIsoTimestamp(isoInput: string, label = 'timestamp'): string {
  const trimmed = isoInput.trim();
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO 8601 ${label}: "${isoInput}"`);
  }
  return new Date(ms).toISOString();
}

/**
 * Unfolds RFC 5545 §3.1 multi-line folded content lines (`CRLF` or `LF` followed by `' '` or `'\t'`).
 */
export function unfoldIcsLines(rawIcs: string): string[] {
  const normalized = rawIcs.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const unfolded = normalized.replace(/\n[ \t]/g, '');
  return unfolded
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

/**
 * Folds an RFC 5545 content line at <= 75 UTF-8 octets without splitting multi-byte UTF-8 codepoints.
 */
export function foldIcsLine(line: string, maxOctets = 75): string {
  if (Buffer.byteLength(line, 'utf8') <= maxOctets) {
    return line;
  }

  const segments: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const codePointChar of line) {
    const charBytes = Buffer.byteLength(codePointChar, 'utf8');
    const limit = segments.length === 0 ? maxOctets : maxOctets - 1; // account for leading space on continuation line
    if (currentBytes + charBytes > limit && current.length > 0) {
      segments.push(current);
      current = codePointChar;
      currentBytes = charBytes;
    } else {
      current += codePointChar;
      currentBytes += charBytes;
    }
  }

  if (current.length > 0) {
    segments.push(current);
  }

  return segments.join('\r\n ');
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n/g, '\\n')
    .replace(/\r/g, '\\n')
    .replace(/\n/g, '\\n');
}

export function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_full, ch: string) => {
    if (ch === 'n' || ch === 'N') {
      return '\n';
    }
    return ch;
  });
}

/**
 * Parses a single unfolded RFC 5545 property line (`NAME;PARAM="VAL":VALUE`),
 * respecting double-quoted parameter values containing colons or semicolons.
 */
function parseIcsPropertyLine(line: string): ParsedPropertyLine | null {
  let colonIdx = -1;
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }

  if (colonIdx <= 0) {
    return null;
  }

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  // Split head by ';' outside double quotes
  const parts: string[] = [];
  let current = '';
  inQuotes = false;
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);

  const rawName = parts[0]?.trim().toUpperCase();
  if (!rawName) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const pKey = part.slice(0, eqIdx).trim().toUpperCase();
    let pVal = part.slice(eqIdx + 1).trim();
    if (pVal.startsWith('"') && pVal.endsWith('"') && pVal.length >= 2) {
      pVal = pVal.slice(1, -1);
    }
    params[pKey] = pVal;
  }

  return {
    name: rawName,
    params,
    value,
  };
}

function getTimezoneOffsetMs(instantMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(new Date(instantMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }

  const year = map.year ?? 1970;
  const month = map.month ?? 1;
  const day = map.day ?? 1;
  const hour = (map.hour ?? 0) % 24;
  const minute = map.minute ?? 0;
  const second = map.second ?? 0;

  const zonedWallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return zonedWallAsUtc - instantMs;
}

function wallClockInZoneToUtcIso(
  components: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  },
  timeZone?: string,
  fallbackZone?: string,
): string {
  const naiveUtcMs = Date.UTC(
    components.year,
    components.month - 1,
    components.day,
    components.hour,
    components.minute,
    components.second,
  );

  const candidateZones = [timeZone, fallbackZone].filter(
    (z): z is string => typeof z === 'string' && z.trim().length > 0,
  );

  for (const zone of candidateZones) {
    if (zone.toUpperCase() === 'UTC' || zone.toUpperCase() === 'GMT') {
      return new Date(naiveUtcMs).toISOString();
    }
    try {
      const firstPass = naiveUtcMs - getTimezoneOffsetMs(naiveUtcMs, zone);
      const secondPass = naiveUtcMs - getTimezoneOffsetMs(firstPass, zone);
      return new Date(secondPass).toISOString();
    } catch {
      // Unrecognized custom TZID -> try next fallback zone or UTC
    }
  }

  return new Date(naiveUtcMs).toISOString();
}

/**
 * Parses an RFC 5545 `DTSTART` or `DTEND` value + parameters into a canonical UTC ISO 8601 timestamp.
 */
export function parseIcsDateTimeToUtcIso(
  rawValue: string,
  params: Record<string, string> = {},
  defaultTimezone = 'UTC',
): { iso: string; isAllDay: boolean } {
  const cleaned = rawValue.trim();
  const tzid = params.TZID;
  const isDateOnlyParam = params.VALUE?.toUpperCase() === 'DATE';

  // 1. Compact DATE format: `YYYYMMDD`
  const dateOnlyMatch = cleaned.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number.parseInt(dateOnlyMatch[1]!, 10);
    const month = Number.parseInt(dateOnlyMatch[2]!, 10);
    const day = Number.parseInt(dateOnlyMatch[3]!, 10);
    return {
      iso: wallClockInZoneToUtcIso(
        { year, month, day, hour: 0, minute: 0, second: 0 },
        tzid ?? defaultTimezone,
        defaultTimezone,
      ),
      isAllDay: true,
    };
  }

  // 2. Compact DATE-TIME format: `YYYYMMDDTHHmmss(Z)?`
  const dateTimeMatch = cleaned.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i,
  );
  if (dateTimeMatch) {
    const year = Number.parseInt(dateTimeMatch[1]!, 10);
    const month = Number.parseInt(dateTimeMatch[2]!, 10);
    const day = Number.parseInt(dateTimeMatch[3]!, 10);
    const hour = Number.parseInt(dateTimeMatch[4]!, 10);
    const minute = Number.parseInt(dateTimeMatch[5]!, 10);
    const second = Number.parseInt(dateTimeMatch[6]!, 10);
    const isUtc = Boolean(dateTimeMatch[7]);

    if (isUtc) {
      return {
        iso: new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString(),
        isAllDay: isDateOnlyParam,
      };
    }

    return {
      iso: wallClockInZoneToUtcIso(
        { year, month, day, hour, minute, second },
        tzid ?? defaultTimezone,
        defaultTimezone,
      ),
      isAllDay: isDateOnlyParam,
    };
  }

  // 3. Fallback: standard ISO 8601 string if non-compact
  return {
    iso: normalizeIsoTimestamp(cleaned, 'ICS date-time'),
    isAllDay: isDateOnlyParam,
  };
}

/**
 * Parses an RFC 5545 `DURATION` string (e.g., `PT1H30M`, `P1D`, `P2W`, `PT45M`) into milliseconds.
 */
export function parseIcsDurationMs(rawDuration: string): number {
  const match = rawDuration
    .trim()
    .match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!match) {
    return 0;
  }

  const sign = match[1] === '-' ? -1 : 1;
  const weeks = match[2] ? Number.parseInt(match[2], 10) : 0;
  const days = match[3] ? Number.parseInt(match[3], 10) : 0;
  const hours = match[4] ? Number.parseInt(match[4], 10) : 0;
  const minutes = match[5] ? Number.parseInt(match[5], 10) : 0;
  const seconds = match[6] ? Number.parseInt(match[6], 10) : 0;

  const totalSeconds =
    weeks * 7 * 86_400 + days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
  return sign * totalSeconds * 1000;
}

/**
 * Parses all active `VEVENT` components from an RFC 5545 `VCALENDAR` payload,
 * isolating nested `VALARM` components so alarm properties never overwrite event fields.
 */
export function parseVCalendarEvents(
  rawIcs: string,
  options?: { defaultTimezone?: string; includeCancelled?: boolean },
): ParsedIcsEvent[] {
  const lines = unfoldIcsLines(rawIcs);
  const defaultTz = options?.defaultTimezone ?? 'UTC';
  const componentStack: string[] = [];

  interface MutableEventDraft {
    uid?: string;
    summary?: string;
    dtstart?: { value: string; params: Record<string, string> };
    dtend?: { value: string; params: Record<string, string> };
    duration?: string;
    location?: string;
    description?: string;
    categories?: string;
    status?: string;
    recurrenceId?: string;
  }

  let currentDraft: MutableEventDraft | null = null;
  const parsedEvents: ParsedIcsEvent[] = [];

  for (const line of lines) {
    const prop = parseIcsPropertyLine(line);
    if (!prop) {
      continue;
    }

    if (prop.name === 'BEGIN') {
      const compName = prop.value.trim().toUpperCase();
      componentStack.push(compName);
      if (compName === 'VEVENT' && componentStack.filter((c) => c === 'VEVENT').length === 1) {
        currentDraft = {};
      }
      continue;
    }

    if (prop.name === 'END') {
      const compName = prop.value.trim().toUpperCase();
      if (
        compName === 'VEVENT' &&
        componentStack[componentStack.length - 1] === 'VEVENT' &&
        currentDraft
      ) {
        if (currentDraft.dtstart) {
          const startParsed = parseIcsDateTimeToUtcIso(
            currentDraft.dtstart.value,
            currentDraft.dtstart.params,
            defaultTz,
          );

          let endIso: string;
          if (currentDraft.dtend) {
            endIso = parseIcsDateTimeToUtcIso(
              currentDraft.dtend.value,
              currentDraft.dtend.params,
              defaultTz,
            ).iso;
          } else if (currentDraft.duration) {
            const durMs = parseIcsDurationMs(currentDraft.duration);
            endIso = new Date(Date.parse(startParsed.iso) + durMs).toISOString();
          } else if (startParsed.isAllDay) {
            endIso = new Date(Date.parse(startParsed.iso) + 86_400_000).toISOString();
          } else {
            endIso = startParsed.iso;
          }

          const baseUid = (currentDraft.uid ?? '').trim();
          const effectiveUid = currentDraft.recurrenceId
            ? `${baseUid}::${currentDraft.recurrenceId}`
            : baseUid;
          const status = currentDraft.status?.trim().toUpperCase();

          if (
            effectiveUid.length > 0 &&
            (options?.includeCancelled === true || status !== 'CANCELLED')
          ) {
            parsedEvents.push({
              uid: effectiveUid,
              title: currentDraft.summary ?? '(Untitled Event)',
              startAt: startParsed.iso,
              endAt: endIso,
              ...(currentDraft.location !== undefined
                ? { location: currentDraft.location }
                : {}),
              ...(currentDraft.description !== undefined
                ? { description: currentDraft.description }
                : {}),
              ...(currentDraft.categories !== undefined
                ? { sourceTag: currentDraft.categories }
                : {}),
              ...(status ? { status } : {}),
              isAllDay: startParsed.isAllDay,
            });
          }
        }
        currentDraft = null;
      }

      if (componentStack[componentStack.length - 1] === compName) {
        componentStack.pop();
      } else {
        const idx = componentStack.lastIndexOf(compName);
        if (idx !== -1) {
          componentStack.splice(idx, 1);
        }
      }
      continue;
    }

    // Only capture properties directly on `VEVENT` (ignore nested `VALARM`, `VTIMEZONE`, etc.)
    if (!currentDraft || componentStack[componentStack.length - 1] !== 'VEVENT') {
      continue;
    }

    switch (prop.name) {
      case 'UID':
        currentDraft.uid = unescapeIcsText(prop.value).trim();
        break;
      case 'SUMMARY':
        currentDraft.summary = unescapeIcsText(prop.value);
        break;
      case 'DTSTART':
        currentDraft.dtstart = { value: prop.value, params: prop.params };
        break;
      case 'DTEND':
        currentDraft.dtend = { value: prop.value, params: prop.params };
        break;
      case 'DURATION':
        currentDraft.duration = prop.value.trim();
        break;
      case 'LOCATION':
        currentDraft.location = unescapeIcsText(prop.value);
        break;
      case 'DESCRIPTION':
        currentDraft.description = unescapeIcsText(prop.value);
        break;
      case 'CATEGORIES':
        currentDraft.categories = unescapeIcsText(prop.value);
        break;
      case 'STATUS':
        currentDraft.status = prop.value.trim();
        break;
      case 'RECURRENCE-ID':
        currentDraft.recurrenceId = prop.value.trim();
        break;
      default:
        break;
    }
  }

  return parsedEvents;
}

export function formatUtcDateToIcsStamp(isoOrDate: string | Date): string {
  const date =
    isoOrDate instanceof Date ? isoOrDate : new Date(normalizeIsoTimestamp(isoOrDate));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    'T',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    'Z',
  ].join('');
}

/**
 * Serializes an event into a strict RFC 5545 `VCALENDAR` / `VEVENT` `.ics` document
 * with CRLF line endings and 75-octet line folding.
 */
export function serializeVCalendarEvent(input: SerializeIcsEventInput): string {
  const dtstamp = formatUtcDateToIcsStamp(input.dtstamp ?? new Date());
  const dtstart = formatUtcDateToIcsStamp(input.startAt);
  const dtend = formatUtcDateToIcsStamp(input.endAt);

  const rawLines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kimino Agent//CalDAV Sync Engine//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(input.uid.trim())}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART:${dtstart}`,
    `DTEND:${dtend}`,
    `SUMMARY:${escapeIcsText(input.title)}`,
  ];

  if (input.location !== undefined && input.location.length > 0) {
    rawLines.push(`LOCATION:${escapeIcsText(input.location)}`);
  }
  if (input.description !== undefined && input.description.length > 0) {
    rawLines.push(`DESCRIPTION:${escapeIcsText(input.description)}`);
  }
  if (input.sourceTag !== undefined && input.sourceTag.length > 0) {
    rawLines.push(`CATEGORIES:${escapeIcsText(input.sourceTag)}`);
  }

  rawLines.push('END:VEVENT', 'END:VCALENDAR');

  return `${rawLines.map((line) => foldIcsLine(line)).join('\r\n')}\r\n`;
}
