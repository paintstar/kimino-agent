import { createHash } from 'node:crypto';

export const TELEGRAM_MAX_CALLBACK_DATA_BYTES = 64;
const DIRECT_PREFIX = 'ka:';
const HASH_PREFIX = 'kah:';
const MAX_OVERFLOW_ENTRIES = 512;

export interface DecodedTelegramApprovalCallback {
  ticketToken: string;
  optionKey: string;
}

/**
 * Encodes `(ticketToken, optionKey)` within Telegram's strict 64-byte `callback_data` limit.
 * Standard `apr_<32>` tokens + short option keys fit statelessly in `ka:<token>:<optionKey>` (~50 bytes);
 * oversized custom keys fall back to a bounded in-memory digest registry (`kah:<16hex>`).
 */
export class TelegramCallbackCodec {
  private readonly overflowRegistry = new Map<string, DecodedTelegramApprovalCallback>();

  encode(ticketToken: string, optionKey: string): string {
    if (!ticketToken.includes(':') && !optionKey.includes(':')) {
      const direct = `${DIRECT_PREFIX}${ticketToken}:${optionKey}`;
      if (Buffer.byteLength(direct, 'utf8') <= TELEGRAM_MAX_CALLBACK_DATA_BYTES) {
        return direct;
      }
    }

    const digest = createHash('sha256')
      .update(`${ticketToken}\0${optionKey}`)
      .digest('hex')
      .slice(0, 16);

    if (this.overflowRegistry.size >= MAX_OVERFLOW_ENTRIES) {
      const oldestKey = this.overflowRegistry.keys().next().value;
      if (oldestKey !== undefined) {
        this.overflowRegistry.delete(oldestKey);
      }
    }
    this.overflowRegistry.set(digest, { ticketToken, optionKey });
    return `${HASH_PREFIX}${digest}`;
  }

  decode(data: string): DecodedTelegramApprovalCallback | undefined {
    if (data.startsWith(DIRECT_PREFIX)) {
      const body = data.slice(DIRECT_PREFIX.length);
      const sepIdx = body.indexOf(':');
      if (sepIdx <= 0 || sepIdx >= body.length - 1) {
        return undefined;
      }
      const ticketToken = body.slice(0, sepIdx);
      const optionKey = body.slice(sepIdx + 1);
      return { ticketToken, optionKey };
    }

    if (data.startsWith(HASH_PREFIX)) {
      const digest = data.slice(HASH_PREFIX.length);
      return this.overflowRegistry.get(digest);
    }

    return undefined;
  }

  clear(): void {
    this.overflowRegistry.clear();
  }
}
