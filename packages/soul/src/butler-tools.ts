import {
  CHATTINESS_TIERS,
  KIMINO_SERVICES,
  PRIORITY_TIERS,
  SOUL_EMOTION_TAGS,
  SOUL_PIXEL_STATES,
  WORKER_DRIVER_IDS,
  WORKER_SUPERVISION_POLICIES,
  WORKER_TASK_STATES,
  wrapUntrustedExternalContent,
  type ChannelId,
  type ChattinessTier,
  type Context,
  type JsonObject,
  type JsonValue,
  type LLMToolCall,
  type LLMToolDefinition,
  type MailCategory,
  type OutboundApprovalPrompt,
  type PriorityTier,
  type SoulEmotionTag,
  type SoulPixelState,
  type TaskStatus,
  type WorkerDriverId,
  type WorkerSupervisionPolicy,
  type WorkerTaskState,
} from '@kimino/core';
import type { SoulServiceImpl } from './soul-service.js';

const MAIL_CATEGORIES: readonly MailCategory[] = [
  'urgent',
  'action',
  'invoice',
  'newsletter',
  'noise',
];

const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'done', 'cancelled'];

export interface ButlerToolTurnState {
  channel: ChannelId;
  senderId: string;
  chatId: string;
  emotionSticker?: SoulEmotionTag;
  resolvedStickerPath?: string;
  pixelState?: SoulPixelState;
  pendingApprovalPrompt?: OutboundApprovalPrompt;
}

export const CORE_BUTLER_TOOL_NAMES = [
  'todo_create',
  'todo_list',
  'todo_complete',
  'todo_snooze',
  'knowledge_search',
  'knowledge_clip_url',
  'knowledge_write_note',
  'memory_recall',
  'soul_propose_patch',
  'attention_set_chattiness',
  'soul_express',
] as const;

export const DYNAMIC_CALENDAR_TOOL_NAMES = [
  'calendar_list_events',
  'calendar_create_event',
] as const;

export const DYNAMIC_MAIL_TOOL_NAMES = [
  'mail_list_messages',
  'mail_get_message',
  'mail_create_draft',
] as const;

export const DYNAMIC_WORKER_TOOL_NAMES = [
  'worker_list_projects',
  'worker_delegate_task',
  'worker_get_task',
  'worker_list_tasks',
] as const;

const CORE_TOOL_DEFINITIONS: readonly LLMToolDefinition[] = [
  {
    name: 'todo_create',
    description: '创建新的待办事项（Todo），支持优先级 P0..P3、截止时间与提醒时间。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '待办标题' },
        notes: { type: 'string', description: '可选备注说明' },
        priority: {
          type: 'string',
          enum: [...PRIORITY_TIERS],
          description: '优先级（默认 P2）',
        },
        dueAt: { type: 'string', description: '可选截止时间（ISO 8601 字符串）' },
        remindAt: { type: 'string', description: '可选提醒时间（ISO 8601 字符串）' },
        recurrenceRule: { type: 'string', description: '可选重复规则（如 daily / weekly）' },
      },
      required: ['title'],
    },
  },
  {
    name: 'todo_list',
    description: '查询待办事项列表，可按状态、优先级或截止时间过滤。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        statuses: {
          type: 'array',
          items: { type: 'string', enum: [...TASK_STATUSES] },
          description: '状态过滤列表（todo / doing / done / cancelled）',
        },
        priorities: {
          type: 'array',
          items: { type: 'string', enum: [...PRIORITY_TIERS] },
          description: '优先级过滤列表（P0..P3）',
        },
        dueBefore: { type: 'string', description: '筛选该 ISO 时间之前到期的任务' },
        limit: { type: 'number', description: '返回最大条数（默认 20）' },
      },
    },
  },
  {
    name: 'todo_complete',
    description: '将指定 ID 的待办事项标记为已完成（done）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办任务 ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'todo_snooze',
    description: '延后指定待办事项的提醒时间（snooze）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办任务 ID' },
        snoozeUntil: { type: 'string', description: '延后至该 ISO 8601 时间点再提醒' },
      },
      required: ['id', 'snoozeUntil'],
    },
  },
  {
    name: 'knowledge_search',
    description: '在本地 Markdown 知识库（Obsidian Vault）中进行混合检索（BM25 + 向量 RRF）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或问题' },
        limit: { type: 'number', description: '返回条数上限（默认 5）' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签过滤',
        },
        pathPrefix: { type: 'string', description: '可选相对路径前缀（如 knowledge/ 或 inbox/）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'knowledge_clip_url',
    description: '将指定网页 URL 抓取剪藏为干净的 Markdown 笔记存入本地知识库。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要剪藏的完整 http/https 链接' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选分类标签',
        },
        folder: {
          type: 'string',
          enum: ['knowledge', 'inbox'],
          description: '目标目录（默认 knowledge）',
        },
        customTitle: { type: 'string', description: '可选自定义标题' },
      },
      required: ['url'],
    },
  },
  {
    name: 'knowledge_write_note',
    description: '在本地知识库创建或更新一篇带 Frontmatter 的 Markdown 笔记。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        relativePath: {
          type: 'string',
          description: 'Vault 内相对路径（例如 knowledge/ earth-notes.md）',
        },
        title: { type: 'string', description: '笔记标题' },
        markdownBody: { type: 'string', description: 'Markdown 正文内容' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签列表',
        },
        sourceUrl: { type: 'string', description: '可选来源 URL' },
        summary: { type: 'string', description: '可选一句话摘要' },
      },
      required: ['relativePath', 'title', 'markdownBody'],
    },
  },
  {
    name: 'memory_recall',
    description: '从跨会话长期记忆与日常日记中混合召回相关历史片段。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '需要回忆的事件、偏好或话题' },
        limit: { type: 'number', description: '最大召回片段数（默认 5）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'soul_propose_patch',
    description:
      '提交修改 SOUL.md 核心设定的 Diff 提案（物理写锁保护，生成一次性审批票据交由用户确认，绝不直接写入）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        rationale: { type: 'string', description: '申请微调 SOUL.md 的原因说明' },
        proposedContent: { type: 'string', description: '完整的修改后 SOUL.md 文本内容' },
      },
      required: ['rationale', 'proposedContent'],
    },
  },
  {
    name: 'attention_set_chattiness',
    description:
      '切换管家的主动打扰活泼度档位（0=绝对勿扰，1=仅 P0 硬核管家，2=均衡搭档，3=元气常伴）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        tier: {
          type: 'number',
          enum: [...CHATTINESS_TIERS],
          description: '活泼度档位 0..3',
        },
      },
      required: ['tier'],
    },
  },
  {
    name: 'soul_express',
    description:
      '切换管家本轮回复的自定义表情贴纸（emotion）与五态像素化身状态徽章（pixelState）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        emotion: {
          type: 'string',
          enum: [...SOUL_EMOTION_TAGS],
          description: '自定义形象表情贴纸标签',
        },
        pixelState: {
          type: 'string',
          enum: [...SOUL_PIXEL_STATES],
          description: '五态像素化身运行状态',
        },
      },
    },
  },
];

const CALENDAR_TOOL_DEFINITIONS: readonly LLMToolDefinition[] = [
  {
    name: 'calendar_list_events',
    description: '查询指定时间区间内的日历日程列表。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        rangeStart: { type: 'string', description: '起始时间（ISO 8601）' },
        rangeEnd: { type: 'string', description: '结束时间（ISO 8601）' },
        providerId: { type: 'string', description: '可选日历源 ID' },
      },
      required: ['rangeStart', 'rangeEnd'],
    },
  },
  {
    name: 'calendar_create_event',
    description: '创建新日历日程并自动检测时间冲突。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '日程标题' },
        startAt: { type: 'string', description: '开始时间（ISO 8601）' },
        endAt: { type: 'string', description: '结束时间（ISO 8601）' },
        location: { type: 'string', description: '可选地点' },
        description: { type: 'string', description: '可选详细说明' },
        providerId: { type: 'string', description: '可选日历源 ID' },
      },
      required: ['title', 'startAt', 'endAt'],
    },
  },
];

const MAIL_TOOL_DEFINITIONS: readonly LLMToolDefinition[] = [
  {
    name: 'mail_list_messages',
    description: '查询收件箱邮件摘要列表，可按账号或智能分类（urgent/action/invoice/newsletter）筛选。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: '可选邮箱账户 ID' },
        categories: {
          type: 'array',
          items: { type: 'string', enum: [...MAIL_CATEGORIES] },
          description: '邮件分类过滤',
        },
        limit: { type: 'number', description: '最大返回封数（默认 10）' },
      },
    },
  },
  {
    name: 'mail_get_message',
    description: '读取单封邮件的完整详情与安全净化后的正文。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '邮件记录 ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'mail_create_draft',
    description: '在本地/草稿箱安全创建邮件草稿（不会直接对外发送邮件）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: '发件邮箱账户 ID' },
        to: {
          type: 'array',
          items: { type: 'string' },
          description: '收件人邮箱地址列表',
        },
        cc: {
          type: 'array',
          items: { type: 'string' },
          description: '可选抄送邮箱地址列表',
        },
        subject: { type: 'string', description: '邮件主题' },
        textBody: { type: 'string', description: '纯文本邮件正文' },
        inReplyToMessageId: { type: 'string', description: '可选回复的原邮件 Message-ID' },
      },
      required: ['accountId', 'to', 'subject', 'textBody'],
    },
  },
];

const WORKER_TOOL_DEFINITIONS: readonly LLMToolDefinition[] = [
  {
    name: 'worker_list_projects',
    description: '列出已注册的可委派工程仓库（PROJECTS.yaml）及其默认驱动（agy / codex / cc）。',
    parametersJsonSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'worker_delegate_task',
    description:
      '将代码开发、重构或深度排查任务委派给外部重度编码代理（agy / codex / cc）在独立 git worktree 或 scratch 目录中执行。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简明任务标题' },
        instruction: { type: 'string', description: '清晰完整的工程任务指令与验收要求' },
        projectId: { type: 'string', description: '目标注册项目 ID（非临时任务时填写）' },
        adHocScratch: { type: 'boolean', description: '是否在独立 scratch 目录执行临时无仓库任务' },
        driver: {
          type: 'string',
          enum: [...WORKER_DRIVER_IDS],
          description: '指定编码代理驱动（agy / codex / cc）',
        },
        policy: {
          type: 'string',
          enum: [...WORKER_SUPERVISION_POLICIES],
          description: '监工策略（默认 two_touch）',
        },
      },
      required: ['title', 'instruction'],
    },
  },
  {
    name: 'worker_get_task',
    description: '查询指定外部编码代理任务（agy / codex / cc）的当前状态、方案或 Diff 摘要。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Worker 任务 ID' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'worker_list_tasks',
    description: '列出外部编码代理任务列表，可按状态或项目 ID 过滤。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        states: {
          type: 'array',
          items: { type: 'string', enum: [...WORKER_TASK_STATES] },
          description: '按任务状态过滤',
        },
        projectId: { type: 'string', description: '按项目 ID 过滤' },
      },
    },
  },
];

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function asStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/**
 * Dynamically discovers mounted `Cordis` services (`kimino.calendar`, `kimino.mail`,
 * `kimino.workers`) alongside the 11 built-in core butler tools, and executes tool calls
 * with untrusted-content wrapping and pure JSON-serializable results.
 */
export class ButlerToolset {
  private readonly ctx: Context;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /**
   * Returns tool schemas in deterministic order:
   * 1. Fixed 11 core butler tools (maximizing static prefix KV-cache reuse)
   * 2. Optional dynamic tools (`calendar_*`, `mail_*`, `worker_*`) based on currently mounted services
   */
  getDefinitions(): LLMToolDefinition[] {
    const tools: LLMToolDefinition[] = [...CORE_TOOL_DEFINITIONS];

    if (this.ctx.get(KIMINO_SERVICES.CALENDAR)) {
      tools.push(...CALENDAR_TOOL_DEFINITIONS);
    }
    if (this.ctx.get(KIMINO_SERVICES.MAIL)) {
      tools.push(...MAIL_TOOL_DEFINITIONS);
    }
    if (this.ctx.get(KIMINO_SERVICES.WORKERS)) {
      tools.push(...WORKER_TOOL_DEFINITIONS);
    }

    return tools;
  }

  async execute(toolCall: LLMToolCall, turnState: ButlerToolTurnState): Promise<JsonValue> {
    const args = toolCall.arguments ?? {};

    try {
      switch (toolCall.name) {
        case 'todo_create':
          return await this.execTodoCreate(args);
        case 'todo_list':
          return await this.execTodoList(args);
        case 'todo_complete':
          return await this.execTodoComplete(args);
        case 'todo_snooze':
          return await this.execTodoSnooze(args);
        case 'knowledge_search':
          return await this.execKnowledgeSearch(args);
        case 'knowledge_clip_url':
          return await this.execKnowledgeClipUrl(args);
        case 'knowledge_write_note':
          return await this.execKnowledgeWriteNote(args);
        case 'memory_recall':
          return await this.execMemoryRecall(args);
        case 'soul_propose_patch':
          return await this.execSoulProposePatch(args, turnState);
        case 'attention_set_chattiness':
          return await this.execAttentionSetChattiness(args);
        case 'soul_express':
          return await this.execSoulExpress(args, turnState);
        case 'calendar_list_events':
          return await this.execCalendarListEvents(args);
        case 'calendar_create_event':
          return await this.execCalendarCreateEvent(args);
        case 'mail_list_messages':
          return await this.execMailListMessages(args);
        case 'mail_get_message':
          return await this.execMailGetMessage(args);
        case 'mail_create_draft':
          return await this.execMailCreateDraft(args);
        case 'worker_list_projects':
          return await this.execWorkerListProjects();
        case 'worker_delegate_task':
          return await this.execWorkerDelegateTask(args, turnState);
        case 'worker_get_task':
          return await this.execWorkerGetTask(args);
        case 'worker_list_tasks':
          return await this.execWorkerListTasks(args);
        default:
          return {
            ok: false,
            error: `Unknown or unmounted tool: "${toolCall.name}"`,
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: message,
      };
    }
  }

  private async execTodoCreate(args: JsonObject): Promise<JsonValue> {
    const todo = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todo) {
      return { ok: false, error: 'Service kimino.todo is not mounted' };
    }
    const title = asString(args.title);
    if (!title) {
      return { ok: false, error: 'Missing required parameter: title' };
    }
    const priority = asString(args.priority) as PriorityTier | undefined;
    const created = await todo.create({
      title,
      ...(asString(args.notes) ? { notes: asString(args.notes)! } : {}),
      ...(priority && (PRIORITY_TIERS as readonly string[]).includes(priority) ? { priority } : {}),
      ...(asString(args.dueAt) ? { dueAt: asString(args.dueAt)! } : {}),
      ...(asString(args.remindAt) ? { remindAt: asString(args.remindAt)! } : {}),
      ...(asString(args.recurrenceRule) ? { recurrenceRule: asString(args.recurrenceRule)! } : {}),
      sourceType: 'im',
    });
    return { ok: true, task: JSON.parse(JSON.stringify(created)) as JsonObject };
  }

  private async execTodoList(args: JsonObject): Promise<JsonValue> {
    const todo = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todo) {
      return { ok: false, error: 'Service kimino.todo is not mounted' };
    }
    const statuses = asStringArray(args.statuses)?.filter((s): s is TaskStatus =>
      (TASK_STATUSES as readonly string[]).includes(s),
    );
    const priorities = asStringArray(args.priorities)?.filter((p): p is PriorityTier =>
      (PRIORITY_TIERS as readonly string[]).includes(p),
    );
    const dueBefore = asString(args.dueBefore);
    const limit = asNumber(args.limit) ?? 20;

    const tasks = await todo.list({
      ...(statuses && statuses.length > 0 ? { statuses } : {}),
      ...(priorities && priorities.length > 0 ? { priorities } : {}),
      ...(dueBefore ? { dueBefore } : {}),
      limit,
    });
    return { ok: true, tasks: JSON.parse(JSON.stringify(tasks)) as JsonValue };
  }

  private async execTodoComplete(args: JsonObject): Promise<JsonValue> {
    const todo = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todo) {
      return { ok: false, error: 'Service kimino.todo is not mounted' };
    }
    const id = asString(args.id);
    if (!id) {
      return { ok: false, error: 'Missing required parameter: id' };
    }
    const task = await todo.complete(id);
    return { ok: true, task: JSON.parse(JSON.stringify(task)) as JsonObject };
  }

  private async execTodoSnooze(args: JsonObject): Promise<JsonValue> {
    const todo = this.ctx.get(KIMINO_SERVICES.TODO);
    if (!todo) {
      return { ok: false, error: 'Service kimino.todo is not mounted' };
    }
    const id = asString(args.id);
    const snoozeUntil = asString(args.snoozeUntil);
    if (!id || !snoozeUntil) {
      return { ok: false, error: 'Missing required parameters: id, snoozeUntil' };
    }
    const task = await todo.snooze(id, snoozeUntil);
    return { ok: true, task: JSON.parse(JSON.stringify(task)) as JsonObject };
  }

  private async execKnowledgeSearch(args: JsonObject): Promise<JsonValue> {
    const knowledge = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
    if (!knowledge) {
      return { ok: false, error: 'Service kimino.knowledge is not mounted' };
    }
    const query = asString(args.query);
    if (!query) {
      return { ok: false, error: 'Missing required parameter: query' };
    }
    const tags = asStringArray(args.tags);
    const pathPrefix = asString(args.pathPrefix);
    const limit = asNumber(args.limit) ?? 5;

    const hits = await knowledge.search(query, {
      limit,
      ...(tags ? { tags } : {}),
      ...(pathPrefix ? { pathPrefix } : {}),
    });

    return {
      ok: true,
      hits: hits.map((hit) => ({
        chunkId: hit.chunkId,
        relativePath: hit.relativePath,
        title: hit.title,
        ...(hit.heading ? { heading: hit.heading } : {}),
        rrfScore: hit.rrfScore,
        snippet: wrapUntrustedExternalContent(hit.relativePath, hit.snippet),
      })),
    };
  }

  private async execKnowledgeClipUrl(args: JsonObject): Promise<JsonValue> {
    const knowledge = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
    if (!knowledge) {
      return { ok: false, error: 'Service kimino.knowledge is not mounted' };
    }
    const url = asString(args.url);
    if (!url) {
      return { ok: false, error: 'Missing required parameter: url' };
    }
    const folderRaw = asString(args.folder);
    const folder: 'knowledge' | 'inbox' | undefined =
      folderRaw === 'inbox' ? 'inbox' : folderRaw === 'knowledge' ? 'knowledge' : undefined;
    const tags = asStringArray(args.tags);
    const customTitle = asString(args.customTitle);

    const meta = await knowledge.clipUrl(url, {
      ...(tags ? { tags } : {}),
      ...(folder ? { folder } : {}),
      ...(customTitle ? { customTitle } : {}),
    });

    return {
      ok: true,
      document: {
        relativePath: meta.relativePath,
        title: wrapUntrustedExternalContent(url, meta.title),
        tags: meta.tags,
        ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
        ...(meta.summary ? { summary: wrapUntrustedExternalContent(url, meta.summary) } : {}),
        updatedAt: meta.updatedAt,
      },
    };
  }

  private async execKnowledgeWriteNote(args: JsonObject): Promise<JsonValue> {
    const knowledge = this.ctx.get(KIMINO_SERVICES.KNOWLEDGE);
    if (!knowledge) {
      return { ok: false, error: 'Service kimino.knowledge is not mounted' };
    }
    const relativePath = asString(args.relativePath);
    const title = asString(args.title);
    const markdownBody = typeof args.markdownBody === 'string' ? args.markdownBody : undefined;
    if (!relativePath || !title || markdownBody === undefined) {
      return { ok: false, error: 'Missing required parameters: relativePath, title, markdownBody' };
    }
    const tags = asStringArray(args.tags);
    const sourceUrl = asString(args.sourceUrl);
    const summary = asString(args.summary);

    const meta = await knowledge.saveNote({
      relativePath,
      title,
      markdownBody,
      ...(tags ? { tags } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(summary ? { summary } : {}),
    });
    return { ok: true, document: JSON.parse(JSON.stringify(meta)) as JsonObject };
  }

  private async execMemoryRecall(args: JsonObject): Promise<JsonValue> {
    const memory = this.ctx.get(KIMINO_SERVICES.MEMORY);
    if (!memory) {
      return { ok: false, error: 'Service kimino.memory is not mounted' };
    }
    const query = asString(args.query);
    if (!query) {
      return { ok: false, error: 'Missing required parameter: query' };
    }
    const limit = asNumber(args.limit) ?? 5;
    const hits = await memory.recallArchival(query, limit);
    return {
      ok: true,
      hits: hits.map((hit) => ({
        chunkId: hit.chunkId,
        relativePath: hit.relativePath,
        title: hit.title,
        ...(hit.heading ? { heading: hit.heading } : {}),
        rrfScore: hit.rrfScore,
        snippet: wrapUntrustedExternalContent(hit.relativePath, hit.snippet),
      })),
    };
  }

  private async execSoulProposePatch(
    args: JsonObject,
    turnState: ButlerToolTurnState,
  ): Promise<JsonValue> {
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soul) {
      return { ok: false, error: 'Service kimino.soul is not mounted' };
    }
    const rationale = asString(args.rationale);
    const proposedContent =
      typeof args.proposedContent === 'string' ? args.proposedContent : undefined;
    if (!rationale || !proposedContent) {
      return { ok: false, error: 'Missing required parameters: rationale, proposedContent' };
    }

    const proposal = await (soul as SoulServiceImpl).proposeSoulPatch({
      rationale,
      proposedContent,
      boundChannel: turnState.channel,
      boundSenderId: turnState.senderId,
    });

    const ticket = this.ctx.get(KIMINO_SERVICES.APPROVAL)?.getTicket(proposal.approvalToken);
    if (ticket) {
      turnState.pendingApprovalPrompt = {
        ticketToken: ticket.token,
        actionType: ticket.actionType,
        title: '申请微调 SOUL.md 核心设定',
        summary: `${rationale}\n\n${proposal.unifiedDiff}`,
        options: ticket.options,
        expiresAt: ticket.expiresAt,
      };
    }

    return {
      ok: true,
      proposalId: proposal.id,
      approvalToken: proposal.approvalToken,
      unifiedDiff: proposal.unifiedDiff,
      createdAt: proposal.createdAt,
    };
  }

  private async execAttentionSetChattiness(args: JsonObject): Promise<JsonValue> {
    const attention = this.ctx.get(KIMINO_SERVICES.ATTENTION);
    if (!attention) {
      return { ok: false, error: 'Service kimino.attention is not mounted' };
    }
    const tierNum = asNumber(args.tier);
    if (tierNum === undefined || !(CHATTINESS_TIERS as readonly number[]).includes(tierNum)) {
      return { ok: false, error: 'Invalid tier: expected 0, 1, 2, or 3' };
    }
    const tier = tierNum as ChattinessTier;
    await attention.setChattiness(tier);
    return { ok: true, chattiness: tier };
  }

  private async execSoulExpress(
    args: JsonObject,
    turnState: ButlerToolTurnState,
  ): Promise<JsonValue> {
    const soul = this.ctx.get(KIMINO_SERVICES.SOUL);
    if (!soul) {
      return { ok: false, error: 'Service kimino.soul is not mounted' };
    }

    const emotionRaw = asString(args.emotion);
    const pixelRaw = asString(args.pixelState);

    if (emotionRaw && (SOUL_EMOTION_TAGS as readonly string[]).includes(emotionRaw)) {
      const emotion = emotionRaw as SoulEmotionTag;
      turnState.emotionSticker = emotion;
      turnState.resolvedStickerPath = soul.resolveStickerPath(emotion);
    }

    if (pixelRaw && (SOUL_PIXEL_STATES as readonly string[]).includes(pixelRaw)) {
      const pixelState = pixelRaw as SoulPixelState;
      turnState.pixelState = pixelState;
      await soul.setPixelState(pixelState);
    }

    return {
      ok: true,
      ...(turnState.emotionSticker ? { emotionSticker: turnState.emotionSticker } : {}),
      ...(turnState.resolvedStickerPath ? { stickerPath: turnState.resolvedStickerPath } : {}),
      ...(turnState.pixelState ? { pixelState: turnState.pixelState } : {}),
    };
  }

  private async execCalendarListEvents(args: JsonObject): Promise<JsonValue> {
    const calendar = this.ctx.get(KIMINO_SERVICES.CALENDAR);
    if (!calendar) {
      return { ok: false, error: 'Service kimino.calendar is not mounted' };
    }
    const rangeStart = asString(args.rangeStart);
    const rangeEnd = asString(args.rangeEnd);
    if (!rangeStart || !rangeEnd) {
      return { ok: false, error: 'Missing required parameters: rangeStart, rangeEnd' };
    }
    const events = await calendar.listEvents(rangeStart, rangeEnd, asString(args.providerId));
    return { ok: true, events: JSON.parse(JSON.stringify(events)) as JsonValue };
  }

  private async execCalendarCreateEvent(args: JsonObject): Promise<JsonValue> {
    const calendar = this.ctx.get(KIMINO_SERVICES.CALENDAR);
    if (!calendar) {
      return { ok: false, error: 'Service kimino.calendar is not mounted' };
    }
    const title = asString(args.title);
    const startAt = asString(args.startAt);
    const endAt = asString(args.endAt);
    if (!title || !startAt || !endAt) {
      return { ok: false, error: 'Missing required parameters: title, startAt, endAt' };
    }
    const conflictReport = await calendar.checkConflicts(startAt, endAt);
    const created = await calendar.createEvent({
      title,
      startAt,
      endAt,
      ...(asString(args.location) ? { location: asString(args.location)! } : {}),
      ...(asString(args.description) ? { description: asString(args.description)! } : {}),
      ...(asString(args.providerId) ? { providerId: asString(args.providerId)! } : {}),
    });
    return {
      ok: true,
      event: JSON.parse(JSON.stringify(created)) as JsonObject,
      hasConflict: conflictReport.hasConflict,
      overlappingEvents: JSON.parse(
        JSON.stringify(conflictReport.overlappingEvents),
      ) as JsonValue,
    };
  }

  private async execMailListMessages(args: JsonObject): Promise<JsonValue> {
    const mail = this.ctx.get(KIMINO_SERVICES.MAIL);
    if (!mail) {
      return { ok: false, error: 'Service kimino.mail is not mounted' };
    }
    const categories = asStringArray(args.categories)?.filter((c): c is MailCategory =>
      (MAIL_CATEGORIES as readonly string[]).includes(c),
    );
    const accountId = asString(args.accountId);
    const limit = asNumber(args.limit) ?? 10;

    const messages = await mail.listMessages({
      ...(accountId ? { accountId } : {}),
      ...(categories && categories.length > 0 ? { categories } : {}),
      limit,
    });

    return {
      ok: true,
      messages: messages.map((msg) => ({
        id: msg.id,
        accountId: msg.accountId,
        uid: msg.uid,
        messageId: msg.messageId,
        fromAddr: msg.fromAddr,
        receivedAt: msg.receivedAt,
        category: msg.category,
        subject: wrapUntrustedExternalContent(`mail:${msg.fromAddr}`, msg.subject),
        ...(msg.summary
          ? { summary: wrapUntrustedExternalContent(`mail:${msg.fromAddr}`, msg.summary) }
          : {}),
      })),
    };
  }

  private async execMailGetMessage(args: JsonObject): Promise<JsonValue> {
    const mail = this.ctx.get(KIMINO_SERVICES.MAIL);
    if (!mail) {
      return { ok: false, error: 'Service kimino.mail is not mounted' };
    }
    const id = asString(args.id);
    if (!id) {
      return { ok: false, error: 'Missing required parameter: id' };
    }
    const detail = await mail.getMessage(id);
    if (!detail) {
      return { ok: false, error: `Mail message not found: ${id}` };
    }
    return {
      ok: true,
      message: {
        id: detail.id,
        accountId: detail.accountId,
        fromAddr: detail.fromAddr,
        toAddrs: detail.toAddrs,
        ccAddrs: detail.ccAddrs,
        receivedAt: detail.receivedAt,
        category: detail.category,
        subject: wrapUntrustedExternalContent(`mail:${detail.fromAddr}`, detail.subject),
        body: wrapUntrustedExternalContent(`mail:${detail.fromAddr}`, detail.sanitizedBody),
      },
    };
  }

  private async execMailCreateDraft(args: JsonObject): Promise<JsonValue> {
    const mail = this.ctx.get(KIMINO_SERVICES.MAIL);
    if (!mail) {
      return { ok: false, error: 'Service kimino.mail is not mounted' };
    }
    const accountId = asString(args.accountId);
    const to = asStringArray(args.to);
    const subject = asString(args.subject);
    const textBody = typeof args.textBody === 'string' ? args.textBody : undefined;
    if (!accountId || !to || to.length === 0 || !subject || textBody === undefined) {
      return { ok: false, error: 'Missing required parameters: accountId, to, subject, textBody' };
    }
    const cc = asStringArray(args.cc);
    const inReplyToMessageId = asString(args.inReplyToMessageId);
    const draft = await mail.createDraft({
      accountId,
      to,
      ...(cc ? { cc } : {}),
      subject,
      textBody,
      ...(inReplyToMessageId ? { inReplyToMessageId } : {}),
    });
    return { ok: true, draft: JSON.parse(JSON.stringify(draft)) as JsonObject };
  }

  private async execWorkerListProjects(): Promise<JsonValue> {
    const workers = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workers) {
      return { ok: false, error: 'Service kimino.workers is not mounted' };
    }
    const projects = await workers.listProjects();
    return { ok: true, projects: JSON.parse(JSON.stringify(projects)) as JsonValue };
  }

  private async execWorkerDelegateTask(
    args: JsonObject,
    turnState: ButlerToolTurnState,
  ): Promise<JsonValue> {
    const workers = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workers) {
      return { ok: false, error: 'Service kimino.workers is not mounted' };
    }
    const title = asString(args.title);
    const instruction = asString(args.instruction);
    if (!title || !instruction) {
      return { ok: false, error: 'Missing required parameters: title, instruction' };
    }
    const driverRaw = asString(args.driver);
    const driver =
      driverRaw && (WORKER_DRIVER_IDS as readonly string[]).includes(driverRaw)
        ? (driverRaw as WorkerDriverId)
        : undefined;
    const policyRaw = asString(args.policy);
    const policy =
      policyRaw && (WORKER_SUPERVISION_POLICIES as readonly string[]).includes(policyRaw)
        ? (policyRaw as WorkerSupervisionPolicy)
        : undefined;

    const snapshot = await workers.delegateTask({
      title,
      instruction,
      ...(asString(args.projectId) ? { projectId: asString(args.projectId)! } : {}),
      ...(typeof args.adHocScratch === 'boolean' ? { adHocScratch: args.adHocScratch } : {}),
      ...(driver ? { driver } : {}),
      ...(policy ? { policy } : {}),
      requestedByChannel: turnState.channel,
      requestedBySenderId: turnState.senderId,
    });
    return { ok: true, task: JSON.parse(JSON.stringify(snapshot)) as JsonObject };
  }

  private async execWorkerGetTask(args: JsonObject): Promise<JsonValue> {
    const workers = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workers) {
      return { ok: false, error: 'Service kimino.workers is not mounted' };
    }
    const taskId = asString(args.taskId);
    if (!taskId) {
      return { ok: false, error: 'Missing required parameter: taskId' };
    }
    const snapshot = await workers.getTask(taskId);
    return {
      ok: Boolean(snapshot),
      task: snapshot ? (JSON.parse(JSON.stringify(snapshot)) as JsonObject) : null,
    };
  }

  private async execWorkerListTasks(args: JsonObject): Promise<JsonValue> {
    const workers = this.ctx.get(KIMINO_SERVICES.WORKERS);
    if (!workers) {
      return { ok: false, error: 'Service kimino.workers is not mounted' };
    }
    const states = asStringArray(args.states)?.filter((s): s is WorkerTaskState =>
      (WORKER_TASK_STATES as readonly string[]).includes(s),
    );
    const projectId = asString(args.projectId);
    const tasks = await workers.listTasks({
      ...(states && states.length > 0 ? { states } : {}),
      ...(projectId ? { projectId } : {}),
    });
    return { ok: true, tasks: JSON.parse(JSON.stringify(tasks)) as JsonValue };
  }
}
