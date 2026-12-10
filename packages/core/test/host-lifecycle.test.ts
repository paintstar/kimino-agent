import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  defineComponent,
  type ChannelAdapter,
  type Context,
  type PluginHealthRecord,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

describe('KiminoHost & Cordis Plugin Lifecycle', () => {
  it('starts and stops cleanly with zero leaked Timeout handles across plugins', async () => {
    const baselineTimers = countActiveTimers();

    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
      approvalOptions: { cleanupIntervalMs: 5_000 },
    });

    await host.start();
    expect(host.isStarted).toBe(true);
    expect(host.ctx.get(KIMINO_SERVICES.CONFIG)).toBeDefined();
    expect(host.ctx.get(KIMINO_SERVICES.HEALTH)).toBeDefined();
    expect(host.ctx.get(KIMINO_SERVICES.APPROVAL)).toBeDefined();
    expect(host.ctx.get(KIMINO_SERVICES.CHANNELS)).toBeDefined();

    let effectDisposed = false;
    let eventDisposed = false;

    const timerPluginA = defineComponent({
      name: 'test-effect-timer-plugin',
      apply(ctx: Context) {
        ctx.effect(() => {
          const interval = setInterval(() => {
            // background pulse
          }, 10_000);
          const timeout = setTimeout(() => {
            // delayed task
          }, 20_000);
          return () => {
            clearInterval(interval);
            clearTimeout(timeout);
            effectDisposed = true;
          };
        });
      },
    });

    const timerPluginB = defineComponent({
      name: 'test-dispose-event-plugin',
      apply(ctx: Context) {
        const interval = setInterval(() => {
          // secondary pulse
        }, 15_000);
        ctx.on('dispose', () => {
          clearInterval(interval);
          eventDisposed = true;
        });
      },
    });

    const handleA = await host.registerPlugin(timerPluginA);
    const handleB = await host.registerPlugin(timerPluginB);

    expect(handleA).not.toBeNull();
    expect(handleB).not.toBeNull();
    expect(countActiveTimers()).toBeGreaterThanOrEqual(baselineTimers + 4);

    // Unloading an individual plugin immediately releases its 2 timers and marks it stopped
    await handleA?.dispose();
    expect(effectDisposed).toBe(true);
    expect(host.health.getHealth('test-effect-timer-plugin')?.state).toBe('stopped');
    expect(countActiveTimers()).toBe(baselineTimers + 2);

    // Stopping the entire host releases remaining plugin timer + ApprovalService sweeper timer
    await host.stop();
    expect(eventDisposed).toBe(true);
    expect(host.isStarted).toBe(false);
    expect(countActiveTimers()).toBe(baselineTimers);
  });

  it('isolates crashing plugins and tracks exponential backoff without crashing host', async () => {
    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });
    await host.start();

    const healthEvents: PluginHealthRecord[] = [];
    const unsubscribe = host.health.subscribe((record) => {
      healthEvents.push(record);
    });

    const brokenPlugin = defineComponent({
      name: 'broken-imap-plugin',
      apply() {
        throw new Error('IMAP connection refused');
      },
    });

    const healthyPlugin = defineComponent({
      name: 'healthy-feishu-plugin',
      apply(ctx: Context) {
        ctx.get(KIMINO_SERVICES.HEALTH)?.reportHealthy('healthy-feishu-plugin', 'Connected');
      },
    });

    const brokenHandle = await host.registerPlugin(brokenPlugin);
    const healthyHandle = await host.registerPlugin(healthyPlugin);

    expect(brokenHandle).toBeNull();
    expect(healthyHandle).not.toBeNull();

    const brokenHealth = host.health.getHealth('broken-imap-plugin');
    expect(brokenHealth?.state).toBe('degraded');
    expect(brokenHealth?.lastError).toContain('IMAP connection refused');
    expect(brokenHealth?.consecutiveFailures).toBe(1);
    expect(brokenHealth?.backoffMs).toBe(1000);

    expect(host.health.getHealth('healthy-feishu-plugin')?.state).toBe('healthy');

    // Test runIsolated exponential backoff & recovery
    const fail1 = await host.health.runIsolated(
      'rsshub-poller',
      async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:1200');
      },
      { baseDelayMs: 500, maxDelayMs: 5000 },
    );
    expect(fail1.ok).toBe(false);
    if (!fail1.ok) {
      expect(fail1.backoffMs).toBe(500);
    }

    const fail2 = await host.health.runIsolated(
      'rsshub-poller',
      async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:1200');
      },
      { baseDelayMs: 500, maxDelayMs: 5000 },
    );
    expect(fail2.ok).toBe(false);
    if (!fail2.ok) {
      expect(fail2.backoffMs).toBe(1000);
      expect(fail2.record.consecutiveFailures).toBe(2);
    }

    const recovered = await host.health.runIsolated('rsshub-poller', async () => 'feed-ok');
    expect(recovered).toEqual({ ok: true, value: 'feed-ok' });
    expect(host.health.getHealth('rsshub-poller')?.state).toBe('healthy');
    expect(host.health.getHealth('rsshub-poller')?.consecutiveFailures).toBe(0);
    expect(healthEvents.length).toBeGreaterThan(0);

    unsubscribe();
    await host.stop();
  });

  it('enforces channel sender allowlist and one-time pairing codes on kimino.channels', async () => {
    const host = new KiminoHost({
      configOptions: {
        configObject: {
          channels: {
            feishu: {
              enabled: true,
              allowedSenderIds: ['ou_owner_001'],
            },
          },
        },
        env: {},
      },
    });
    await host.start();

    expect(host.channels.isSenderAllowed('feishu', 'ou_owner_001')).toBe(true);
    expect(host.channels.isSenderAllowed('feishu', 'ou_stranger_999')).toBe(false);

    const challenge = host.channels.issuePairingChallenge('feishu', 'ou_stranger_999');
    expect(challenge.code).toMatch(/^\d{6}$/);

    // Wrong code is rejected
    expect(host.channels.approvePairingCode('feishu', '000000')).toBeUndefined();
    expect(host.channels.isSenderAllowed('feishu', 'ou_stranger_999')).toBe(false);

    // Correct code approves once and cannot be reused
    const approved = host.channels.approvePairingCode('feishu', challenge.code);
    expect(approved).toEqual({ senderId: 'ou_stranger_999' });
    expect(host.channels.isSenderAllowed('feishu', 'ou_stranger_999')).toBe(true);
    expect(host.channels.approvePairingCode('feishu', challenge.code)).toBeUndefined();

    const sentMessages: string[] = [];
    const mockAdapter: ChannelAdapter = {
      channelId: 'feishu',
      capabilities: {
        richApprovalCards: true,
        inlineButtons: true,
        streamingEdits: true,
        stickers: true,
        voiceInput: true,
        fileAttachments: true,
      },
      async sendMessage(msg) {
        sentMessages.push(msg.text);
        return {
          messageId: 'msg_1',
          channel: 'feishu',
          deliveredAt: new Date().toISOString(),
        };
      },
    };

    const unregister = host.channels.registerAdapter(mockAdapter);
    const res = await host.channels.send({
      channel: 'feishu',
      chatId: 'oc_chat_1',
      text: 'Kimino 收到啦！',
    });
    expect(res.messageId).toBe('msg_1');
    expect(sentMessages).toEqual(['Kimino 收到啦！']);

    unregister();
    expect(host.channels.getAdapter('feishu')).toBeUndefined();

    await host.stop();
  });

  it('preserves stopped and degraded health states reported inside plugin apply() without overwriting them to healthy after await fiber', async () => {
    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });
    await host.start();

    const disabledPlugin = defineComponent({
      name: 'disabled-channel-plugin',
      apply(ctx: Context) {
        ctx
          .get(KIMINO_SERVICES.HEALTH)
          ?.reportStopped('disabled-channel-plugin', 'Channel disabled in config');
      },
    });

    const unauthenticatedAsyncPlugin = defineComponent({
      name: 'unpaired-weixin-plugin',
      async apply(ctx: Context) {
        await Promise.resolve();
        ctx
          .get(KIMINO_SERVICES.HEALTH)
          ?.reportDegraded('unpaired-weixin-plugin', new Error('Weixin QR session missing'));
      },
    });

    const implicitHealthyPlugin = defineComponent({
      name: 'implicit-healthy-plugin',
      apply() {
        // Does not call kimino.health directly; KiminoHost should default to healthy
      },
    });

    const disabledHandle = await host.registerPlugin(disabledPlugin);
    const degradedHandle = await host.registerPlugin(unauthenticatedAsyncPlugin);
    const healthyHandle = await host.registerPlugin(implicitHealthyPlugin);

    // Flush extra microtasks to verify no delayed overwrite occurs
    await Promise.resolve();
    await Promise.resolve();

    expect(disabledHandle).not.toBeNull();
    expect(host.health.getHealth('disabled-channel-plugin')).toMatchObject({
      pluginId: 'disabled-channel-plugin',
      state: 'stopped',
      message: 'Channel disabled in config',
    });

    expect(degradedHandle).not.toBeNull();
    expect(host.health.getHealth('unpaired-weixin-plugin')).toMatchObject({
      pluginId: 'unpaired-weixin-plugin',
      state: 'degraded',
      lastError: 'Weixin QR session missing',
    });

    expect(healthyHandle).not.toBeNull();
    expect(host.health.getHealth('implicit-healthy-plugin')?.state).toBe('healthy');

    // Unloading and re-registering an implicit-healthy plugin transitions stopped -> healthy cleanly
    await healthyHandle?.dispose();
    expect(host.health.getHealth('implicit-healthy-plugin')?.state).toBe('stopped');

    const reloadedHandle = await host.registerPlugin(implicitHealthyPlugin);
    expect(reloadedHandle).not.toBeNull();
    expect(host.health.getHealth('implicit-healthy-plugin')?.state).toBe('healthy');

    await host.stop();
  });

  it('synchronizes allowlist removals immediately on kimino/config-reloaded and supports revokeSender / replaceAllowlist / extraAllowlistProvider', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-allowlist-revoke-'));
    try {
      const cfgFile = path.join(tmpDir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'channels:',
          '  feishu:',
          '    enabled: true',
          '    allowedSenderIds:',
          '      - "ou_keep"',
          '      - "ou_remove_me"',
          '  telegram:',
          '    enabled: true',
          '    allowedSenderIds:',
          '      - "tg_old_1"',
          '      - "tg_old_2"',
          '  weixinOfficial:',
          '    enabled: true',
          '    allowedSenderIds:',
          '      - "wx_remove_me"',
          '  qqOfficial:',
          '    enabled: true',
          '    allowedSenderIds:',
          '      - "qq_remove_me"',
          '',
        ].join('\n'),
        'utf8',
      );

      const extraPaired = new Map<string, Set<string>>([
        ['feishu', new Set(['ou_cli_paired'])],
      ]);

      const host = new KiminoHost({
        configOptions: {
          configPath: cfgFile,
          homeDir: tmpDir,
          env: {},
        },
        channelRegistryOptions: {
          extraAllowlistProvider: (channel) => extraPaired.get(channel) ?? [],
        },
      });
      await host.start();

      expect(host.channels.listAllowedSenders('feishu')).toEqual([
        'ou_keep',
        'ou_remove_me',
        'ou_cli_paired',
      ]);
      expect(host.channels.isSenderAllowed('feishu', 'ou_remove_me')).toBe(true);
      expect(host.channels.isSenderAllowed('feishu', 'ou_cli_paired')).toBe(true);
      expect(host.channels.isSenderAllowed('telegram', 'tg_old_1')).toBe(true);
      expect(host.channels.isSenderAllowed('weixin-official', 'wx_remove_me')).toBe(true);
      expect(host.channels.isSenderAllowed('qq-official', 'qq_remove_me')).toBe(true);

      // Direct runtime revocation via revokeSender & replaceAllowlist
      expect(host.channels.revokeSender('telegram', 'tg_old_2')).toBe(true);
      expect(host.channels.revokeSender('telegram', 'tg_old_2')).toBe(false);
      expect(host.channels.isSenderAllowed('telegram', 'tg_old_2')).toBe(false);

      host.channels.replaceAllowlist('telegram', ['tg_fresh']);
      expect(host.channels.isSenderAllowed('telegram', 'tg_old_1')).toBe(false);
      expect(host.channels.isSenderAllowed('telegram', 'tg_fresh')).toBe(true);

      // Removing senderIds in config.yaml and patching/reloading immediately revokes them
      const configSvc = host.ctx.get(KIMINO_SERVICES.CONFIG)!;
      configSvc.updateYamlPatch({
        channels: {
          feishu: {
            allowedSenderIds: ['ou_keep'],
          },
          telegram: {
            allowedSenderIds: [],
          },
          weixinOfficial: {
            allowedSenderIds: [],
          },
          qqOfficial: {
            allowedSenderIds: [],
          },
        },
      });

      expect(host.channels.isSenderAllowed('feishu', 'ou_keep')).toBe(true);
      expect(host.channels.isSenderAllowed('feishu', 'ou_remove_me')).toBe(false);
      expect(host.channels.isSenderAllowed('feishu', 'ou_cli_paired')).toBe(true);
      expect(host.channels.isSenderAllowed('telegram', 'tg_old_1')).toBe(false);
      expect(host.channels.isSenderAllowed('telegram', 'tg_fresh')).toBe(false);
      expect(host.channels.isSenderAllowed('weixin-official', 'wx_remove_me')).toBe(false);
      expect(host.channels.isSenderAllowed('qq-official', 'qq_remove_me')).toBe(false);

      // Removing from extraPaired and reloading revokes extra entry as well
      extraPaired.get('feishu')?.delete('ou_cli_paired');
      configSvc.reload();
      expect(host.channels.isSenderAllowed('feishu', 'ou_cli_paired')).toBe(false);
      expect(host.channels.listAllowedSenders('feishu')).toEqual(['ou_keep']);

      await host.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
