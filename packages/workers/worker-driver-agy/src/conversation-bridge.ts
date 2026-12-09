import type { JsonObject } from '@kimino/core';

export interface AgyConversationBridgeOptions {
  /** Antigravity Language Server host:port (`ANTIGRAVITY_LS_ADDRESS`). */
  lsAddress?: string;
  /** Antigravity CSRF token (`ANTIGRAVITY_CSRF_TOKEN`). */
  csrfToken?: string;
  /** Optional default Antigravity project ID (`ANTIGRAVITY_PROJECT_ID`). */
  projectId?: string;
  /** Environment fallback map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Custom HTTP `fetch` implementation for deterministic offline tests. */
  fetchFn?: typeof globalThis.fetch;
  /** Request timeout in milliseconds (default: `5000`). */
  timeoutMs?: number;
}

export interface CreateDesktopConversationInput {
  title?: string;
  promptText?: string;
  projectId?: string;
  tags?: string[];
  model?: string;
}

export interface AgyDesktopConversationRecord {
  id: string;
  title?: string;
  runState?: string;
  raw: JsonObject;
}

/**
 * Local Antigravity `ConversationService` Connect HTTP+JSON helper bridge.
 * When `lsAddress` + `csrfToken` are supplied (explicitly or via `ANTIGRAVITY_LS_ADDRESS` /
 * `ANTIGRAVITY_CSRF_TOKEN`), creates and inspects Desktop-visible Antigravity conversations.
 */
export class AgyConversationServiceBridge {
  readonly lsAddress: string;
  readonly csrfToken: string;
  readonly defaultProjectId?: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: AgyConversationBridgeOptions = {}) {
    const env = options.env ?? process.env;
    this.lsAddress = (options.lsAddress ?? env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    this.csrfToken = (options.csrfToken ?? env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const projectId = (options.projectId ?? env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
    if (projectId) {
      this.defaultProjectId = projectId;
    }
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  isConfigured(): boolean {
    return this.lsAddress.length > 0 && this.csrfToken.length > 0;
  }

  buildEndpointUrl(method: string): string {
    const base =
      this.lsAddress.startsWith('http://') || this.lsAddress.startsWith('https://')
        ? this.lsAddress.replace(/\/+$/, '')
        : `http://${this.lsAddress}`;
    return `${base}/product.v1.ConversationService/${method}`;
  }

  async createConversation(
    input: CreateDesktopConversationInput = {},
  ): Promise<AgyDesktopConversationRecord> {
    this.assertConfigured();
    const body: Record<string, unknown> = {};
    const projectId = input.projectId ?? this.defaultProjectId;
    if (projectId) {
      body.projectId = projectId;
    }
    if (input.title) {
      body.title = input.title;
    }
    if (input.tags && input.tags.length > 0) {
      body.tags = input.tags;
    }
    if (input.model) {
      body.model = input.model;
    }
    if (input.promptText) {
      body.prompt = [{ text: input.promptText }];
    }

    const data = await this.postConnectJson('CreateConversation', body);
    const conv =
      data.conversation && typeof data.conversation === 'object'
        ? (data.conversation as Record<string, unknown>)
        : data;
    return this.toRecord(conv);
  }

  async getConversation(conversationId: string): Promise<AgyDesktopConversationRecord> {
    this.assertConfigured();
    const data = await this.postConnectJson('GetConversation', { conversationId });
    const conv =
      data.conversation && typeof data.conversation === 'object'
        ? (data.conversation as Record<string, unknown>)
        : data;
    return this.toRecord(conv);
  }

  async updateConversationAnnotations(
    conversationId: string,
    annotations: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
    },
  ): Promise<AgyDesktopConversationRecord> {
    this.assertConfigured();
    const data = await this.postConnectJson('UpdateConversation', {
      conversationId,
      annotations,
    });
    const conv =
      data.conversation && typeof data.conversation === 'object'
        ? (data.conversation as Record<string, unknown>)
        : data;
    return this.toRecord(conv);
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new Error(
        'AgyConversationServiceBridge requires both lsAddress (ANTIGRAVITY_LS_ADDRESS) and csrfToken (ANTIGRAVITY_CSRF_TOKEN)',
      );
    }
  }

  private async postConnectJson(
    method: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(this.buildEndpointUrl(method), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(
          `Antigravity ConversationService/${method} failed with HTTP ${response.status}: ${errText}`,
        );
      }

      const json: unknown = await response.json();
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error(`Invalid Connect JSON response from ConversationService/${method}`);
      }
      return json as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  private toRecord(conv: Record<string, unknown>): AgyDesktopConversationRecord {
    const id = typeof conv.id === 'string' ? conv.id : '';
    const annotations =
      conv.annotations && typeof conv.annotations === 'object'
        ? (conv.annotations as Record<string, unknown>)
        : undefined;
    const state =
      conv.state && typeof conv.state === 'object'
        ? (conv.state as Record<string, unknown>)
        : undefined;

    return {
      id,
      ...(typeof annotations?.title === 'string' ? { title: annotations.title } : {}),
      ...(typeof state?.runState === 'string' ? { runState: state.runState } : {}),
      raw: JSON.parse(JSON.stringify(conv)) as JsonObject,
    };
  }
}
