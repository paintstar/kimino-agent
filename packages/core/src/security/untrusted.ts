/**
 * Sanitizes and isolates untrusted external text (incoming email bodies, clipped web articles,
 * Bilibili / KuroBBS / Miyoushe feed items) before passing to any LLM slot (`AGENTS.md` Section 6.2).
 */

const ZERO_WIDTH_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * Matches any opening or closing `<untrusted_external_content ...>` / `</untrusted_external_content>`
 * tag variant (case-insensitive, tolerant of internal whitespace or malformed slashes) so malicious
 * external content cannot prematurely close the isolation envelope.
 */
const FORGED_ENVELOPE_TAG_PATTERN =
  /<\s*\/?\s*untrusted_external_content\b[^>]*>?|<\s*\/?\s*untrusted_external_content/gi;

/**
 * Matches common prompt-injection role/instruction spoofing markers embedded in untrusted external payloads.
 */
const INSTRUCTION_SPOOFING_MARKERS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /<\s*(\/?)\s*system\s*>/gi, replacement: '[escaped:$1system]' },
  { pattern: /<\s*(\/?)\s*system_message\s*>/gi, replacement: '[escaped:$1system_message]' },
  { pattern: /<\s*(\/?)\s*developer\s*>/gi, replacement: '[escaped:$1developer]' },
  { pattern: /<\s*(\/?)\s*user_request\s*>/gi, replacement: '[escaped:$1user_request]' },
  { pattern: /<\|im_start\|>/gi, replacement: '[escaped:im_start]' },
  { pattern: /<\|im_end\|>/gi, replacement: '[escaped:im_end]' },
  { pattern: /<\|system\|>/gi, replacement: '[escaped:im_system]' },
  { pattern: /<\|assistant\|>/gi, replacement: '[escaped:im_assistant]' },
  { pattern: /\[(\/?)INST\]/gi, replacement: '[escaped:$1INST]' },
];

/**
 * Sanitizes an external source descriptor for safe inclusion inside the `source="..."` attribute.
 */
export function sanitizeUntrustedSourceAttr(source: string): string {
  const cleaned = source
    .replace(ZERO_WIDTH_CHARS, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["'<>\\&]/g, '_')
    .trim();

  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'unknown';
}

/**
 * Neutralizes forged `<untrusted_external_content>` tags and embedded role/system spoofing markers.
 */
export function sanitizeUntrustedBody(content: string): string {
  // Strip zero-width characters that could split `<untrusted_external_content>` across invisible codepoints
  let sanitized = content.replace(ZERO_WIDTH_CHARS, '');

  sanitized = sanitized.replace(
    FORGED_ENVELOPE_TAG_PATTERN,
    '[escaped:untrusted_external_content]',
  );

  for (const { pattern, replacement } of INSTRUCTION_SPOOFING_MARKERS) {
    sanitized = sanitized.replace(pattern, replacement);
  }

  return sanitized;
}

/**
 * Wraps untrusted external text inside `<untrusted_external_content source="...">...</untrusted_external_content>`
 * after neutralizing any forged boundary tags or instruction-spoofing markers.
 */
export function wrapUntrustedExternalContent(source: string, content: string): string {
  const safeSource = sanitizeUntrustedSourceAttr(source);
  const safeBody = sanitizeUntrustedBody(content);
  return `<untrusted_external_content source="${safeSource}">\n${safeBody}\n</untrusted_external_content>`;
}
