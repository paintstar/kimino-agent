import { randomInt } from 'node:crypto';
import { Context, Service } from 'cordis';
import type {
  ChannelAdapter,
  ChannelRegistryService,
  OutboundChannelMessage,
  OutboundSendResult,
  PairingChallenge,
} from '../contracts/channels.js';
import type { ChannelId } from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';

interface StoredPairingChallenge extends PairingChallenge {
  expiresAtMs: number;
}

export type ExtraAllowlistProvider = (channel: ChannelId) => Iterable<string>;

export interface DefaultChannelRegistryOptions {
  extraAllowlistProvider?: ExtraAllowlistProvider;
}

/**
 * Default Cordis `Service` implementing `kimino.channels` — manages channel adapter
 * registration, sender allowlisting, and cryptographic 6-digit pairing challenges.
 */
export class DefaultChannelRegistryService
  extends Service
  implements ChannelRegistryService
{
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly allowlists = new Map<ChannelId, Set<string>>();
  private readonly pairingChallenges = new Map<string, StoredPairingChallenge>();
  private extraAllowlistProvider: ExtraAllowlistProvider | undefined;

  constructor(ctx: Context, options: DefaultChannelRegistryOptions = {}) {
    super(ctx, KIMINO_SERVICES.CHANNELS);
    this.extraAllowlistProvider = options.extraAllowlistProvider;
    this.syncAllowlistsFromConfig();

    ctx.effect(() => {
      const disposeConfigListener = ctx.on('kimino/config-reloaded', () => {
        this.syncAllowlistsFromConfig();
      });
      return () => {
        disposeConfigListener();
        this.extraAllowlistProvider = undefined;
        this.adapters.clear();
        this.allowlists.clear();
        this.pairingChallenges.clear();
      };
    }, 'kimino.channels:cleanup');
  }

  registerAdapter(adapter: ChannelAdapter): () => void {
    this.adapters.set(adapter.channelId, adapter);
    this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportHealthy(`channel:${adapter.channelId}`);

    return () => {
      const current = this.adapters.get(adapter.channelId);
      if (current === adapter) {
        this.adapters.delete(adapter.channelId);
        this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportStopped(`channel:${adapter.channelId}`);
      }
    };
  }

  unregisterAdapter(channelId: ChannelId): boolean {
    const existed = this.adapters.delete(channelId);
    if (existed) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportStopped(`channel:${channelId}`);
    }
    return existed;
  }

  getAdapter(channelId: ChannelId): ChannelAdapter | undefined {
    return this.adapters.get(channelId);
  }

  listAdapters(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  async send(message: OutboundChannelMessage): Promise<OutboundSendResult> {
    const adapter = this.adapters.get(message.channel);
    if (!adapter) {
      throw new Error(`Channel adapter "${message.channel}" is not registered`);
    }
    return adapter.sendMessage(message);
  }

  isSenderAllowed(channel: ChannelId, senderId: string): boolean {
    if (channel === 'cli' || channel === 'webui') {
      return true;
    }
    if (this.allowlists.get(channel)?.has(senderId)) {
      return true;
    }
    const adapter = this.adapters.get(channel);
    if (adapter?.isSenderAllowed?.(senderId)) {
      return true;
    }
    return false;
  }

  allowSender(channel: ChannelId, senderId: string): void {
    if (!senderId) {
      return;
    }
    let set = this.allowlists.get(channel);
    if (!set) {
      set = new Set<string>();
      this.allowlists.set(channel, set);
    }
    set.add(senderId);
  }

  revokeSender(channel: ChannelId, senderId: string): boolean {
    return this.allowlists.get(channel)?.delete(senderId) ?? false;
  }

  replaceAllowlist(channel: ChannelId, senderIds: Iterable<string>): void {
    const next = new Set<string>();
    for (const id of senderIds) {
      if (typeof id === 'string' && id.length > 0) {
        next.add(id);
      }
    }
    this.allowlists.set(channel, next);
  }

  listAllowedSenders(channel: ChannelId): string[] {
    const set = this.allowlists.get(channel);
    return set ? Array.from(set) : [];
  }

  setExtraAllowlistProvider(provider: ExtraAllowlistProvider | undefined): void {
    this.extraAllowlistProvider = provider;
    this.syncAllowlistsFromConfig();
  }

  issuePairingChallenge(
    channel: ChannelId,
    senderId: string,
    ttlSeconds: number = 600,
  ): PairingChallenge {
    this.pruneExpiredChallenges();
    const code = String(randomInt(100_000, 1_000_000));
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    const challenge: StoredPairingChallenge = {
      channel,
      senderId,
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    this.pairingChallenges.set(`${channel}:${code}`, challenge);
    return {
      channel: challenge.channel,
      senderId: challenge.senderId,
      code: challenge.code,
      expiresAt: challenge.expiresAt,
    };
  }

  approvePairingCode(channel: ChannelId, code: string): { senderId: string } | undefined {
    this.pruneExpiredChallenges();
    const key = `${channel}:${code.trim()}`;
    const challenge = this.pairingChallenges.get(key);
    if (!challenge) {
      return undefined;
    }
    this.pairingChallenges.delete(key);
    this.allowSender(channel, challenge.senderId);
    return { senderId: challenge.senderId };
  }

  private syncAllowlistsFromConfig(): void {
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    if (!cfg) {
      return;
    }
    const channelEntries: ReadonlyArray<readonly [ChannelId, readonly string[]]> = [
      ['feishu', cfg.channels.feishu.allowedSenderIds],
      ['telegram', cfg.channels.telegram.allowedSenderIds],
      ['weixin-official', cfg.channels.weixinOfficial.allowedSenderIds],
      ['qq-official', cfg.channels.qqOfficial.allowedSenderIds],
    ];
    for (const [channel, configSenderIds] of channelEntries) {
      const extra = this.extraAllowlistProvider?.(channel);
      if (extra) {
        this.replaceAllowlist(channel, [...configSenderIds, ...extra]);
      } else {
        this.replaceAllowlist(channel, configSenderIds);
      }
    }
  }

  private pruneExpiredChallenges(): void {
    const now = Date.now();
    for (const [key, entry] of this.pairingChallenges.entries()) {
      if (entry.expiresAtMs <= now) {
        this.pairingChallenges.delete(key);
      }
    }
  }
}
