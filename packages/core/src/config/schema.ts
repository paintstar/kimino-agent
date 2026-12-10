import { z } from 'zod';

export const LLMSlotConfigSchema = z.object({
  provider: z.string().min(1).default('anthropic'),
  model: z.string().min(1).default('claude-sonnet-4-5'),
  apiKeyEnv: z.string().default('ANTHROPIC_API_KEY'),
  baseUrl: z.string().default(''),
  temperature: z.number().min(0).max(2).default(0.6),
  maxTokens: z.number().int().positive().default(4096),
});

export const PathsConfigSchema = z.object({
  vaultDir: z.string().min(1).default('~/kimino-vault'),
  runtimeDir: z.string().min(1).default('~/.kimino'),
  dbPath: z.string().min(1).default('~/.kimino/kimino.db'),
  statePath: z.string().min(1).default('~/.kimino/state.json'),
  sessionsDir: z.string().min(1).default('~/.kimino/sessions'),
  modelsDir: z.string().min(1).default('~/.kimino/models'),
  scratchDir: z.string().min(1).default('~/.kimino/scratch'),
  worktreesDir: z.string().min(1).default('~/.kimino/worktrees'),
});

export const LLMConfigSchema = z.object({
  slots: z
    .object({
      chat: LLMSlotConfigSchema.default({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.6,
        maxTokens: 4096,
      }),
      fast: LLMSlotConfigSchema.default({
        provider: 'google',
        model: 'gemini-2.5-flash',
        apiKeyEnv: 'GEMINI_API_KEY',
        baseUrl: '',
        temperature: 0.2,
        maxTokens: 1024,
      }),
      dream: LLMSlotConfigSchema.default({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.4,
        maxTokens: 8192,
      }),
    })
    .default({
      chat: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.6,
        maxTokens: 4096,
      },
      fast: {
        provider: 'google',
        model: 'gemini-2.5-flash',
        apiKeyEnv: 'GEMINI_API_KEY',
        baseUrl: '',
        temperature: 0.2,
        maxTokens: 1024,
      },
      dream: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.4,
        maxTokens: 8192,
      },
    }),
});

export const EmbeddingConfigSchema = z.object({
  mode: z.enum(['local_first', 'local_only', 'cloud_only']).default('local_first'),
  dimensions: z.number().int().positive().default(1024),
  local: z
    .object({
      model: z.string().default('BAAI/bge-m3'),
      modelDir: z.string().default('~/.kimino/models/embedding'),
      batchSize: z.number().int().positive().default(16),
    })
    .default({
      model: 'BAAI/bge-m3',
      modelDir: '~/.kimino/models/embedding',
      batchSize: 16,
    }),
  cloudFallback: z
    .object({
      enabled: z.boolean().default(true),
      provider: z.string().default('openai'),
      model: z.string().default('text-embedding-3-small'),
      apiKeyEnv: z.string().default('OPENAI_API_KEY'),
      baseUrl: z.string().default(''),
    })
    .default({
      enabled: true,
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseUrl: '',
    }),
});

export const SpeechConfigSchema = z.object({
  mode: z.enum(['local_first', 'local_only', 'cloud_only']).default('local_first'),
  ffmpegBin: z.string().default('ffmpeg'),
  local: z
    .object({
      whisperBin: z.string().default('whisper-cli'),
      modelPath: z.string().default('~/.kimino/models/whisper/ggml-large-v3-turbo.bin'),
      language: z.string().default('auto'),
    })
    .default({
      whisperBin: 'whisper-cli',
      modelPath: '~/.kimino/models/whisper/ggml-large-v3-turbo.bin',
      language: 'auto',
    }),
  cloudFallback: z
    .object({
      enabled: z.boolean().default(true),
      provider: z.string().default('openai'),
      model: z.string().default('gpt-4o-mini-transcribe'),
      apiKeyEnv: z.string().default('OPENAI_API_KEY'),
      baseUrl: z.string().default(''),
    })
    .default({
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseUrl: '',
    }),
});

export const SoulStickersConfigSchema = z.object({
  ack_peace: z.string().default('ack_peace.webp'),
  question_chin: z.string().default('question_chin.webp'),
  protest_pout: z.string().default('protest_pout.webp'),
  happy_clap: z.string().default('happy_clap.webp'),
  gentle_goodnight: z.string().default('gentle_goodnight.webp'),
  animated_cheer: z.string().default('animated_cheer.webp'),
});

export const SoulConfigSchema = z.object({
  name: z.string().default('Kimino'),
  displayName: z.string().default('Kimino'),
  writeLock: z.boolean().default(true),
  nightlyDreamCron: z.string().default('30 3 * * *'),
  assets: z
    .object({
      portraitDir: z.string().default('~/.kimino/assets/portraits'),
      pixelAvatarDir: z.string().default('~/.kimino/assets/pixel-avatar'),
      stickers: SoulStickersConfigSchema.default({
        ack_peace: 'ack_peace.webp',
        question_chin: 'question_chin.webp',
        protest_pout: 'protest_pout.webp',
        happy_clap: 'happy_clap.webp',
        gentle_goodnight: 'gentle_goodnight.webp',
        animated_cheer: 'animated_cheer.webp',
      }),
    })
    .default({
      portraitDir: '~/.kimino/assets/portraits',
      pixelAvatarDir: '~/.kimino/assets/pixel-avatar',
      stickers: {
        ack_peace: 'ack_peace.webp',
        question_chin: 'question_chin.webp',
        protest_pout: 'protest_pout.webp',
        happy_clap: 'happy_clap.webp',
        gentle_goodnight: 'gentle_goodnight.webp',
        animated_cheer: 'animated_cheer.webp',
      },
    }),
});

export const AttentionConfigSchema = z.object({
  defaultChattiness: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).default(2),
  quietHours: z
    .object({
      enabled: z.boolean().default(true),
      start: z.string().regex(/^\d{2}:\d{2}$/).default('00:30'),
      end: z.string().regex(/^\d{2}:\d{2}$/).default('08:30'),
    })
    .default({
      enabled: true,
      start: '00:30',
      end: '08:30',
    }),
  morningBriefingCron: z.string().default('35 8 * * *'),
  eveningBriefingCron: z.string().default('30 22 * * *'),
  maxUnansweredCasualCount: z.number().int().nonnegative().default(2),
  fallbackChannels: z.array(z.string()).default(['feishu', 'weixin-official']),
});

export const ApprovalConfigSchema = z.object({
  defaultTtlSeconds: z.number().int().positive().default(1800),
  cleanupIntervalSeconds: z.number().int().positive().default(60),
});

export const ChannelsConfigSchema = z.object({
  feishu: z
    .object({
      enabled: z.boolean().default(false),
      appId: z.string().default(''),
      appSecret: z.string().default(''),
      allowedSenderIds: z.array(z.string()).default([]),
      streamingCards: z.boolean().default(true),
    })
    .default({
      enabled: false,
      appId: '',
      appSecret: '',
      allowedSenderIds: [],
      streamingCards: true,
    }),
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      botToken: z.string().default(''),
      allowedSenderIds: z.array(z.string()).default([]),
      proxyUrl: z.string().default(''),
    })
    .default({
      enabled: false,
      botToken: '',
      allowedSenderIds: [],
      proxyUrl: '',
    }),
  weixinOfficial: z
    .object({
      enabled: z.boolean().default(false),
      sessionFile: z.string().default('~/.kimino/sessions/weixin-official.json'),
      pollTimeoutMs: z.number().int().positive().default(30000),
      allowedSenderIds: z.array(z.string()).default([]),
    })
    .default({
      enabled: false,
      sessionFile: '~/.kimino/sessions/weixin-official.json',
      pollTimeoutMs: 30000,
      allowedSenderIds: [],
    }),
  qqOfficial: z
    .object({
      enabled: z.boolean().default(false),
      appId: z.string().default(''),
      clientSecret: z.string().default(''),
      sandbox: z.boolean().default(true),
      allowedSenderIds: z.array(z.string()).default([]),
    })
    .default({
      enabled: false,
      appId: '',
      clientSecret: '',
      sandbox: true,
      allowedSenderIds: [],
    }),
});

export const MailEndpointSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  secure: z.boolean().default(true),
  user: z.string().default(''),
  password: z.string().default(''),
});

export const MailAccountConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().default('Inbox'),
  enabled: z.boolean().default(false),
  email: z.string().default(''),
  imap: MailEndpointSchema,
  smtp: MailEndpointSchema.optional(),
  folders: z.array(z.string()).default(['INBOX']),
});

export const MailConfigSchema = z.object({
  enabled: z.boolean().default(false),
  pollFallbackMinutes: z.number().int().positive().default(10),
  accounts: z.array(MailAccountConfigSchema).default([]),
});

export const CalendarProviderConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().default('Calendar'),
  enabled: z.boolean().default(false),
  serverUrl: z.string().min(1),
  username: z.string().default(''),
  password: z.string().default(''),
  defaultCalendarName: z.string().default('Personal'),
});

export const CalendarConfigSchema = z.object({
  enabled: z.boolean().default(false),
  syncIntervalMinutes: z.number().int().positive().default(15),
  reminderLeadMinutes: z.number().int().nonnegative().default(15),
  providers: z.array(CalendarProviderConfigSchema).default([]),
});

export const AcgGameRadarConfigSchema = z.object({
  game: z.enum(['wuthering_waves', 'genshin', 'zzz', 'hsr', 'other']),
  displayName: z.string().min(1),
  enabled: z.boolean().default(true),
  currencyName: z.string().default('兑换码奖励'),
  bilibiliUid: z.string().default(''),
  communitySource: z.enum(['kurobbs', 'miyoushe', 'bilibili', 'custom']).default('bilibili'),
  rssRoutes: z.array(z.string()).default([]),
});

export const DEFAULT_ACG_GAMES: z.infer<typeof AcgGameRadarConfigSchema>[] = [
  {
    game: 'wuthering_waves',
    displayName: '鸣潮',
    enabled: true,
    currencyName: '星声',
    bilibiliUid: '1955897084',
    communitySource: 'kurobbs',
    rssRoutes: ['/bilibili/user/dynamic/1955897084', '/kurobbs/ww/news'],
  },
  {
    game: 'genshin',
    displayName: '原神',
    enabled: true,
    currencyName: '原石',
    bilibiliUid: '401742377',
    communitySource: 'miyoushe',
    rssRoutes: ['/bilibili/user/dynamic/401742377', '/mihoyo/bbs/official/2'],
  },
  {
    game: 'zzz',
    displayName: '绝区零',
    enabled: true,
    currencyName: '菲林',
    bilibiliUid: '1636034895',
    communitySource: 'miyoushe',
    rssRoutes: ['/bilibili/user/dynamic/1636034895', '/mihoyo/bbs/official/8'],
  },
  {
    game: 'hsr',
    displayName: '崩坏：星穹铁道',
    enabled: true,
    currencyName: '星琼',
    bilibiliUid: '1340190821',
    communitySource: 'miyoushe',
    rssRoutes: ['/bilibili/user/dynamic/1340190821', '/mihoyo/bbs/official/6'],
  },
];

export const AcgRadarConfigSchema = z.object({
  enabled: z.boolean().default(true),
  rsshubBaseUrl: z.string().default('http://127.0.0.1:1200'),
  pollIntervalMinutes: z.number().int().positive().default(15),
  codeExpiryTodoLeadHours: z.number().positive().default(2),
  ticketAlertLeadMinutes: z.number().int().positive().default(15),
  games: z.array(AcgGameRadarConfigSchema).default(DEFAULT_ACG_GAMES),
});

export const FeedSourceConfigSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.string().min(1),
  category: z.string().default('general'),
  enabled: z.boolean().default(true),
});

export const FeedsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  pollIntervalMinutes: z.number().int().positive().default(60),
  digestCron: z.string().default('30 8 * * *'),
  sources: z.array(FeedSourceConfigSchema).default([]),
});

export const SeedBillingSubscriptionSchema = z.object({
  serviceName: z.string().min(1),
  amount: z.number().nonnegative(),
  currency: z.string().default('CNY'),
  cycle: z.enum(['monthly', 'quarterly', 'yearly']).default('monthly'),
  nextBillingAt: z.string().min(1),
  alertDaysBefore: z.number().int().nonnegative().optional(),
});

export const BillingConfigSchema = z.object({
  enabled: z.boolean().default(true),
  checkCron: z.string().default('0 10 * * *'),
  defaultAlertDaysBefore: z.number().int().nonnegative().default(3),
  defaultCurrency: z.string().default('CNY'),
  seedSubscriptions: z.array(SeedBillingSubscriptionSchema).default([]),
});

export const WorkerProjectConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().default('main'),
  preferredDriver: z.enum(['agy', 'codex', 'cc']).default('agy'),
  policy: z.enum(['two_touch', 'strict_relay', 'direct_edit']).default('two_touch'),
  verifyCommands: z.array(z.string()).default([]),
});

export const WorkersConfigSchema = z.object({
  defaultDriver: z.enum(['agy', 'codex', 'cc']).default('agy'),
  defaultPolicy: z.enum(['two_touch', 'strict_relay', 'direct_edit']).default('two_touch'),
  worktreeRoot: z.string().default('~/.kimino/worktrees'),
  scratchRoot: z.string().default('~/.kimino/scratch'),
  projectsRegistryPath: z.string().default('~/.kimino/PROJECTS.yaml'),
  drivers: z
    .object({
      agy: z
        .object({
          enabled: z.boolean().default(true),
          command: z.string().default('agy'),
          args: z.array(z.string()).default(['acp']),
        })
        .default({ enabled: true, command: 'agy', args: ['acp'] }),
      codex: z
        .object({
          enabled: z.boolean().default(true),
          command: z.string().default('codex'),
          args: z.array(z.string()).default(['app-server']),
        })
        .default({ enabled: true, command: 'codex', args: ['app-server'] }),
      cc: z
        .object({
          enabled: z.boolean().default(true),
          command: z.string().default('claude'),
          useSdk: z.boolean().default(true),
        })
        .default({ enabled: true, command: 'claude', useSdk: true }),
    })
    .default({
      agy: { enabled: true, command: 'agy', args: ['acp'] },
      codex: { enabled: true, command: 'codex', args: ['app-server'] },
      cc: { enabled: true, command: 'claude', useSdk: true },
    }),
  projects: z.array(WorkerProjectConfigSchema).default([]),
});

export const WebUiConfigSchema = z.object({
  enabled: z.boolean().default(true),
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(3210),
});

export const KiminoConfigSchema = z.object({
  timezone: z.string().default('Asia/Shanghai'),
  locale: z.string().default('zh-CN'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  paths: PathsConfigSchema.default({
    vaultDir: '~/kimino-vault',
    runtimeDir: '~/.kimino',
    dbPath: '~/.kimino/kimino.db',
    statePath: '~/.kimino/state.json',
    sessionsDir: '~/.kimino/sessions',
    modelsDir: '~/.kimino/models',
    scratchDir: '~/.kimino/scratch',
    worktreesDir: '~/.kimino/worktrees',
  }),
  llm: LLMConfigSchema.default({
    slots: {
      chat: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.6,
        maxTokens: 4096,
      },
      fast: {
        provider: 'google',
        model: 'gemini-2.5-flash',
        apiKeyEnv: 'GEMINI_API_KEY',
        baseUrl: '',
        temperature: 0.2,
        maxTokens: 1024,
      },
      dream: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        baseUrl: '',
        temperature: 0.4,
        maxTokens: 8192,
      },
    },
  }),
  embedding: EmbeddingConfigSchema.default({
    mode: 'local_first',
    dimensions: 1024,
    local: {
      model: 'BAAI/bge-m3',
      modelDir: '~/.kimino/models/embedding',
      batchSize: 16,
    },
    cloudFallback: {
      enabled: true,
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseUrl: '',
    },
  }),
  speech: SpeechConfigSchema.default({
    mode: 'local_first',
    ffmpegBin: 'ffmpeg',
    local: {
      whisperBin: 'whisper-cli',
      modelPath: '~/.kimino/models/whisper/ggml-large-v3-turbo.bin',
      language: 'auto',
    },
    cloudFallback: {
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseUrl: '',
    },
  }),
  soul: SoulConfigSchema.default({
    name: 'Kimino',
    displayName: 'Kimino',
    writeLock: true,
    nightlyDreamCron: '30 3 * * *',
    assets: {
      portraitDir: '~/.kimino/assets/portraits',
      pixelAvatarDir: '~/.kimino/assets/pixel-avatar',
      stickers: {
        ack_peace: 'ack_peace.webp',
        question_chin: 'question_chin.webp',
        protest_pout: 'protest_pout.webp',
        happy_clap: 'happy_clap.webp',
        gentle_goodnight: 'gentle_goodnight.webp',
        animated_cheer: 'animated_cheer.webp',
      },
    },
  }),
  attention: AttentionConfigSchema.default({
    defaultChattiness: 2,
    quietHours: { enabled: true, start: '00:30', end: '08:30' },
    morningBriefingCron: '35 8 * * *',
    eveningBriefingCron: '30 22 * * *',
    maxUnansweredCasualCount: 2,
    fallbackChannels: ['feishu', 'weixin-official'],
  }),
  approval: ApprovalConfigSchema.default({
    defaultTtlSeconds: 1800,
    cleanupIntervalSeconds: 60,
  }),
  channels: ChannelsConfigSchema.default({
    feishu: {
      enabled: false,
      appId: '',
      appSecret: '',
      allowedSenderIds: [],
      streamingCards: true,
    },
    telegram: {
      enabled: false,
      botToken: '',
      allowedSenderIds: [],
      proxyUrl: '',
    },
    weixinOfficial: {
      enabled: false,
      sessionFile: '~/.kimino/sessions/weixin-official.json',
      pollTimeoutMs: 30000,
      allowedSenderIds: [],
    },
    qqOfficial: {
      enabled: false,
      appId: '',
      clientSecret: '',
      sandbox: true,
      allowedSenderIds: [],
    },
  }),
  mail: MailConfigSchema.default({
    enabled: false,
    pollFallbackMinutes: 10,
    accounts: [],
  }),
  calendar: CalendarConfigSchema.default({
    enabled: false,
    syncIntervalMinutes: 15,
    reminderLeadMinutes: 15,
    providers: [],
  }),
  acgRadar: AcgRadarConfigSchema.default({
    enabled: true,
    rsshubBaseUrl: 'http://127.0.0.1:1200',
    pollIntervalMinutes: 15,
    codeExpiryTodoLeadHours: 2,
    ticketAlertLeadMinutes: 15,
    games: DEFAULT_ACG_GAMES,
  }),
  feeds: FeedsConfigSchema.default({
    enabled: true,
    pollIntervalMinutes: 60,
    digestCron: '30 8 * * *',
    sources: [],
  }),
  billing: BillingConfigSchema.default({
    enabled: true,
    checkCron: '0 10 * * *',
    defaultAlertDaysBefore: 3,
    defaultCurrency: 'CNY',
    seedSubscriptions: [],
  }),
  workers: WorkersConfigSchema.default({
    defaultDriver: 'agy',
    defaultPolicy: 'two_touch',
    worktreeRoot: '~/.kimino/worktrees',
    scratchRoot: '~/.kimino/scratch',
    projectsRegistryPath: '~/.kimino/PROJECTS.yaml',
    drivers: {
      agy: { enabled: true, command: 'agy', args: ['acp'] },
      codex: { enabled: true, command: 'codex', args: ['app-server'] },
      cc: { enabled: true, command: 'claude', useSdk: true },
    },
    projects: [],
  }),
  webui: WebUiConfigSchema.default({
    enabled: true,
    host: '127.0.0.1',
    port: 3210,
  }),
});

export type KiminoConfig = z.infer<typeof KiminoConfigSchema>;
export type KiminoConfigInput = z.input<typeof KiminoConfigSchema>;
