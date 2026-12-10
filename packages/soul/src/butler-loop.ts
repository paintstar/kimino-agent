import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  Context,
  KIMINO_SERVICES,
  Service,
  sanitizeUntrustedBody,
  type ApprovalNumericCode,
  type ApprovalTicket,
  type ChannelId,
  type InboundAttachment,
  type InboundChannelMessage,
  type JsonObject,
  type JsonValue,
  type LLMMessage,
  type OutboundChannelMessage,
  type OutboundSendResult,
  type PairingChallenge,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';
import type { AttentionGateServiceImpl } from './attention-gate.js';
import {
  ButlerToolset,
  type ButlerToolTurnState,
} from './butler-tools.js';
import {
  ContextAssembler,
  type ContextAssemblerOptions,
} from './context-assembler.js';
import { formatLocalDateYmd, truncateText } from './utils.js';

export const KIMINO_BUTLER_SERVICE = 'kimino.butler' as const;

export interface ExecutedToolRecord {
  id: string;
  name: string;
  arguments: JsonObject;
  result: JsonValue;
}

export interface ButlerTurnInput {
  id?: string;
  channel?: ChannelId;
  senderId?: string;
  senderName?: string;
  chatId?: string;
  isDirect?: boolean;
  text: string;
  attachments?: InboundAttachment[];
  replyToMessageId?: string;
  receivedAt?: string;
  /**
   * When `true` (default for `'kimino/inbound-message'` IM events, `false` for direct CLI `handleTurn`),
   * sends the resulting `OutboundChannelMessage` through `kimino.channels.send(...)` if an adapter is registered.
   */
  deliverToChannel?: boolean;
}

export interface ButlerTurnResult {
  kind: 'reply' | 'pairing_challenge' | 'approval_resolved';
  replyText: string;
  emotionSticker?: SoulEmotionTag;
  resolvedStickerPath?: string;
  pixelStateBadge: SoulPixelState;
  toolCallsExecuted: ExecutedToolRecord[];
  pairingChallenge?: PairingChallenge;
  resolvedTicket?: ApprovalTicket;
  outboundMessage: OutboundChannelMessage;
  delivered?: OutboundSendResult;
}

export interface ButlerLoopOptions {
  maxToolRounds?: number;
  maxHistoryTurns?: number;
  maxSessions?: number;
  assemblerOptions?: ContextAssemblerOptions;
  now?: () => Date;
}

const MAX_TOOL_CONTEXT_NOTE_CHARS = 1200;

const OMITTED_LARGE_ARG_KEYS = new Set([
  'markdownBody',
  'proposedContent',
  'textBody',
  'html',
]);

const COMPACT_ENTITY_SCALAR_KEYS = [
  'id',
  'taskId',
  'draftId',
  'chunkId',
  'proposalId',
  'approvalToken',
  'relativePath',
  'title',
  'subject',
  'name',
  'status',
  'state',
  'priority',
  'dueAt',
  'remindAt',
  'snoozeUntil',
  'startAt',
  'endAt',
  'accountId',
  'driver',
  'projectId',
  'branchName',
  'pendingApprovalToken',
  'chattiness',
  'pixelState',
  'emotionSticker',
  'hasConflict',
] as const;

function sanitizeCompactScalar(value: JsonValue, maxStrChars = 64): JsonValue | undefined {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const clean = sanitizeUntrustedBody(value).replace(/\s+/g, ' ').trim();
    return truncateText(clean, maxStrChars);
  }
  return undefined;
}

function extractCompactEntityFields(obj: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  for (const key of COMPACT_ENTITY_SCALAR_KEYS) {
    if (!(key in obj) || obj[key] === undefined) {
      continue;
    }
    const scalar = sanitizeCompactScalar(obj[key] as JsonValue);
    if (scalar !== undefined) {
      out[key] = scalar;
    }
  }
  return out;
}

function summarizeCompactToolArgs(args: JsonObject): JsonObject {
  const out: JsonObject = {};
  let count = 0;
  for (const [key, val] of Object.entries(args)) {
    if (OMITTED_LARGE_ARG_KEYS.has(key) || val === undefined) {
      continue;
    }
    if (count >= 6) {
      break;
    }
    const scalar = sanitizeCompactScalar(val, 48);
    if (scalar !== undefined) {
      out[key] = scalar;
      count += 1;
      continue;
    }
    if (Array.isArray(val)) {
      const compactItems = val
        .slice(0, 3)
        .map((item) => sanitizeCompactScalar(item, 32))
        .filter((item): item is JsonValue => item !== undefined);
      if (compactItems.length > 0) {
        out[key] = compactItems;
        count += 1;
      }
    }
  }
  return out;
}

function summarizeCompactToolResult(result: JsonValue): JsonValue {
  const directScalar = sanitizeCompactScalar(result, 80);
  if (directScalar !== undefined) {
    return directScalar;
  }
  if (Array.isArray(result)) {
    return { count: result.length };
  }
  if (result === null || typeof result !== 'object') {
    return null;
  }

  const record = result as Record<string, unknown>;
  const summary: JsonObject = {};

  if (typeof record.ok === 'boolean') {
    summary.ok = record.ok;
  }
  if (typeof record.error === 'string') {
    summary.error = sanitizeCompactScalar(record.error, 96) ?? 'error';
  }

  Object.assign(summary, extractCompactEntityFields(record));

  for (const nestedKey of ['task', 'event', 'draft', 'document', 'message'] as const) {
    const nested = record[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      Object.assign(summary, extractCompactEntityFields(nested as Record<string, unknown>));
    }
  }

  for (const listKey of ['tasks', 'events', 'messages', 'hits', 'projects'] as const) {
    const listVal = record[listKey];
    if (Array.isArray(listVal)) {
      summary[`${listKey}Count`] = listVal.length;
      const items = listVal
        .slice(0, 5)
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .map((item) => extractCompactEntityFields(item))
        .filter((item) => Object.keys(item).length > 0);
      if (items.length > 0) {
        summary[listKey] = items;
      }
    }
  }

  return summary;
}

function formatToolExecutionContextNote(
  toolCallsExecuted: ExecutedToolRecord[],
  maxChars: number = MAX_TOOL_CONTEXT_NOTE_CHARS,
): string {
  if (toolCallsExecuted.length === 0) {
    return '';
  }

  const lines = toolCallsExecuted.map((call) => {
    const compactArgs = summarizeCompactToolArgs(call.arguments);
    const argsPart = Object.keys(compactArgs).length > 0 ? `(${JSON.stringify(compactArgs)})` : '';
    const compactRes = summarizeCompactToolResult(call.result);
    return `${call.name}${argsPart} => ${JSON.stringify(compactRes)}`;
  });

  const rawNote =
    lines.length === 1
      ? `[Tool Execution Context: ${lines[0]}]`
      : `[Tool Execution Context:\n${lines.map((line) => `- ${line}`).join('\n')}]`;

  if (rawNote.length <= maxChars) {
    return rawNote;
  }
  return `${rawNote.slice(0, Math.max(1, maxChars - 4))}...]`;
}

/**
 * `ButlerLoopService` (`kimino.butler`) — Core interactive persona conversation & tool loop.
 *
 * Supports both:
 * 1. Direct programmatic invocation via `handleTurn(...)` (for CLI `kimino chat`)
 * 2. Reactive multi-IM dispatch via `ctx.on('kimino/inbound-message', ...)`
 */
export class ButlerLoopService extends Service {
  static inject = [
    KIMINO_SERVICES.CONFIG,
    KIMINO_SERVICES.HEALTH,
    KIMINO_SERVICES.SOUL,
    KIMINO_SERVICES.ATTENTION,
  ] as const;

  readonly assembler: ContextAssembler;
  readonly toolset: ButlerToolset;

  private readonly maxToolRounds: number;
  private readonly maxHistoryTurns: number;
  private readonly maxSessions: number;
  private readonly nowFn: () => Date;
  private readonly sessionHistories = new Map<string, LLMMessage[]>();
  private readonly sessionTurnQueues = new Map<string, Promise<unknown>>();

  constructor(ctx: Context, options: ButlerLoopOptions = {}) {
    super(ctx, KIMINO_BUTLER_SERVICE);
    this.maxToolRounds = options.maxToolRounds ?? 8;
    this.maxHistoryTurns = options.maxHistoryTurns ?? 10;
    this.maxSessions = options.maxSessions ?? 100;
    this.nowFn = options.now ?? (() => new Date());

    this.assembler = new ContextAssembler(ctx, {
      maxHistoryTurns: this.maxHistoryTurns,
      now: this.nowFn,
      ...options.assemblerOptions,
    });
    this.toolset = new ButlerToolset(ctx);

    ctx.on('kimino/inbound-message', async (message) => {
      try {
        await this.handleInboundMessage(message);
      } catch (error) {
        this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.butler:inbound', error);
      }
    });

    ctx.effect(() => {
      return () => {
        this.sessionHistories.clear();
        this.sessionTurnQueues.clear();
      };
    }, 'kimino.butler:dispose');
  }

  getActiveSessionQueueCount(): number {
    return this.sessionTurnQueues.size;
  }

  getSessionHistory(channel: ChannelId, chatId: string): LLMMessage[] {
    const key = `${channel}:${chatId}`;
    return (this.sessionHistories.get(key) ?? []).map((m) => structuredClone(m));
  }

  clearSessionHistory(channel: ChannelId, chatId: string): void {
    this.sessionHistories.delete(`${channel}:${chatId}`);
  }

  async handleInboundMessage(message: InboundChannelMessage): Promise<ButlerTurnResult> {
    return this.handleTurn({
      id: message.id,
      channel: message.channel,
      senderId: message.senderId,
      ...(message.senderName ? { senderName: message.senderName } : {}),
      chatId: message.chatId,
      isDirect: message.isDirect,
      text: message.text,
      ...(message.attachments ? { attachments: message.attachments } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
      receivedAt: message.receivedAt,
      deliverToChannel: true,
    });
  }

  async handleTurn(input: ButlerTurnInput): Promise<ButlerTurnResult> {
    const isLocalConsole = input.channel === 'webui' || (input.channel ?? 'cli') === 'cli';
    const channel: ChannelId = input.channel ?? 'cli';
    const defaultLocalId = channel === 'webui' ? 'webui-local' : 'cli-local';
    const senderId = input.senderId ?? defaultLocalId;
    const chatId = input.chatId ?? (isLocalConsole ? defaultLocalId : senderId);
    const sessionKey = `${channel}:${chatId}`;

    return this.enqueueSessionTurn(sessionKey, () =>
      this.executeTurnSerialized(input, {
        isLocalConsole,
        channel,
        senderId,
        chatId,
        sessionKey,
      }),
    );
  }

  private enqueueSessionTurn<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.sessionTurnQueues.get(sessionKey) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(fn);
    const tail = current.finally(() => {
      if (this.sessionTurnQueues.get(sessionKey) === tail) {
        this.sessionTurnQueues.delete(sessionKey);
      }
    });
    void tail.catch(() => undefined);
    this.sessionTurnQueues.set(sessionKey, tail);
    return current;
  }

  private async executeTurnSerialized(
    input: ButlerTurnInput,
    resolved: {
      isLocalConsole: boolean;
      channel: ChannelId;
      senderId: string;
      chatId: string;
      sessionKey: string;
    },
  ): Promise<ButlerTurnResult> {
    const { isLocalConsole, channel, senderId, chatId, sessionKey } = resolved;
    const deliverToChannel = input.deliverToChannel ?? !isLocalConsole;
    const now = input.receivedAt ? new Date(input.receivedAt) : this.nowFn();
    const safeNow = Number.isNaN(now.getTime()) ? this.nowFn() : now;

    // 1. Hard IM Pairing Gate (`AGENTS.md` §6.3):
    // Never invoke LLM, STT, approval tickets, or private memory for unverified external senders.
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    const isAllowed = isLocalConsole
      ? true
      : (channels?.isSenderAllowed(channel, senderId) ?? false);

    if (!isAllowed) {
      const challenge: PairingChallenge = channels
        ? channels.issuePairingChallenge(channel, senderId)
        : {
            channel,
            senderId,
            code: '000000',
            expiresAt: new Date(safeNow.getTime() + 600_000).toISOString(),
          };

      const pairingText = [
        '🔒 检测到未授权的新会话账号，出于隐私安全保护已拦截访问。',
        `请在本机终端执行一次性配对指令完成绑定：`,
        `\`kimino approve ${channel} ${challenge.code}\``,
        `（配对码有效期至 ${challenge.expiresAt}）`,
      ].join('\n');

      const outboundMessage: OutboundChannelMessage = {
        channel,
        chatId,
        text: pairingText,
        markdown: true,
        pixelStateBadge: 'protest_alert',
        ...(input.id ? { replyToMessageId: input.id } : {}),
      };

      const delivered = await this.deliverIfPossible(outboundMessage, deliverToChannel);
      return {
        kind: 'pairing_challenge',
        replyText: pairingText,
        pixelStateBadge: 'protest_alert',
        toolCallsExecuted: [],
        pairingChallenge: challenge,
        outboundMessage,
        ...(delivered ? { delivered } : {}),
      };
    }

    // 2. Record authenticated user interaction (resets unanswered casual backoff & sets active channel)
    const attention = this.ctx.get(KIMINO_SERVICES.ATTENTION);
    if (attention) {
      if (
        typeof (attention as AttentionGateServiceImpl).recordUserChatInteraction === 'function'
      ) {
        await (attention as AttentionGateServiceImpl).recordUserChatInteraction(
          channel,
          chatId,
          safeNow,
        );
      } else {
        await attention.recordUserInteraction(channel, safeNow);
      }
    }

    // 3. Automatic Speech-to-Text (`kimino.speech`) & non-empty attachment descriptor synthesis
    const effectiveText = await this.resolveEffectiveText(input.text, input.attachments);
    const trimmedText = effectiveText.trim();

    // Guard: if neither non-empty text nor any attachment exists, safely return without calling LLM or mutating history
    if (!trimmedText) {
      const soulForIdle = this.ctx.get(KIMINO_SERVICES.SOUL);
      const idlePixelState: SoulPixelState =
        (await soulForIdle?.getRuntimeState().catch(() => undefined))?.pixelState ?? 'idle_gaze';
      const emptyOutbound: OutboundChannelMessage = {
        channel,
        chatId,
        text: '',
        markdown: true,
        pixelStateBadge: idlePixelState,
        ...(input.id ? { replyToMessageId: input.id } : {}),
      };
      return {
        kind: 'reply',
        replyText: '',
        pixelStateBadge: idlePixelState,
        toolCallsExecuted: [],
        outboundMessage: emptyOutbound,
      };
    }

    // 4. Short Numeric Reply (`1` / `2` / `3`) Approval Fast-Path
    if (/^[123]$/.test(trimmedText)) {
      const approval = this.ctx.get(KIMINO_SERVICES.APPROVAL);
      const numericCode = trimmedText as ApprovalNumericCode;
      const resolvedTicket = approval?.resolveByNumericReply({
        channel,
        senderId,
        code: numericCode,
      });

      if (resolvedTicket) {
        return this.finishNumericApprovalTurn({
          resolvedTicket,
          numericCode,
          channel,
          chatId,
          deliverToChannel,
          now: safeNow,
          ...(input.id ? { replyToMessageId: input.id } : {}),
        });
      }
    }

    // 5. Multi-Step Interactive Persona & Tool Loop (`chat` LLM slot)
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soul) {
      throw new Error('ButlerLoopService requires `kimino.soul` service on Context');
    }
    const llm = this.ctx.get(KIMINO_SERVICES.LLM);
    if (!llm) {
      throw new Error('ButlerLoopService requires `kimino.llm` service on Context');
    }

    // Switch pixel avatar state to `?` (thinking_question) while reasoning & calling tools
    await soul.setPixelState('thinking_question');

    const history = this.sessionHistories.get(sessionKey) ?? [];
    const tools = this.toolset.getDefinitions();

    const turnState: ButlerToolTurnState = {
      channel,
      senderId,
      chatId,
    };

    const toolCallsExecuted: ExecutedToolRecord[] = [];
    let replyText = '';

    try {
      const assembled = await this.assembler.assemble({
        userText: effectiveText,
        channel,
        senderId,
        history,
        tools,
        now: safeNow,
      });

      const workingMessages: LLMMessage[] = [...assembled.messages];
      let round = 0;
      let completedTurn = false;

      while (round < this.maxToolRounds) {
        round += 1;
        const response = await llm.generate({
          slot: 'chat',
          messages: workingMessages,
          tools,
        });

        if (response.toolCalls.length === 0) {
          replyText = response.text.trim();
          completedTurn = true;
          break;
        }

        workingMessages.push({
          role: 'assistant',
          content: response.text ?? '',
          toolCalls: response.toolCalls,
          ...(response.providerMessageMeta
            ? { providerMessageMeta: response.providerMessageMeta }
            : {}),
        });

        for (const call of response.toolCalls) {
          const callId = call.id || `call_${randomUUID()}`;
          const result = await this.toolset.execute(call, turnState);
          toolCallsExecuted.push({
            id: callId,
            name: call.name,
            arguments: structuredClone(call.arguments ?? {}),
            result: structuredClone(result),
          });

          workingMessages.push({
            role: 'tool',
            toolCallId: callId,
            name: call.name,
            content: JSON.stringify(result),
          });
        }
      }

      // Guard if maxToolRounds was reached while model kept requesting tools
      const displayName = this.getDisplayName();
      if (!completedTurn) {
        const finalResponse = await llm.generate({
          slot: 'chat',
          messages: [
            ...workingMessages,
            {
              role: 'system',
              content:
                `已达到单轮最大工具调用步数上限，请直接根据已有工具结果用 ${displayName} 的自然语气总结回复，不要再调用工具。`,
            },
          ],
        });
        replyText =
          finalResponse.text.trim() ||
          `呼～刚刚一口气跑了好几步工具操作，${displayName} 已经把查到的内容整理好啦！`;
      }

      if (!replyText) {
        replyText = `收到啦！${displayName} 已经帮你处理妥当啰～✦`;
      }

      // Transition pixel avatar state: `?` -> explicit expression / `jumping_celebrate` / `idle_gaze`
      const finalPixelState: SoulPixelState =
        turnState.pixelState ??
        (toolCallsExecuted.length > 0 ? 'jumping_celebrate' : 'idle_gaze');
      await soul.setPixelState(finalPixelState);

      const resolvedStickerPath = turnState.emotionSticker
        ? (turnState.resolvedStickerPath ?? soul.resolveStickerPath(turnState.emotionSticker))
        : undefined;

      // Update bounded session conversation history (attaching compact tool ID context for next-turn references)
      this.appendSessionTurn(sessionKey, effectiveText, replyText, toolCallsExecuted);

      // Append daily episodic summary (`daily/YYYY-MM-DD.md`)
      await this.appendDailyTurnSummary({
        now: safeNow,
        channel,
        userText: effectiveText,
        replyText,
        toolNames: toolCallsExecuted.map((t) => t.name),
      });

      const outboundMessage: OutboundChannelMessage = {
        channel,
        chatId,
        text: replyText,
        markdown: true,
        ...(turnState.emotionSticker ? { emotionSticker: turnState.emotionSticker } : {}),
        pixelStateBadge: finalPixelState,
        ...(turnState.pendingApprovalPrompt
          ? { approvalPrompt: turnState.pendingApprovalPrompt }
          : {}),
        ...(input.id ? { replyToMessageId: input.id } : {}),
      };

      const delivered = await this.deliverIfPossible(outboundMessage, deliverToChannel);
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportHealthy('kimino.butler');

      return {
        kind: 'reply',
        replyText,
        ...(turnState.emotionSticker ? { emotionSticker: turnState.emotionSticker } : {}),
        ...(resolvedStickerPath ? { resolvedStickerPath } : {}),
        pixelStateBadge: finalPixelState,
        toolCallsExecuted,
        outboundMessage,
        ...(delivered ? { delivered } : {}),
      };
    } catch (error) {
      await soul.setPixelState('protest_alert').catch(() => undefined);
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.butler', error);
      throw error;
    }
  }

  private async resolveEffectiveText(
    baseText: string,
    attachments?: InboundAttachment[],
  ): Promise<string> {
    let combined = baseText;
    const allAttachments = attachments ?? [];
    const audioAttachments = allAttachments.filter((att) => att.type === 'audio');

    if (audioAttachments.length > 0) {
      const speech = this.ctx.get(KIMINO_SERVICES.SPEECH);
      if (speech) {
        const transcripts: string[] = [];
        for (const audio of audioAttachments) {
          if (!audio.localPath) {
            continue;
          }
          try {
            const result = await speech.transcribeFile(audio.localPath, {
              ...(audio.mimeType ? { mimeType: audio.mimeType } : {}),
            });
            if (result.text.trim()) {
              transcripts.push(result.text.trim());
            }
          } catch (error) {
            this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.butler:stt', error);
          }
        }

        if (transcripts.length > 0) {
          const joinedAudio = transcripts.join(' ');
          combined = !baseText.trim()
            ? joinedAudio
            : `${baseText.trim()}\n[语音转写] ${joinedAudio}`;
        }
      }
    }

    if (combined.trim().length > 0) {
      return combined;
    }

    if (allAttachments.length > 0) {
      const descriptions = allAttachments.map((att) => {
        const rawName =
          att.name?.trim() || (att.localPath ? path.basename(att.localPath) : undefined);
        const safeName = rawName
          ? sanitizeUntrustedBody(rawName).replace(/[\r\n]+/g, ' ').trim()
          : undefined;
        const safeMime = att.mimeType?.trim();
        const details = [safeName, safeMime].filter(Boolean).join(', ');
        return details ? `${att.type} (${details})` : att.type;
      });
      return `[用户发送了附件: ${descriptions.join('; ')}]`;
    }

    return '';
  }

  private async finishNumericApprovalTurn(params: {
    resolvedTicket: ApprovalTicket;
    numericCode: ApprovalNumericCode;
    channel: ChannelId;
    chatId: string;
    deliverToChannel: boolean;
    now: Date;
    replyToMessageId?: string;
  }): Promise<ButlerTurnResult> {
    const { resolvedTicket, numericCode, channel, chatId, deliverToChannel, now } = params;
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    const chosenOption = resolvedTicket.options.find((opt) => opt.code === numericCode);
    const optionLabel = chosenOption?.label ?? resolvedTicket.selectedOptionKey ?? numericCode;

    const isApproved = resolvedTicket.status === 'approved';
    const pixelStateBadge: SoulPixelState = isApproved
      ? 'jumping_celebrate'
      : 'idle_gaze';
    const emotionSticker: SoulEmotionTag = isApproved ? 'happy_clap' : 'ack_peace';

    if (soul) {
      await soul.setPixelState(pixelStateBadge);
    }

    const displayName = this.getDisplayName();
    const replyText = isApproved
      ? `收到你的指令啦！${displayName} 已为你确认【${optionLabel}】（事项：${resolvedTicket.summary}）～✦`
      : `明白啦！${displayName} 已经按你的意思选择【${optionLabel}】（事项：${resolvedTicket.summary}），绝不会擅自往下执行！`;

    const resolvedStickerPath = soul?.resolveStickerPath(emotionSticker);

    await this.appendDailyTurnSummary({
      now,
      channel,
      userText: `[审批数字回复 ${numericCode}] ${optionLabel}`,
      replyText,
      toolNames: [],
    });

    const outboundMessage: OutboundChannelMessage = {
      channel,
      chatId,
      text: replyText,
      markdown: true,
      emotionSticker,
      pixelStateBadge,
      ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
    };

    const delivered = await this.deliverIfPossible(outboundMessage, deliverToChannel);

    return {
      kind: 'approval_resolved',
      replyText,
      emotionSticker,
      ...(resolvedStickerPath ? { resolvedStickerPath } : {}),
      pixelStateBadge,
      toolCallsExecuted: [],
      resolvedTicket,
      outboundMessage,
      ...(delivered ? { delivered } : {}),
    };
  }

  private appendSessionTurn(
    sessionKey: string,
    userText: string,
    assistantText: string,
    toolCallsExecuted: ExecutedToolRecord[] = [],
  ): void {
    // Evict oldest session when exceeding maxSessions bound
    if (!this.sessionHistories.has(sessionKey) && this.sessionHistories.size >= this.maxSessions) {
      const oldestKey = this.sessionHistories.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessionHistories.delete(oldestKey);
      }
    }

    const toolNote = formatToolExecutionContextNote(toolCallsExecuted);
    const storedAssistantContent = toolNote
      ? `${assistantText}\n\n${toolNote}`
      : assistantText;

    const existing = this.sessionHistories.get(sessionKey) ?? [];
    existing.push(
      { role: 'user', content: userText },
      { role: 'assistant', content: storedAssistantContent },
    );

    const maxMessages = Math.max(2, this.maxHistoryTurns * 2);
    if (existing.length > maxMessages) {
      existing.splice(0, existing.length - maxMessages);
    }
    this.sessionHistories.set(sessionKey, existing);
  }

  private async appendDailyTurnSummary(params: {
    now: Date;
    channel: ChannelId;
    userText: string;
    replyText: string;
    toolNames: string[];
  }): Promise<void> {
    const memory = this.ctx.get(KIMINO_SERVICES.MEMORY);
    if (!memory) {
      return;
    }

    const cfg = this.ctx.get(KIMINO_SERVICES.CONFIG)?.get();
    const timezone = cfg?.timezone ?? 'Asia/Shanghai';
    const displayName = this.getDisplayName();
    const dateStr = formatLocalDateYmd(params.now, timezone);
    const toolSuffix =
      params.toolNames.length > 0 ? ` [tools: ${params.toolNames.join(', ')}]` : '';

    try {
      await memory.appendDailyEpisode(
        {
          timestamp: params.now.toISOString(),
          channel: params.channel,
          category: 'chat',
          summary: `你: ${truncateText(params.userText, 120)} | ${displayName}: ${truncateText(params.replyText, 160)}${toolSuffix}`,
        },
        dateStr,
      );
    } catch (error) {
      this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportDegraded('kimino.butler:daily-log', error);
    }
  }

  private getDisplayName(): string {
    return this.ctx.get(KIMINO_SERVICES.CONFIG)?.get().soul.displayName?.trim() || 'Kimino';
  }

  private async deliverIfPossible(
    message: OutboundChannelMessage,
    shouldDeliver: boolean,
  ): Promise<OutboundSendResult | undefined> {
    if (!shouldDeliver) {
      return undefined;
    }
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (!channels || !channels.getAdapter(message.channel)) {
      return undefined;
    }
    return channels.send(message);
  }
}
