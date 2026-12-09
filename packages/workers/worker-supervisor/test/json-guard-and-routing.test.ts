import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KIMINO_SERVICES,
  KiminoHost,
  loadKiminoConfig,
  type WorkerDelegateRequest,
  type WorkerDriverContract,
  type WorkerDriverId,
  type WorkerProgressEvent,
} from '@kimino/core';
import {
  WorkerSerializationError,
  WorkerSupervisorPlugin,
  assertJsonSerializable,
  inferDriverFromSemantics,
} from '../src/index.js';

function createMockDriver(
  driverId: WorkerDriverId,
  available = true,
  onPlan?: (onEvent: (ev: WorkerProgressEvent) => void, taskId: string) => void,
): WorkerDriverContract {
  return {
    driverId,
    async isAvailable() {
      return available;
    },
    async runPlan(input, onEvent) {
      onPlan?.(onEvent, input.taskId);
      return {
        remoteSessionId: `${driverId}_sess_1`,
        planSummary: `Plan by ${driverId} for ${input.instruction.slice(0, 40)}`,
      };
    },
    async runExecute(input) {
      return {
        remoteSessionId: input.remoteSessionId ?? `${driverId}_sess_exec`,
        summary: `Executed by ${driverId}`,
      };
    },
    async resumeWithInput(input) {
      return {
        remoteSessionId: input.remoteSessionId ?? `${driverId}_sess_resumed`,
        summary: `Resumed by ${driverId}: ${input.userInput}`,
      };
    },
    async abort() {
      // no-op
    },
  };
}

describe('assertJsonSerializable & WorkerBridgeService JSON boundary', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('accepts pure JSON values and rejects functions, classes, streams, circular refs, and non-finite numbers', () => {
    expect(() =>
      assertJsonSerializable({
        str: 'ok',
        num: 42,
        bool: true,
        nil: null,
        optionalProp: undefined,
        arr: [1, 'two', { nested: false }],
      }),
    ).not.toThrow();

    expect(() => assertJsonSerializable(() => 'fn')).toThrow(WorkerSerializationError);
    expect(() => assertJsonSerializable({ cb: () => {} })).toThrow(WorkerSerializationError);
    expect(() => assertJsonSerializable({ when: new Date() })).toThrow(WorkerSerializationError);
    expect(() => assertJsonSerializable({ stream: new PassThrough() })).toThrow(
      WorkerSerializationError,
    );
    expect(() => assertJsonSerializable({ emitter: new EventEmitter() })).toThrow(
      WorkerSerializationError,
    );
    expect(() => assertJsonSerializable({ buf: Buffer.from('abc') })).toThrow(
      WorkerSerializationError,
    );
    expect(() => assertJsonSerializable({ map: new Map() })).toThrow(WorkerSerializationError);
    expect(() => assertJsonSerializable({ badNum: Number.NaN })).toThrow(WorkerSerializationError);
    expect(() => assertJsonSerializable({ inf: Number.POSITIVE_INFINITY })).toThrow(
      WorkerSerializationError,
    );
    expect(() => assertJsonSerializable([1, undefined])).toThrow(WorkerSerializationError);

    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    expect(() => assertJsonSerializable(circular)).toThrow(/circular reference/);

    class CustomInstance {
      value = 1;
    }
    expect(() => assertJsonSerializable({ inst: new CustomInstance() })).toThrow(
      /CustomInstance/,
    );
  });

  it('enforces pure JSON boundary on WorkerBridgeService inputs and driver progress events', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-json-boundary-'));
    tempDirs.push(tmpRoot);

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir: path.join(tmpRoot, 'runtime'),
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      let emitCorruptEvent = false;
      workers.registerDriver(
        createMockDriver('agy', true, (onEvent, taskId) => {
          if (emitCorruptEvent) {
            const badEvent = {
              type: 'thought_delta',
              taskId,
              driver: 'agy',
              delta: 'thinking',
              timestamp: new Date().toISOString(),
              leakedStream: new PassThrough(),
            } as unknown as WorkerProgressEvent;
            onEvent(badEvent);
          }
        }),
      );

      // Corrupt request metadata containing EventEmitter MUST be rejected immediately
      const badReq = {
        title: 'Bad Request',
        instruction: 'Do something',
        adHocScratch: true,
        metadata: { emitter: new EventEmitter() },
      } as unknown as WorkerDelegateRequest;

      await expect(workers.delegateTask(badReq)).rejects.toThrow(WorkerSerializationError);

      // Corrupt progress event from driver MUST be caught and cause task failure rather than crossing boundary
      emitCorruptEvent = true;
      const failedSnap = await workers.delegateTask({
        title: 'Bad Event Task',
        instruction: 'Plan with bad event',
        adHocScratch: true,
        policy: 'two_touch',
      });
      expect(failedSnap.state).toBe('failed');
      expect(failedSnap.errorMessage).toMatch(/Non-JSON-serializable/);
    } finally {
      await host.stop();
    }
  });

  it('loads projects from config + external PROJECTS.yaml and performs smart driver routing with fallback', async () => {
    // Direct semantic classifier verification
    expect(
      inferDriverFromSemantics('微内核重构', '跨文件模块拆分与架构解耦迁移'),
    ).toBe('cc');
    expect(
      inferDriverFromSemantics('Auth Code Review', '对边界清晰的鉴权单测与修复做代码审查'),
    ).toBe('codex');
    expect(
      inferDriverFromSemantics('前端多模态面板', '基于 React + Tailwind + Gemini 设计 UI 动画组件'),
    ).toBe('agy');
    expect(inferDriverFromSemantics('指定代理', '请让 codex 去排查这段逻辑')).toBe('codex');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-routing-'));
    tempDirs.push(tmpRoot);

    const projectsYamlPath = path.join(tmpRoot, 'PROJECTS.yaml');
    fs.writeFileSync(
      projectsYamlPath,
      [
        'projects:',
        '  - id: external-web',
        '    name: External Web App',
        '    repoPath: ~/repos/external-web',
        '    defaultBranch: main',
        '    preferredDriver: codex',
        '    policy: two_touch',
        '    verifyCommands:',
        '      - pnpm test',
      ].join('\n'),
      'utf8',
    );

    const config = loadKiminoConfig({
      homeDir: tmpRoot,
      configObject: {
        paths: {
          vaultDir: path.join(tmpRoot, 'vault'),
          runtimeDir: path.join(tmpRoot, 'runtime'),
        },
        workers: {
          projectsRegistryPath: projectsYamlPath,
          projects: [
            {
              id: 'inline-core',
              name: 'Inline Core',
              repoPath: '~/repos/inline-core',
              defaultBranch: 'main',
              preferredDriver: 'cc',
              policy: 'two_touch',
              verifyCommands: [],
            },
          ],
        },
      },
    });

    const host = new KiminoHost({ config });
    await host.start();
    try {
      await host.registerPlugin(WorkerSupervisorPlugin);
      const workers = host.ctx.get(KIMINO_SERVICES.WORKERS)!;

      const projects = await workers.listProjects();
      expect(projects.map((p) => p.id)).toEqual(['inline-core', 'external-web']);
      expect(projects[1]?.repoPath).toBe(path.join(tmpRoot, 'repos/external-web'));

      // Register cc as UNAVAILABLE, codex and agy as AVAILABLE
      workers.registerDriver(createMockDriver('cc', false));
      workers.registerDriver(createMockDriver('codex', true));
      workers.registerDriver(createMockDriver('agy', true));

      // Semantic pick would prefer 'cc' for architecture refactoring,
      // but because 'cc' is unavailable, supervisor MUST fall back to available registered driver!
      const fallbackTask = await workers.delegateTask({
        title: '跨文件架构重构',
        instruction: '对整个 monorepo 进行跨模块架构重构',
        adHocScratch: true,
      });
      expect(fallbackTask.driver).toBe('agy');
      expect(fallbackTask.state).toBe('completed');

      // Semantic pick for Code Review routes to 'codex'
      const reviewTask = await workers.delegateTask({
        title: 'PR Code Review',
        instruction: 'Run bounded unit-test audit and code review on token parser',
        adHocScratch: true,
      });
      expect(reviewTask.driver).toBe('codex');
      expect(reviewTask.state).toBe('completed');
    } finally {
      await host.stop();
    }
  });
});
