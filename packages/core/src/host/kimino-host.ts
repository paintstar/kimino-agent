import { Context, type Component, type Fiber, type FiberState } from 'cordis';
import {
  ApprovalService,
  type ApprovalServiceOptions,
} from '../approval/approval-service.js';
import {
  KiminoConfigServiceImpl,
  loadKiminoConfig,
  type LoadKiminoConfigOptions,
} from '../config/loader.js';
import type { KiminoConfig } from '../config/schema.js';
import type { ApprovalServiceContract } from '../contracts/approval.js';
import type { ChannelRegistryService } from '../contracts/channels.js';
import type { PluginHealthService } from '../contracts/common.js';
import { KIMINO_SERVICES } from '../contracts/cordis.js';
import {
  DefaultChannelRegistryService,
  type DefaultChannelRegistryOptions,
} from './channel-registry.js';
import {
  PluginHealthServiceImpl,
  type PluginHealthServiceOptions,
} from './health-service.js';

export interface KiminoHostOptions {
  config?: KiminoConfig;
  configOptions?: LoadKiminoConfigOptions;
  approvalOptions?: ApprovalServiceOptions;
  healthOptions?: PluginHealthServiceOptions;
  channelRegistryOptions?: DefaultChannelRegistryOptions;
  /** Install default `kimino.channels` registry service during `start()` (default: `true`). */
  enableDefaultChannelRegistry?: boolean;
}

export interface RegisterPluginOptions {
  /** Unique health-registry identifier for this plugin (defaults to `component.name`). */
  pluginId?: string;
  /**
   * When `true` (default), plugin startup exceptions are caught, recorded as `'degraded'`
   * in `kimino.health`, and do not crash `KiminoHost`.
   */
  isolateErrors?: boolean;
}

export interface ManagedPluginHandle<T = unknown> {
  readonly pluginId: string;
  readonly fiber: Fiber<T>;
  dispose(): Promise<void>;
}

/**
 * `KiminoHost` — Encapsulates the `Cordis` microkernel `Context`, deterministic effect
 * teardown, `ctx.on('dispose')` compatibility bridging, core security/config services,
 * and fault-isolated plugin lifecycle management.
 */
export class KiminoHost {
  readonly ctx: Context;

  private readonly initialConfig: KiminoConfig;
  private readonly options: KiminoHostOptions;
  private readonly coreFibers: Fiber<unknown>[] = [];
  private readonly pluginFibers = new Map<string, Fiber<unknown>>();
  private pluginCounter = 0;
  private started = false;

  constructor(options: KiminoHostOptions = {}) {
    this.options = options;
    this.initialConfig = options.config ?? loadKiminoConfig(options.configOptions);
    this.ctx = new Context();
    this.installRootHooks();
  }

  get config(): KiminoConfig {
    return this.ctx.get(KIMINO_SERVICES.CONFIG)?.get() ?? this.initialConfig;
  }

  get isStarted(): boolean {
    return this.started;
  }

  get health(): PluginHealthService {
    const svc = this.ctx.get(KIMINO_SERVICES.HEALTH);
    if (!svc) {
      throw new Error('KiminoHost has not been started yet (kimino.health unavailable)');
    }
    return svc;
  }

  get approval(): ApprovalServiceContract {
    const svc = this.ctx.get(KIMINO_SERVICES.APPROVAL);
    if (!svc) {
      throw new Error('KiminoHost has not been started yet (kimino.approval unavailable)');
    }
    return svc;
  }

  get channels(): ChannelRegistryService {
    const svc = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    if (!svc) {
      throw new Error('kimino.channels service is not currently active on KiminoHost');
    }
    return svc;
  }

  /**
   * Starts the host and registers core services (`kimino.config`, `kimino.health`,
   * `kimino.approval`, and optionally `kimino.channels`). Idempotent.
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    const configFiber = this.ctx.use(KiminoConfigServiceImpl, {
      config: this.initialConfig,
      hasExplicitInMemoryConfig: this.options.config !== undefined,
      ...(this.options.configOptions ? { loadOptions: this.options.configOptions } : {}),
    });
    this.coreFibers.push(configFiber);
    await configFiber;

    const healthFiber = this.ctx.use(PluginHealthServiceImpl, this.options.healthOptions ?? {});
    this.coreFibers.push(healthFiber);
    await healthFiber;

    const approvalFiber = this.ctx.use(ApprovalService, this.options.approvalOptions ?? {});
    this.coreFibers.push(approvalFiber);
    await approvalFiber;

    if (this.options.enableDefaultChannelRegistry !== false) {
      const channelFiber = this.ctx.use(
        DefaultChannelRegistryService,
        this.options.channelRegistryOptions ?? {},
      );
      this.coreFibers.push(channelFiber);
      await channelFiber;
    }

    this.started = true;
    this.health.reportHealthy('kimino.host', 'KiminoHost active');
  }

  /**
   * Loads a `Cordis` component/plugin into the host with optional fault isolation
   * and automatic health tracking in `kimino.health`.
   */
  async registerPlugin<P extends Component>(
    component: P,
    config?: Component.Config<P>,
    options: RegisterPluginOptions = {},
  ): Promise<ManagedPluginHandle<Component.Instance<P>> | null> {
    if (!this.started) {
      await this.start();
    }

    const inferredName =
      options.pluginId ??
      (component as { name?: string }).name ??
      `plugin-${++this.pluginCounter}`;
    const isolateErrors = options.isolateErrors ?? true;

    const existing = this.pluginFibers.get(inferredName);
    if (existing) {
      await existing.dispose();
      this.pluginFibers.delete(inferredName);
    }

    const healthSvc = this.ctx.get(KIMINO_SERVICES.HEALTH);
    let selfReportedHealth = false;
    const unsubscribeHealthProbe = healthSvc?.subscribe((record) => {
      if (record.pluginId === inferredName) {
        selfReportedHealth = true;
      }
    });

    const fiber = this.ctx.registry.use(component, config);
    this.pluginFibers.set(inferredName, fiber as Fiber<unknown>);

    try {
      try {
        await fiber;
      } finally {
        unsubscribeHealthProbe?.();
      }
      if (fiber.isReady) {
        if (!selfReportedHealth) {
          healthSvc?.reportHealthy(inferredName);
        }
      } else if ((fiber.state as FiberState | number) === 0) {
        if (!selfReportedHealth) {
          healthSvc?.reportReconnecting(
            inferredName,
            'Waiting for injected service dependencies',
          );
        }
      }
    } catch (error) {
      this.pluginFibers.delete(inferredName);
      healthSvc?.reportDegraded(inferredName, error);
      await fiber.dispose().catch(() => undefined);
      if (!isolateErrors) {
        throw error;
      }
      return null;
    }

    return {
      pluginId: inferredName,
      fiber,
      dispose: async () => {
        await this.unloadPlugin(inferredName);
      },
    };
  }

  /**
   * Cleanly unloads a registered plugin by `pluginId`, draining all its `Cordis`
   * effects, timers, watchers, and listeners.
   */
  async unloadPlugin(pluginId: string): Promise<boolean> {
    const fiber = this.pluginFibers.get(pluginId);
    if (!fiber) {
      return false;
    }
    this.pluginFibers.delete(pluginId);
    await fiber.dispose();
    this.ctx.get(KIMINO_SERVICES.HEALTH)?.reportStopped(pluginId);
    return true;
  }

  /**
   * Cleanly stops all user plugins and core services in reverse order, releasing
   * 100% of registered timers, watchers, and listeners. Idempotent.
   */
  async stop(): Promise<void> {
    const userEntries = Array.from(this.pluginFibers.entries()).reverse();
    this.pluginFibers.clear();

    for (const [, fiber] of userEntries) {
      await fiber.dispose();
    }

    const coreFibersReversed = this.coreFibers.splice(0, this.coreFibers.length).reverse();
    for (const fiber of coreFibersReversed) {
      await fiber.dispose();
    }

    // Drain any remaining effects attached directly to the root fiber and reinstall hooks
    await this.ctx.fiber.dispose();
    this.installRootHooks();
    this.started = false;
  }

  private installRootHooks(): void {
    // Bridge `ctx.on('dispose', fn)` onto `ctx.effect` so plugins written with either
    // `ctx.effect(() => () => cleanup())` or `ctx.on('dispose', () => cleanup())`
    // deterministically execute cleanup on fiber unload.
    this.ctx.on('internal/listener', function (name, listener) {
      if (name === 'dispose') {
        let active = true;
        const disposeEffect = this.effect(() => {
          return () => {
            if (!active) {
              return undefined;
            }
            active = false;
            return listener();
          };
        }, 'ctx.on(dispose)');

        return () => {
          active = false;
          this.fiber.leak(disposeEffect);
        };
      }
      return undefined;
    });
  }
}
