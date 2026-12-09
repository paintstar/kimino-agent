import {
  SOUL_PIXEL_BADGES,
  type ApprovalTicket,
  type OutboundApprovalPrompt,
  type SoulEmotionTag,
  type SoulPixelState,
} from '@kimino/core';

export interface FeishuApprovalButtonValue {
  kiminoApproval: true;
  ticketToken: string;
  optionKey: string;
  decision: 'approve' | 'reject';
  chatId: string;
}

export interface ParsedFeishuApprovalAction {
  ticketToken: string;
  optionKey: string;
  decision?: 'approve' | 'reject';
  chatId?: string;
}

export function formatSoulPixelBadge(
  pixelState?: SoulPixelState,
  soulDisplayName: string = 'Kimino',
): string | undefined {
  if (!pixelState) {
    return undefined;
  }
  const meta = SOUL_PIXEL_BADGES[pixelState];
  if (!meta) {
    return undefined;
  }
  const cleanName = soulDisplayName.trim() || 'Kimino';
  return `${meta.symbol} ${cleanName} · ${meta.labelZh}`;
}

export interface BuildFeishuRichCardOptions {
  text: string;
  title?: string;
  pixelStateBadge?: SoulPixelState;
  soulDisplayName?: string;
  stickerImageKey?: string;
  emotionSticker?: SoulEmotionTag;
  deeplinkUrl?: string;
  deeplinkLabel?: string;
}

/**
 * Builds a Feishu interactive message card supporting Markdown, custom Soul sticker images,
 * live pixel avatar state badges, and DeepLink jump buttons.
 */
export function buildFeishuRichCard(
  options: BuildFeishuRichCardOptions,
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: options.text,
    },
  ];

  if (options.stickerImageKey) {
    elements.push({
      tag: 'img',
      img_key: options.stickerImageKey,
      alt: {
        tag: 'plain_text',
        content: options.emotionSticker ?? 'soul_sticker',
      },
      mode: 'fit_horizontal',
      compact_width: true,
    });
  }

  if (options.deeplinkUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: options.deeplinkLabel ?? '立即打开',
          },
          type: 'primary',
          url: options.deeplinkUrl,
        },
      ],
    });
  }

  const badgeText = formatSoulPixelBadge(options.pixelStateBadge, options.soulDisplayName);
  if (badgeText) {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: badgeText,
        },
      ],
    });
  }

  const card: Record<string, unknown> = {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    elements,
  };

  if (options.title) {
    card.header = {
      template: 'wathet',
      title: {
        tag: 'plain_text',
        content: options.title,
      },
    };
  }

  return card;
}

export interface BuildFeishuApprovalCardOptions {
  chatId: string;
  text: string;
  prompt: OutboundApprovalPrompt;
  pixelStateBadge?: SoulPixelState;
  soulDisplayName?: string;
  stickerImageKey?: string;
  emotionSticker?: SoulEmotionTag;
  deeplinkUrl?: string;
  deeplinkLabel?: string;
}

/**
 * Builds a native Feishu interactive approval card with action buttons bound to
 * `ticketToken` + `optionKey`.
 */
export function buildFeishuApprovalCard(
  options: BuildFeishuApprovalCardOptions,
): Record<string, unknown> {
  const { prompt } = options;
  const bodyLines: string[] = [];
  if (options.text.trim().length > 0) {
    bodyLines.push(options.text.trim());
    bodyLines.push('');
  }
  bodyLines.push(`**操作类型**：\`${prompt.actionType}\``);
  bodyLines.push(`**摘要**：${prompt.summary}`);
  bodyLines.push(`**过期时间**：${prompt.expiresAt}`);

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: bodyLines.join('\n'),
    },
  ];

  if (options.stickerImageKey) {
    elements.push({
      tag: 'img',
      img_key: options.stickerImageKey,
      alt: {
        tag: 'plain_text',
        content: options.emotionSticker ?? 'soul_sticker',
      },
      mode: 'fit_horizontal',
      compact_width: true,
    });
  }

  const actions: Record<string, unknown>[] = prompt.options.map((opt, idx) => {
    const buttonType =
      opt.decision === 'approve' ? (idx === 0 ? 'primary' : 'default') : 'danger';
    const value: FeishuApprovalButtonValue = {
      kiminoApproval: true,
      ticketToken: prompt.ticketToken,
      optionKey: opt.key,
      decision: opt.decision,
      chatId: options.chatId,
    };
    return {
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: opt.label,
      },
      type: buttonType,
      value,
    };
  });

  if (options.deeplinkUrl) {
    actions.push({
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: options.deeplinkLabel ?? '查看详情',
      },
      type: 'default',
      url: options.deeplinkUrl,
    });
  }

  elements.push({
    tag: 'hr',
  });
  elements.push({
    tag: 'action',
    actions,
  });

  const badgeText = formatSoulPixelBadge(options.pixelStateBadge, options.soulDisplayName);
  if (badgeText) {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: badgeText,
        },
      ],
    });
  }

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: `🔐 待确认 · ${prompt.title}`,
      },
    },
    elements,
  };
}

/**
 * Builds the in-place updated Feishu interactive card after an approval ticket
 * has been resolved (`"✅ 已处理"` state with action buttons removed).
 */
export function buildFeishuResolvedApprovalCard(
  ticket: ApprovalTicket,
  contextText?: string,
): Record<string, unknown> {
  const matchedOption = ticket.options.find((opt) => opt.key === ticket.selectedOptionKey);
  const selectedLabel = matchedOption?.label ?? ticket.selectedOptionKey ?? ticket.status;
  const isApproved = ticket.status === 'approved' || ticket.status === 'consumed';
  const statusDisplay = isApproved ? '已批准' : ticket.status === 'expired' ? '已过期' : '已拒绝 / 已取消';

  const lines: string[] = [];
  if (contextText && contextText.trim().length > 0) {
    lines.push(contextText.trim());
    lines.push('');
  }
  lines.push(`**操作类型**：\`${ticket.actionType}\``);
  lines.push(`**摘要**：${ticket.summary}`);
  lines.push(`**处理结果**：✅ 已处理（${selectedLabel} · ${statusDisplay}）`);
  if (ticket.resolvedAt) {
    lines.push(`**处理时间**：${ticket.resolvedAt}`);
  }

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: isApproved ? 'green' : 'grey',
      title: {
        tag: 'plain_text',
        content: `✅ 已处理 · ${ticket.actionType}`,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: lines.join('\n'),
      },
    ],
  };
}

/**
 * Extracts `ticketToken` and `optionKey` from a Feishu card button click `action.value`.
 */
export function parseFeishuApprovalActionValue(
  rawValue: unknown,
): ParsedFeishuApprovalAction | undefined {
  let obj: unknown = rawValue;
  if (typeof rawValue === 'string') {
    try {
      obj = JSON.parse(rawValue);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object') {
    return undefined;
  }
  const record = obj as Record<string, unknown>;
  const ticketToken =
    typeof record.ticketToken === 'string' && record.ticketToken.length > 0
      ? record.ticketToken
      : undefined;
  const optionKey =
    typeof record.optionKey === 'string' && record.optionKey.length > 0
      ? record.optionKey
      : undefined;

  if (!ticketToken || !optionKey) {
    return undefined;
  }

  const decision =
    record.decision === 'approve' || record.decision === 'reject'
      ? record.decision
      : undefined;
  const chatId =
    typeof record.chatId === 'string' && record.chatId.length > 0 ? record.chatId : undefined;

  return {
    ticketToken,
    optionKey,
    ...(decision ? { decision } : {}),
    ...(chatId ? { chatId } : {}),
  };
}
