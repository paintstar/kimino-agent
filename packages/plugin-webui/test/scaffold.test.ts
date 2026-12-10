import { describe, expect, it } from 'vitest';
import { KiminoHost } from '@kimino/core';
import WebUiPlugin, {
  KIMINO_WEBUI_SERVICE,
  PACKAGE_NAME,
  PLUGIN_NAME,
} from '../src/index.js';

function countActiveTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

describe('@kimino/plugin-webui Cordis Plugin Scaffold', () => {
  it('mounts and unloads cleanly on KiminoHost with zero leaked timers', async () => {
    const baselineTimers = countActiveTimers();
    const host = new KiminoHost({
      configOptions: { configObject: {}, env: {} },
    });

    await host.start();
    expect(PACKAGE_NAME).toBe('@kimino/plugin-webui');

    const handle = await host.registerPlugin(WebUiPlugin, { port: 0 });
    expect(handle).not.toBeNull();
    expect(host.health.getHealth(PLUGIN_NAME)?.state).toBe('healthy');

    const svc = host.ctx.get(KIMINO_WEBUI_SERVICE);
    expect(svc?.isRunning()).toBe(true);
    expect(svc?.getPort()).toBeGreaterThan(0);

    await handle?.dispose();
    expect(host.health.getHealth(PLUGIN_NAME)?.state).toBe('stopped');

    await host.stop();
    expect(countActiveTimers()).toBe(baselineTimers);
  });
});
