import fs from 'node:fs';
import path from 'node:path';
import {
  CHATTINESS_TIERS,
  Context,
  KIMINO_SERVICES,
  PRIORITY_TIERS,
  SOUL_EMOTION_TAGS,
  SOUL_PIXEL_STATES,
  Service,
  expandHomePath,
  type AttentionDecision,
  type AttentionGateService,
  type ChannelId,
  type ChattinessTier,
  type JsonObject,
  type KiminoConfig,
  type OutboundChannelMessage,
  type ProactiveNotificationCandidate,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';
import { z } from 'zod';
import type { SoulServiceImpl } from './soul-service.js';
import {
  atomicWriteFile,
  getLocalMinutesSinceMidnight,
  parseHhMmToMinutes,
} from './utils.js';

const ProactiveCandidateSchema = z.object({
  id: z.string().min(1),
  priority: z.enum(PRIORITY_TIERS),
  category: z.enum([
    'calendar',
    'todo',
    'mail',
    'acg',
    'feeds',
    'billing',
    'worker',
    'casual',
  ]),
  title: z.string(),
  body: z.string(),
  preferredChannel: z.string().min(1).optional(),
  emotionSticker: z.enum(SOUL_EMOTION_TAGS).optional(),
  pixelStateBadge: z.enum(SOUL_PIXEL_STATES).optional(),
  deeplinkUrl: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const DigestStorageSchema = z.object({
  items: z.array(ProactiveCandidateSchema),
  lastChatIds: z.record(z.string(), z.string()).optional(),
});

export interface AttentionGateOptions {
  config?: KiminoConfig;
  homeDir?: string;
  digestFilePath?: string;
  maxDigestSize?: number;
  now?: () => Date;
}

/**
 * Cordis `Service` implementing `kimino.attention` (`AttentionGateService`).
 *
 * Controls proactive disturbance etiquette:
 * - Chattiness dial (`0..3`)
 * - Timezone-aware quiet hours (supporting cross-midnight windows such as `23:00`~`08:30` or `00:30`~`08:30`)
 * - Consecutive unanswered casual backoff (resets immediately upon user interaction)
 * - Active channel & chat affinity routing
 * - Bounded, crash-safe persistent `DigestQueue`
 * - Listens to `'kimino/proactive-candidate'` so only `P0` penetrates quiet hours immediately
 */
export class AttentionGateServiceImpl extends Service implements AttentionGateService {
  static inject = [
    KIMINO_SERVICES.CONFIG,
    KIMINO_SERVICES.HEALTH,
    KIMINO_SERVICES.SOUL,
  ] as const;

  private readonly options: AttentionGateOptions;
  private readonly nowFn: () => Date;
  private readonly maxDigestSize: number;
  private readonly digestQueue: ProactiveNotificationCandidate[] = [];
  private readonly lastChatIdByChannel = new Map<ChannelId, string>();
  private digestWriteChain: Promise<void> = Promise.resolve();
  private lastConfiguredDefaultChattiness: ChattinessTier;

  constructor(ctx: Context, options: AttentionGateOptions = {}) {
    super(ctx, KIMINO_SERVICES.ATTENTION);
    this.options = options;
    this.nowFn = options.now ?? (() => new Date());
    this.maxDigestSize = options.maxDigestSize ?? 200;
    this.lastConfiguredDefaultChattiness = this.getConfig().attention.defaultChattiness;

    this.loadPersistedDigestSync();

    ctx.on('kimino/proactive-candidate', async (candidate) => {
      await this.handleProactiveCandidate(candidate);
    });

    ctx.effect(() => {
      const disposeConfigReload = ctx.on('kimino/config-reloaded', (nextCfg) => {
        if (nextCfg.attention.defaultChattiness !== this.lastConfiguredDefaultChattiness) {
          this.lastConfiguredDefaultChattiness = nextCfg.attention.defaultChattiness;
          void this.setChattiness(nextCfg.attention.defaultChattiness).catch(() => undefined);
        }
      });
      return () => {
        disposeConfigReload();
      };
    }, 'kimino.attention:config-reload');
  }

  getChattiness(): ChattinessTier {
    const soul = this.getSoulServiceSync();
    if (soul) {
      return soul.getRuntimeStateSync().chattiness;
    }
    return this.getConfig().attention.defaultChattiness;
  }

  async setChattiness(tier: ChattinessTier): Promise<void> {
    if (!(CHATTINESS_TIERS as readonly number[]).includes(tier)) {
      throw new RangeError(`Invalid chattiness tier: ${String(tier)} (expected 0..3)`);
    }
    const soul = this.requireSoulService();
    await soul.updateRuntimeState({ chattiness: tier });
  }

  isQuietHours(now: Date = this.nowFn()): boolean {
    const cfg = this.getConfig();
    const { enabled, start, end } = cfg.attention.quietHours;
    if (!enabled) {
      return false;
    }

    const startMin = parseHhMmToMinutes(start);
    const endMin = parseHhMmToMinutes(end);
    if (startMin === endMin) {
      return false;
    }

    const nowMin = getLocalMinutesSinceMidnight(now, cfg.timezone);
    if (startMin < endMin) {
      // Same-day window, e.g., 00:30 ~ 08:30
      return nowMin >= startMin && nowMin < endMin;
    }
    // Cross-midnight window, e.g., 23:00 ~ 08:30
    return nowMin >= startMin || nowMin < endMin;
  }

  /**
   * Records an active `(channel, chatId)` pair so proactive notifications
   * can deliver back to the exact IM conversation thread.
   */
  async recordUserChatInteraction(
    channel: ChannelId,
    chatId: string,
    timestamp: Date = this.nowFn(),
  ): Promise<void> {
    if (chatId.trim()) {
      this.lastChatIdByChannel.set(channel, chatId.trim());
      await this.persistDigestState();
    }
    await this.recordUserInteraction(channel, timestamp);
  }

  getLastKnownChatId(channel: ChannelId): string | undefined {
    return this.lastChatIdByChannel.get(channel);
  }

  async recordUserInteraction(
    channel: ChannelId,
    timestamp: Date = this.nowFn(),
  ): Promise<void> {
    const soul = this.requireSoulService();
    await soul.updateRuntimeState({
      lastActiveChannel: channel,
      lastUserInteractionAt: timestamp.toISOString(),
      unansweredCasualCount: 0,
    });
  }

  async recordProactiveSent(isCasual: boolean): Promise<void> {
    if (!isCasual) {
      return;
    }
    const soul = this.requireSoulService();
    const state = await soul.getRuntimeState();
    await soul.updateRuntimeState({
      unansweredCasualCount: state.unansweredCasualCount + 1,
    });
  }

  async evaluate(
    candidate: ProactiveNotificationCandidate,
    now: Date = this.nowFn(),
  ): Promise<AttentionDecision> {
    const cfg = this.getConfig();
    const soul = this.requireSoulService();
    const state = await soul.getRuntimeState();
    const chattiness = state.chattiness;
    const targetChannel = this.resolveTargetChannel(candidate, state.lastActiveChannel);

    // Tier 0: Strict DND — complete silence unless user initiates
    if (chattiness === 0) {
      return {
        action: 'suppress',
        reason: 'chattiness_tier_0_dnd',
      };
    }

    const isCasual = candidate.category === 'casual';
    const maxUnanswered = cfg.attention.maxUnansweredCasualCount;
    const hitCasualBackoff = isCasual && state.unansweredCasualCount >= maxUnanswered;

    // Quiet hours gate: only P0 penetrates immediately; non-P0 enqueues to DigestQueue
    // (unless casual chatter is already suppressed by unanswered backoff or Strict Butler mode)
    if (this.isQuietHours(now)) {
      if (candidate.priority === 'P0') {
        return {
          action: 'deliver_now',
          reason: 'p0_penetrates_quiet_hours',
          ...(targetChannel ? { targetChannel } : {}),
        };
      }

      if (hitCasualBackoff) {
        return {
          action: 'suppress',
          reason: 'unanswered_casual_backoff',
        };
      }

      if (isCasual && chattiness === 1) {
        return {
          action: 'suppress',
          reason: 'strict_butler_suppresses_casual',
        };
      }

      return {
        action: 'enqueue_digest',
        reason: 'quiet_hours_digest',
        ...(targetChannel ? { targetChannel } : {}),
      };
    }

    // Active daytime hours: enforce unanswered casual backoff first
    if (hitCasualBackoff) {
      return {
        action: 'suppress',
        reason: 'unanswered_casual_backoff',
      };
    }

    // Tier 1 (Strict Butler): only P0 delivers immediately; operational P1/P2 defer to digest; casual/P3 suppress
    if (chattiness === 1) {
      if (candidate.priority === 'P0') {
        return {
          action: 'deliver_now',
          reason: 'tier_1_p0_urgent',
          ...(targetChannel ? { targetChannel } : {}),
        };
      }
      if (isCasual || candidate.priority === 'P3') {
        return {
          action: 'suppress',
          reason: 'tier_1_strict_butler',
        };
      }
      return {
        action: 'enqueue_digest',
        reason: 'tier_1_defer_non_p0',
        ...(targetChannel ? { targetChannel } : {}),
      };
    }

    // Tier 2 (Balanced Partner - Default): P0/P1/P2 deliver immediately; P3 defers or suppresses casual
    if (chattiness === 2) {
      if (
        candidate.priority === 'P0' ||
        candidate.priority === 'P1' ||
        candidate.priority === 'P2'
      ) {
        return {
          action: 'deliver_now',
          reason: `tier_2_deliver_${candidate.priority.toLowerCase()}`,
          ...(targetChannel ? { targetChannel } : {}),
        };
      }
      if (isCasual) {
        return {
          action: 'suppress',
          reason: 'tier_2_suppress_p3_casual',
        };
      }
      return {
        action: 'enqueue_digest',
        reason: 'tier_2_defer_p3_digest',
        ...(targetChannel ? { targetChannel } : {}),
      };
    }

    // Tier 3 (Lively Companion): P0..P3 all deliver immediately during active hours
    return {
      action: 'deliver_now',
      reason: `tier_3_deliver_${candidate.priority.toLowerCase()}`,
      ...(targetChannel ? { targetChannel } : {}),
    };
  }

  async enqueueDigest(candidate: ProactiveNotificationCandidate): Promise<void> {
    const cloned = structuredClone(candidate);
    const existingIdx = this.digestQueue.findIndex((item) => item.id === cloned.id);
    if (existingIdx >= 0) {
      this.digestQueue[existingIdx] = cloned;
    } else {
      this.digestQueue.push(cloned);
    }

    while (this.digestQueue.length > this.maxDigestSize) {
      // Evict oldest lowest-priority entry first to remain 100% memory-safe
      const lowPrioIdx = this.digestQueue.findIndex(
        (item) => item.priority === 'P3' || item.priority === 'P2',
      );
      if (lowPrioIdx >= 0) {
        this.digestQueue.splice(lowPrioIdx, 1);
      } else {
        this.digestQueue.shift();
      }
    }

    await this.persistDigestState();
  }

  async drainDigest(maxItems?: number): Promise<ProactiveNotificationCandidate[]> {
    if (this.digestQueue.length === 0) {
      return [];
    }
    const count =
      maxItems !== undefined && maxItems >= 0
        ? Math.min(maxItems, this.digestQueue.length)
        : this.digestQueue.length;
    if (count === 0) {
      return [];
    }

    const drained = this.digestQueue.splice(0, count).map((item) => structuredClone(item));
    await this.persistDigestState();
    return drained;
  }

  async peekDigest(): Promise<ProactiveNotificationCandidate[]> {
    return this.digestQueue.map((item) => structuredClone(item));
  }

  /**
   * Handles incoming `'kimino/proactive-candidate'` events end-to-end with fault isolation.
   */
  async handleProactiveCandidate(candidate: ProactiveNotificationCandidate): Promise<AttentionDecision> {
    try {
      const decision = await this.evaluate(candidate);

      if (decision.action === 'enqueue_digest') {
        await this.enqueueDigest(candidate);
        return decision;
      }

      if (decision.action === 'suppress') {
        return decision;
      }

      const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
      const targetChannel = decision.targetChannel;
      if (!channels || !targetChannel || !channels.getAdapter(targetChannel)) {
        // Channel offline or unregistered: safely park non-casual items in DigestQueue so nothing is lost
        if (candidate.category !== 'casual') {
          await this.enqueueDigest(candidate);
        }
        return decision;
      }

      const soulState = await this.requireSoulService().getRuntimeState();
      const chatId = this.resolveTargetChatId(targetChannel, candidate.metadata);
      const emotionSticker: SoulEmotionTag | undefined =
        candidate.emotionSticker ?? this.inferDefaultEmotion(candidate);
      const pixelStateBadge: SoulPixelState =
        candidate.pixelStateBadge ?? soulState.pixelState;
      const deeplinkLabel =
        typeof candidate.metadata?.deeplinkLabel === 'string'
          ? candidate.metadata.deeplinkLabel
          : undefined;
      const approvalToken =
        typeof candidate.metadata?.approvalToken === 'string'
          ? candidate.metadata.approvalToken
          : undefined;
      const approvalTicket = approvalToken
        ? this.ctx.get(KIMINO_SERVICES.APPROVAL)?.getTicket(approvalToken)
        : undefined;
      const approvalPrompt =
        approvalTicket && approvalTicket.status === 'pending'
          ? {
              ticketToken: approvalTicket.token,
              actionType: approvalTicket.actionType,
              title: candidate.title.trim() || approvalTicket.summary,
              summary: approvalTicket.summary,
              options: approvalTicket.options,
              expiresAt: approvalTicket.expiresAt,
            }
          : undefined;

      const formattedText = candidate.title.trim()
        ? `**${candidate.title.trim()}**\n${candidate.body.trim()}`
        : candidate.body.trim();

      const outbound: OutboundChannelMessage = {
        channel: targetChannel,
        chatId,
        text: formattedText,
        markdown: true,
        ...(emotionSticker ? { emotionSticker } : {}),
        pixelStateBadge,
        ...(candidate.deeplinkUrl ? { deeplinkUrl: candidate.deeplinkUrl } : {}),
        ...(deeplinkLabel ? { deeplinkLabel } : {}),
        ...(approvalPrompt ? { approvalPrompt } : {}),
      };

      await channels.send(outbound);
      await this.recordProactiveSent(candidate.category === 'casual');
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportHealthy('kimino.attention');
      return decision;
    } catch (error) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.attention', error);
      if (candidate.category !== 'casual') {
        await this.enqueueDigest(candidate).catch(() => undefined);
      }
      return {
        action: 'enqueue_digest',
        reason: 'channel_delivery_error_fallback_digest',
      };
    }
  }

  private resolveTargetChannel(
    candidate: ProactiveNotificationCandidate,
    lastActiveChannel?: ChannelId,
  ): ChannelId | undefined {
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    const registeredIds = new Set(
      (channels?.listAdapters() ?? []).map((adapter) => adapter.channelId),
    );
    const hasRegisteredAdapters = registeredIds.size > 0;
    const cfg = this.getConfig();

    const candidatesOrder: Array<ChannelId | undefined> = [
      candidate.preferredChannel,
      lastActiveChannel,
      ...cfg.attention.fallbackChannels,
    ];

    if (hasRegisteredAdapters) {
      for (const ch of candidatesOrder) {
        if (ch && registeredIds.has(ch)) {
          return ch;
        }
      }
      const firstRegistered = channels?.listAdapters()[0]?.channelId;
      if (firstRegistered) {
        return firstRegistered;
      }
    }

    for (const ch of candidatesOrder) {
      if (ch && ch !== 'cli' && ch !== 'webui') {
        return ch;
      }
    }
    return candidate.preferredChannel ?? lastActiveChannel ?? cfg.attention.fallbackChannels[0];
  }

  private resolveTargetChatId(channel: ChannelId, metadata?: JsonObject): string {
    if (typeof metadata?.chatId === 'string' && metadata.chatId.trim().length > 0) {
      return metadata.chatId.trim();
    }
    const lastChat = this.lastChatIdByChannel.get(channel);
    if (lastChat) {
      return lastChat;
    }

    const cfg = this.getConfig();
    if (channel === 'feishu' && cfg.channels.feishu.allowedSenderIds[0]) {
      return cfg.channels.feishu.allowedSenderIds[0];
    }
    if (channel === 'telegram' && cfg.channels.telegram.allowedSenderIds[0]) {
      return cfg.channels.telegram.allowedSenderIds[0];
    }
    if (channel === 'weixin-official' && cfg.channels.weixinOfficial.allowedSenderIds[0]) {
      return cfg.channels.weixinOfficial.allowedSenderIds[0];
    }
    if (channel === 'qq-official' && cfg.channels.qqOfficial.allowedSenderIds[0]) {
      return cfg.channels.qqOfficial.allowedSenderIds[0];
    }
    return 'default';
  }

  private inferDefaultEmotion(
    candidate: ProactiveNotificationCandidate,
  ): SoulEmotionTag | undefined {
    if (candidate.category === 'acg') {
      return 'animated_cheer';
    }
    if (candidate.priority === 'P0') {
      return 'protest_pout';
    }
    if (candidate.category === 'casual') {
      return 'happy_clap';
    }
    return 'ack_peace';
  }

  private getConfig(): KiminoConfig {
    if (this.options.config) {
      return this.options.config;
    }
    const cfgSvc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgSvc) {
      throw new Error(
        'AttentionGateService requires `kimino.config` on Context or explicit `options.config`',
      );
    }
    return cfgSvc.get();
  }

  private getSoulServiceSync(): SoulServiceImpl | undefined {
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (soul && typeof (soul as SoulServiceImpl).getRuntimeStateSync === 'function') {
      return soul as SoulServiceImpl;
    }
    return undefined;
  }

  private requireSoulService() {
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soul) {
      throw new Error('AttentionGateService requires `kimino.soul` service on Context');
    }
    return soul;
  }

  private resolveDigestFilePath(): string {
    if (this.options.digestFilePath) {
      return path.resolve(expandHomePath(this.options.digestFilePath, this.options.homeDir));
    }
    const cfg = this.getConfig();
    const stateDir = path.dirname(expandHomePath(cfg.paths.statePath, this.options.homeDir));
    return path.resolve(stateDir, 'digest-queue.json');
  }

  private loadPersistedDigestSync(): void {
    const filePath = this.resolveDigestFilePath();
    try {
      if (!fs.existsSync(filePath)) {
        return;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = DigestStorageSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return;
      }
      for (const item of parsed.data.items.slice(-this.maxDigestSize)) {
        this.digestQueue.push(item as ProactiveNotificationCandidate);
      }
      if (parsed.data.lastChatIds) {
        for (const [ch, chatId] of Object.entries(parsed.data.lastChatIds)) {
          if (chatId) {
            this.lastChatIdByChannel.set(ch, chatId);
          }
        }
      }
    } catch (error) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.attention:digest-load', error);
    }
  }

  private async persistDigestState(): Promise<void> {
    const filePath = this.resolveDigestFilePath();
    const snapshot = {
      items: this.digestQueue.map((item) => structuredClone(item)),
      lastChatIds: Object.fromEntries(this.lastChatIdByChannel.entries()),
    };

    const run = this.digestWriteChain.then(async () => {
      await atomicWriteFile(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
    });
    this.digestWriteChain = run.catch((error) => {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.attention:digest-save', error);
    });
    await run;
  }
}
