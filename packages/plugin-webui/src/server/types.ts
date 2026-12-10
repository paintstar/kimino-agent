import type {
  ChattinessTier,
  EnvSecretSource,
  OutboundApprovalPrompt,
  SoulEmotionTag,
  SoulPixelState,
} from '@kimino/core';
import type {
  WeixinLoginStatus,
  WeixinOfficialTransport,
} from '@kimino/channel-weixin-official';
import type { ExecutedToolRecord } from '@kimino/soul';

export const KIMINO_WEBUI_SERVICE = 'kimino.webui' as const;

export interface WeixinQrHandler {
  startQrLogin(signal?: AbortSignal): Promise<WeixinLoginStatus>;
  getQrStatus(options?: { poll?: boolean; signal?: AbortSignal }): Promise<WeixinLoginStatus>;
}

export interface WebUiPluginOptions {
  enabled?: boolean;
  host?: string;
  /** Supports `0` to bind an ephemeral random OS port for concurrent tests. */
  port?: number;
  /** Optional override directory for static frontend files. */
  publicDir?: string;
  /** Optional custom diagnostics callback appended to `GET /api/overview`. */
  diagnosticsProvider?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Optional custom WeChat QR login handler (defaults to `@kimino/channel-weixin-official`). */
  weixinQrHandler?: WeixinQrHandler;
  /** Optional transport override passed to standalone `WeixinLoginController`. */
  weixinTransport?: WeixinOfficialTransport;
  /** Optional explicit path to `sessions/paired-allowlist.json` for IM allowlist sync. */
  allowlistFilePath?: string;
  /** Optional environment dictionary override for secret inspection/updates in isolated tests. */
  liveEnv?: NodeJS.ProcessEnv;
}

export type SecretGroupId = 'llm' | 'channels' | 'pim' | 'custom';

export interface SecretItemView {
  key: string;
  label: string;
  description: string;
  group: SecretGroupId;
  isSecret: boolean;
  configured: boolean;
  source: EnvSecretSource;
  /** Never contains raw secret plaintext when `isSecret === true`. */
  maskedValue: string;
}

export interface SecretGroupView {
  id: SecretGroupId;
  title: string;
  description: string;
  items: SecretItemView[];
}

export interface LlmKeyReadiness {
  anyLlmKeyConfigured: boolean;
  chatSlotKeyConfigured: boolean;
  chatApiKeyEnv: string;
  missingSlotKeys: Array<{
    slot: 'chat' | 'fast' | 'dream';
    provider: string;
    model: string;
    apiKeyEnv: string;
  }>;
}

export interface WebChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  kind?: 'reply' | 'pairing_challenge' | 'approval_resolved';
  pixelStateBadge?: SoulPixelState;
  pixelBadge?: { symbol: string; labelZh: string };
  emotionSticker?: SoulEmotionTag;
  stickerUrl?: string;
  toolCallsExecuted?: ExecutedToolRecord[];
  approvalPrompt?: OutboundApprovalPrompt;
}

export interface PixelAvatarMetaResponse {
  configured: boolean;
  pixelState: SoulPixelState;
  badge: { symbol: string; labelZh: string };
  chattiness: ChattinessTier;
  spritesheetUrl?: string;
  meta?: Record<string, unknown>;
}
