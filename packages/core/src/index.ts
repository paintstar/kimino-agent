export const PACKAGE_NAME = '@kimino/core' as const;

export {
  Context,
  Fiber,
  FiberError,
  Inject,
  Service,
  defineComponent,
  type Component,
  type Disposable,
  type Effect,
  type Events,
  type FiberState,
} from 'cordis';

export * from './contracts/index.js';
export * from './config/schema.js';
export * from './config/loader.js';
export * from './config/env-manager.js';
export * from './security/untrusted.js';
export * from './approval/approval-service.js';
export * from './host/health-service.js';
export * from './host/channel-registry.js';
export * from './host/kimino-host.js';
