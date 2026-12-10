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

  constructor(ctx: Context) {
    super(ctx, KIMINO_SERVICES.CHANNELS);
    this.seedAllowlistsFromConfig();

    ctx.effect(() => {
      const disposeConfigListener = ctx.on('kimino/config-reloaded', () => {
        this.seedAllowlistsFromConfig();
      });
      return () => {
        disposeConfigListener();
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
    const adapter = this.adapters.get(channel);
    if (adapter?.isSenderAllowed?.(senderId)) {
      return true;
    }
    return this.allowlists.get(channel)?.has(senderId) ?? false;
  }

  allowSender(channel: ChannelId, senderId: string): void {
    let set = this.allowlists.get(channel);
    if (!set) {
      set = new Set<string>();
      this.allowlists.set(channel, set);
    }
    set.add(senderId);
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

  private seedAllowlistsFromConfig(): void {
    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    if (!cfg) {
      return;
    }
    for (const id of cfg.channels.feishu.allowedSenderIds) {
      this.allowSender('feishu', id);
    }
    for (const id of cfg.channels.telegram.allowedSenderIds) {
      this.allowSender('telegram', id);
    }
    for (const id of cfg.channels.weixinOfficial.allowedSenderIds) {
      this.allowSender('weixin-official', id);
    }
    for (const id of cfg.channels.qqOfficial.allowedSenderIds) {
      this.allowSender('qq-official', id);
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
