import type { KiminoConfig } from '../config/schema.js';
import type { EmbeddingService, LLMRouterService, SpeechService } from './ai.js';
import type { ApprovalServiceContract, ApprovalTicket } from './approval.js';
import type { ChannelRegistryService, InboundChannelMessage } from './channels.js';
import type { KiminoConfigService, PluginHealthRecord, PluginHealthService } from './common.js';
import type {
  AttentionGateService,
  ProactiveNotificationCandidate,
  SoulService,
} from './soul.js';
import type {
  CalendarSyncService,
  KnowledgeService,
  MailSyncService,
  MemoryService,
  TodoService,
} from './storage-pim.js';
import type { WorkerBridgeService, WorkerProgressEvent } from './workers.js';

/**
 * Canonical Cordis service token constants for explicit `inject` arrays.
 */
export const KIMINO_SERVICES = {
  CONFIG: 'kimino.config',
  HEALTH: 'kimino.health',
  LLM: 'kimino.llm',
  EMBEDDING: 'kimino.embedding',
  SPEECH: 'kimino.speech',
  CHANNELS: 'kimino.channels',
  APPROVAL: 'kimino.approval',
  ATTENTION: 'kimino.attention',
  SOUL: 'kimino.soul',
  KNOWLEDGE: 'kimino.knowledge',
  MEMORY: 'kimino.memory',
  TODO: 'kimino.todo',
  MAIL: 'kimino.mail',
  CALENDAR: 'kimino.calendar',
  WORKERS: 'kimino.workers',
} as const;

export type KiminoServiceToken = (typeof KIMINO_SERVICES)[keyof typeof KIMINO_SERVICES];

declare module 'cordis' {
  interface Context {
    'kimino.config': KiminoConfigService;
    'kimino.health': PluginHealthService;
    'kimino.llm': LLMRouterService;
    'kimino.embedding': EmbeddingService;
    'kimino.speech': SpeechService;
    'kimino.channels': ChannelRegistryService;
    'kimino.approval': ApprovalServiceContract;
    'kimino.attention': AttentionGateService;
    'kimino.soul': SoulService;
    'kimino.knowledge': KnowledgeService;
    'kimino.memory': MemoryService;
    'kimino.todo': TodoService;
    'kimino.mail': MailSyncService;
    'kimino.calendar': CalendarSyncService;
    'kimino.workers': WorkerBridgeService;
  }

  interface Events {
    /**
     * Compatibility teardown hook bridged onto fiber `ctx.effect` by `KiminoHost`
     * so plugins using either `ctx.effect(() => () => ...)` or `ctx.on('dispose', ...)`
     * deterministically clean up resources on unload.
     */
    dispose(): void | Promise<void>;
    'kimino/config-reloaded'(config: KiminoConfig): void;
    'kimino/health-changed'(record: PluginHealthRecord): void;
    'kimino/inbound-message'(message: InboundChannelMessage): void | Promise<void>;
    'kimino/approval-created'(ticket: ApprovalTicket): void;
    'kimino/approval-resolved'(ticket: ApprovalTicket): void;
    'kimino/approval-consumed'(ticket: ApprovalTicket): void;
    'kimino/proactive-candidate'(
      candidate: ProactiveNotificationCandidate,
    ): void | Promise<void>;
    'kimino/worker-progress'(event: WorkerProgressEvent): void;
  }
}
