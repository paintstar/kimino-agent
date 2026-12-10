import type {
  ApprovalActionType,
  ApprovalPromptOption,
  ApprovalTicket,
} from './approval.js';
import type { ChannelId } from './common.js';
import type { SoulEmotionTag, SoulPixelState } from './soul.js';

export interface ChannelCapabilities {
  richApprovalCards: boolean;
  inlineButtons: boolean;
  streamingEdits: boolean;
  stickers: boolean;
  voiceInput: boolean;
  fileAttachments: boolean;
}

export interface InboundAttachment {
  type: 'image' | 'audio' | 'file' | 'video';
  name?: string;
  mimeType?: string;
  localPath?: string;
  url?: string;
  sizeBytes?: number;
}

export interface InboundChannelMessage {
  id: string;
  channel: ChannelId;
  senderId: string;
  senderName?: string;
  chatId: string;
  isDirect: boolean;
  text: string;
  attachments?: InboundAttachment[];
  replyToMessageId?: string;
  receivedAt: string;
  raw?: unknown;
}

export interface OutboundApprovalPrompt {
  ticketToken: string;
  actionType: ApprovalActionType;
  title: string;
  summary: string;
  options: ApprovalPromptOption[];
  expiresAt: string;
}

export interface OutboundChannelMessage {
  channel: ChannelId;
  chatId: string;
  text: string;
  markdown?: boolean;
  emotionSticker?: SoulEmotionTag;
  pixelStateBadge?: SoulPixelState;
  deeplinkUrl?: string;
  deeplinkLabel?: string;
  approvalPrompt?: OutboundApprovalPrompt;
  replyToMessageId?: string;
}

export interface OutboundSendResult {
  messageId: string;
  channel: ChannelId;
  deliveredAt: string;
}

export interface PairingChallenge {
  channel: ChannelId;
  senderId: string;
  code: string;
  expiresAt: string;
}

/**
 * Adapter implemented by each IM channel plugin (`@kimino/channel-*`).
 */
export interface ChannelAdapter {
  readonly channelId: ChannelId;
  readonly capabilities: ChannelCapabilities;
  sendMessage(message: OutboundChannelMessage): Promise<OutboundSendResult>;
  editMessage?(messageId: string, chatId: string, newText: string): Promise<void>;
  updateApprovalCard?(messageId: string, chatId: string, ticket: ApprovalTicket): Promise<void>;
  isSenderAllowed?(senderId: string): boolean;
}

/**
 * `kimino.channels` — Unified multi-IM registry, pairing allowlist gate, and outbound router.
 */
export interface ChannelRegistryService {
  registerAdapter(adapter: ChannelAdapter): () => void;
  unregisterAdapter(channelId: ChannelId): boolean;
  getAdapter(channelId: ChannelId): ChannelAdapter | undefined;
  listAdapters(): ChannelAdapter[];
  send(message: OutboundChannelMessage): Promise<OutboundSendResult>;
  isSenderAllowed(channel: ChannelId, senderId: string): boolean;
  allowSender(channel: ChannelId, senderId: string): void;
  revokeSender(channel: ChannelId, senderId: string): boolean;
  replaceAllowlist(channel: ChannelId, senderIds: Iterable<string>): void;
  listAllowedSenders(channel: ChannelId): string[];
  setExtraAllowlistProvider?(
    provider: ((channel: ChannelId) => Iterable<string>) | undefined,
  ): void;
  issuePairingChallenge(channel: ChannelId, senderId: string, ttlSeconds?: number): PairingChallenge;
  approvePairingCode(channel: ChannelId, code: string): { senderId: string } | undefined;
}
