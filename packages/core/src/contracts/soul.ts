import type { ChannelId, ChattinessTier, JsonObject, PriorityTier } from './common.js';

/**
 * Customizable Soul Portrait Sticker Form — IM reaction sticker emotion tags.
 */
export const SOUL_EMOTION_TAGS = [
  'ack_peace',
  'question_chin',
  'protest_pout',
  'happy_clap',
  'gentle_goodnight',
  'animated_cheer',
] as const;

export type SoulEmotionTag = (typeof SOUL_EMOTION_TAGS)[number];

/**
 * Customizable Soul Pixel Avatar Form — 5-state runtime presence state machine enum.
 */
export const SOUL_PIXEL_STATES = [
  'idle_gaze',
  'thinking_question',
  'singing_sunglasses',
  'jumping_celebrate',
  'protest_alert',
] as const;

export type SoulPixelState = (typeof SOUL_PIXEL_STATES)[number];

/**
 * Human-readable CLI / IM badge labels corresponding to each `SoulPixelState`.
 */
export const SOUL_PIXEL_BADGES: Readonly<
  Record<SoulPixelState, { symbol: string; labelZh: string }>
> = {
  idle_gaze: { symbol: '✦', labelZh: '安静待命' },
  thinking_question: { symbol: '?', labelZh: '歪头思考' },
  singing_sunglasses: { symbol: '♪✦', labelZh: '墨镜哼歌巡航' },
  jumping_celebrate: { symbol: '🙌', labelZh: '开心蹦跳' },
  protest_alert: { symbol: '><', labelZh: '叉手指抗议' },
} as const;

/**
 * Fast runtime state persisted in `~/.kimino/state.json`.
 */
export interface SoulRuntimeState {
  chattiness: ChattinessTier;
  pixelState: SoulPixelState;
  lastActiveChannel?: ChannelId;
  lastUserInteractionAt?: string;
  unansweredCasualCount: number;
  updatedAt: string;
}

/**
 * Staged proposal for modifying `soul/SOUL.md` (write-locked until approved via `ApprovalService`).
 */
export interface SoulPatchProposal {
  id: string;
  rationale: string;
  proposedContent: string;
  unifiedDiff: string;
  approvalToken: string;
  createdAt: string;
}

export interface SoulSnapshot {
  soulMarkdown: string;
  userMarkdown: string;
  relationshipMarkdown: string;
  runtimeState: SoulRuntimeState;
}

/**
 * `kimino.soul` — Manages customizable Soul persona files (with `SOUL.md` write lock),
 * dual-form avatar metadata, runtime state, and `Nightly Dream` synthesis.
 */
export interface SoulService {
  getSnapshot(): Promise<SoulSnapshot>;
  readSoulMarkdown(): Promise<string>;
  readUserMarkdown(): Promise<string>;
  readRelationshipMarkdown(): Promise<string>;
  updateUserMarkdown(markdown: string): Promise<void>;
  updateRelationshipMarkdown(markdown: string): Promise<void>;
  getRuntimeState(): Promise<SoulRuntimeState>;
  updateRuntimeState(patch: Partial<Omit<SoulRuntimeState, 'updatedAt'>>): Promise<SoulRuntimeState>;
  setPixelState(state: SoulPixelState): Promise<SoulRuntimeState>;
  resolveStickerPath(emotion: SoulEmotionTag): string | undefined;
  proposeSoulPatch(input: { rationale: string; proposedContent: string }): Promise<SoulPatchProposal>;
  /**
   * Physically verifies a valid `ApprovalTicket` (`actionType === 'soul_edit'`)
   * via `ApprovalService.consumeApprovedTicket` before writing `soul/SOUL.md`.
   */
  applySoulPatch(proposalId: string, approvalToken: string): Promise<void>;
  runNightlyDream(targetDate?: string): Promise<{ summary: string; updatedRelationship: boolean }>;
}

export interface ProactiveNotificationCandidate {
  id: string;
  priority: PriorityTier;
  category: 'calendar' | 'todo' | 'mail' | 'acg' | 'feeds' | 'billing' | 'worker' | 'casual';
  title: string;
  body: string;
  preferredChannel?: ChannelId;
  emotionSticker?: SoulEmotionTag;
  pixelStateBadge?: SoulPixelState;
  deeplinkUrl?: string;
  createdAt: string;
  metadata?: JsonObject;
}

export interface AttentionDecision {
  action: 'deliver_now' | 'enqueue_digest' | 'suppress';
  reason: string;
  targetChannel?: ChannelId;
}

/**
 * `kimino.attention` — Proactive disturbance gate, quiet hours, unanswered backoff, and `DigestQueue`.
 */
export interface AttentionGateService {
  getChattiness(): ChattinessTier;
  setChattiness(tier: ChattinessTier): Promise<void>;
  isQuietHours(now?: Date): boolean;
  recordUserInteraction(channel: ChannelId, timestamp?: Date): Promise<void>;
  recordProactiveSent(isCasual: boolean): Promise<void>;
  evaluate(candidate: ProactiveNotificationCandidate, now?: Date): Promise<AttentionDecision>;
  enqueueDigest(candidate: ProactiveNotificationCandidate): Promise<void>;
  drainDigest(maxItems?: number): Promise<ProactiveNotificationCandidate[]>;
  peekDigest(): Promise<ProactiveNotificationCandidate[]>;
}
