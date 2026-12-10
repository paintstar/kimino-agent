import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expandHomePath,
  loadKiminoConfig,
  type ApprovalDecision,
  type ApprovalTicket,
  type KiminoConfig,
  type LoadKiminoConfigOptions,
  type WorkerDiffSummary,
  type WorkerTaskSnapshot,
} from '@kimino/core';
import {
  renderWeixinQrTerminal,
  requestQrLogin,
  resolveWeixinSessionFilePath,
  type WeixinOfficialTransport,
} from '@kimino/channel-weixin-official';
import { SqliteStore, type WorkerTaskRow } from '@kimino/storage-local';
import { Command } from 'commander';
import { runKiminoChatRepl, type RunKiminoChatOptions } from './chat.js';
import {
  createKiminoDaemon,
  type CreateKiminoDaemonOptions,
  type KiminoDaemon,
  type KiminoDaemonPluginOverrides,
} from './daemon.js';
import {
  renderKiminoDoctorText,
  runKiminoDoctor,
  type BinaryProbeRunner,
} from './doctor.js';
import { initializeKiminoEnvironment } from './init.js';
import { DaemonIpcClient } from './ipc.js';
import {
  LaunchdServiceManager,
  resolveCliEntryPointPath,
  type LaunchctlRunner,
} from './launchd.js';
import {
  followLogFile,
  formatLogLineForHumans,
  readTailLogLines,
} from './logger.js';
import {
  collectKiminoStatus,
  renderKiminoStatusText,
  type KiminoStatusReport,
} from './status.js';
import {
  isProcessAlive,
  normalizeChannelId,
  readPidFile,
  resolveRuntimeControlPaths,
  savePersistedAllowlistEntry,
  syncAllowlistToConfigYaml,
} from './utils.js';

export type BrowserOpener = (url: string) => Promise<void> | void;

export type BrowserExecFileRunner = (
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean },
) => Promise<void>;

const defaultBrowserExecFileRunner: BrowserExecFileRunner = (file, args, options) => {
  return new Promise<void>((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: 5_000,
        ...(options?.windowsHide ? { windowsHide: true } : {}),
      },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
};

/**
 * Opens an HTTP(S) URL in the operating system's default browser across macOS, Windows, and Linux:
 * - `darwin`: `execFile('open', [url])`
 * - `win32`: `execFile('cmd', ['/c', 'start', '', url], { windowsHide: true })`
 * - `linux` / other POSIX: `execFile('xdg-open', [url])`
 */
export async function openUrlInDefaultBrowser(
  url: string,
  options: {
    platform?: NodeJS.Platform;
    execFileFn?: BrowserExecFileRunner;
  } = {},
): Promise<void> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`Refusing to open non-HTTP(S) URL: "${trimmed}"`);
  }
  if (
    /[\x00-\x20\x7f"'`|<>!;]/.test(trimmed) ||
    /%[A-Za-z_][A-Za-z0-9_]*%/.test(trimmed)
  ) {
    throw new Error(
      `Refusing to open unsafe URL containing shell or control metacharacters: "${trimmed}"`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Refusing to open malformed URL: "${trimmed}"`);
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new Error(`Refusing to open non-HTTP(S) or credentialed URL: "${trimmed}"`);
  }

  const platform = options.platform ?? process.platform;
  const runner = options.execFileFn ?? defaultBrowserExecFileRunner;

  if (platform === 'darwin') {
    await runner('open', [trimmed]);
    return;
  }
  if (platform === 'win32') {
    // Escape cmd.exe command-chaining & grouping metacharacters (`&`, `^`, `(`, `)`)
    // so URLs with query parameters (`?a=1&b=2`) never trigger secondary command execution.
    const winSafeUrl = trimmed.replace(/[\^&()]/g, '^$&');
    await runner('cmd', ['/c', 'start', '', winSafeUrl], { windowsHide: true });
    return;
  }
  await runner('xdg-open', [trimmed]);
}

export interface CliDependencies {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  stdin?: NodeJS.ReadableStream;
  launchAgentsDir?: string;
  launchctlRunner?: LaunchctlRunner;
  doctorBinaryRunner?: BinaryProbeRunner;
  weixinTransport?: WeixinOfficialTransport;
  browserOpener?: BrowserOpener;
  onWebReady?: (info: { url: string; daemon?: KiminoDaemon }) => Promise<void> | void;
  daemonOptions?: Partial<CreateKiminoDaemonOptions>;
  chatOptions?: Partial<RunKiminoChatOptions>;
}

interface GlobalCliFlags {
  config?: string;
  envFile?: string;
}

function buildConfigLoadOptions(
  flags: GlobalCliFlags,
  deps: CliDependencies,
  allowMissingConfigFile: boolean = true,
): LoadKiminoConfigOptions {
  return {
    allowMissingConfigFile,
    ...(flags.config ? { configPath: flags.config } : {}),
    ...(flags.envFile ? { envPath: flags.envFile } : {}),
    ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  };
}

/**
 * Ensures `config.yaml`, `.env` (`0600`), and Vault `SOUL.md` seeds exist before launching
 * `kimino web` or `kimino start`. Strictly create-if-missing (`overwriteConfig: false`),
 * never overwriting existing configuration or user-customized `SOUL.md`.
 */
function ensureAutoInitializedForDaemon(
  flags: GlobalCliFlags,
  deps: CliDependencies,
  writeOut: (msg?: string) => void,
): { configPath: string; envPath: string } {
  const homeDir = deps.homeDir ?? os.homedir();
  const defaultCfgPath = path.resolve(expandHomePath('~/.kimino/config.yaml', homeDir));
  const targetConfigPath = flags.config
    ? path.resolve(expandHomePath(flags.config, homeDir))
    : defaultCfgPath;
  const isCustomCfgLocation = Boolean(flags.config) && targetConfigPath !== defaultCfgPath;
  const inferredRuntimeDir = isCustomCfgLocation
    ? path.dirname(targetConfigPath)
    : path.resolve(expandHomePath('~/.kimino', homeDir));
  const targetEnvPath = flags.envFile
    ? path.resolve(expandHomePath(flags.envFile, homeDir))
    : path.join(inferredRuntimeDir, '.env');

  let existingVaultDir: string | undefined;
  let existingRuntimeDir: string | undefined;
  if (fs.existsSync(targetConfigPath)) {
    try {
      const preloaded = loadKiminoConfig({
        configPath: targetConfigPath,
        envPath: targetEnvPath,
        homeDir,
        allowMissingConfigFile: true,
        ...(deps.env ? { env: deps.env } : {}),
      });
      existingVaultDir = preloaded.paths.vaultDir;
      existingRuntimeDir = preloaded.paths.runtimeDir;
    } catch {
      // Defer YAML syntax validation errors to normal config loading
    }
  }

  if (!fs.existsSync(targetConfigPath) || !fs.existsSync(targetEnvPath)) {
    const result = initializeKiminoEnvironment({
      homeDir,
      ...(existingRuntimeDir
        ? { runtimeDir: existingRuntimeDir }
        : isCustomCfgLocation
          ? { runtimeDir: inferredRuntimeDir }
          : {}),
      ...(existingVaultDir ? { vaultDir: existingVaultDir } : {}),
      configPath: targetConfigPath,
      envPath: targetEnvPath,
      overwriteConfig: false,
    });

    if (result.createdConfig || result.createdEnv) {
      writeOut(
        `✨ 已自动初始化运行环境: ${result.configPath} & .env (0600) & Vault (${result.vaultDir})`,
      );
    }
  }

  return {
    configPath: targetConfigPath,
    envPath: targetEnvPath,
  };
}

function loadOfflineWorkerTasks(config: KiminoConfig): WorkerTaskSnapshot[] {
  if (config.paths.dbPath === ':memory:' || !fs.existsSync(config.paths.dbPath)) {
    return [];
  }
  let store: SqliteStore | null = null;
  try {
    store = new SqliteStore({
      dbPath: config.paths.dbPath,
      embeddingDimensions: config.embedding.dimensions,
      readonly: true,
    });
    if (!store.listTables().includes('worker_tasks')) {
      return [];
    }
    const rows = store.db
      .prepare('SELECT * FROM worker_tasks ORDER BY created_at ASC, rowid ASC')
      .all() as WorkerTaskRow[];
    return rows.map((row) => {
      let diffSummary: WorkerDiffSummary | null = null;
      if (row.diff_summary) {
        try {
          diffSummary = JSON.parse(row.diff_summary) as WorkerDiffSummary;
        } catch {
          diffSummary = null;
        }
      }
      return {
        id: row.id,
        projectId: row.project_id,
        driver: row.driver,
        state: row.state,
        policy: row.policy,
        title: row.title,
        instruction: row.instruction,
        baseRepoPath: row.base_repo_path,
        worktreePath: row.worktree_path,
        branchName: row.branch_name,
        remoteSessionId: row.remote_session_id,
        planSummary: row.plan_summary,
        diffSummary,
        pendingApprovalToken: row.pending_approval_token,
        pendingQuestion: row.pending_question,
        errorMessage: row.error_message,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  } catch {
    return [];
  } finally {
    store?.close();
  }
}

function formatWorkerTaskDetail(task: WorkerTaskSnapshot): string {
  const lines: string[] = [
    `======================================================================`,
    `  🛠️ Worker Task: ${task.id} (${task.driver}) — [${task.state}]`,
    `======================================================================`,
    `标题       : ${task.title}`,
    `项目 ID    : ${task.projectId ?? '(ad-hoc scratch)'}`,
    `监工策略   : ${task.policy}`,
    `基础仓库   : ${task.baseRepoPath ?? '-'}`,
    `Worktree   : ${task.worktreePath}`,
    `工作分支   : ${task.branchName ?? '-'}`,
    `远端会话   : ${task.remoteSessionId ?? '-'}`,
    `待决审批   : ${task.pendingApprovalToken ?? '-'}`,
    `创建时间   : ${task.createdAt}`,
    `更新时间   : ${task.updatedAt}`,
    '',
    `--- [任务指令] ---`,
    task.instruction,
  ];

  if (task.planSummary) {
    lines.push('');
    lines.push('--- [Touch-1 方案摘要] ---');
    lines.push(task.planSummary);
  }

  if (task.pendingQuestion) {
    lines.push('');
    lines.push('--- [待回复问题 / 高危授权请求] ---');
    lines.push(task.pendingQuestion);
  }

  if (task.diffSummary) {
    const d = task.diffSummary;
    lines.push('');
    lines.push(
      `--- [Touch-2 Git Worktree Diff 摘要] (${d.baseBranch}...${d.worktreeBranch}) ---`,
    );
    lines.push(
      `变更统计: ${d.filesChanged} 个文件 (+${d.totalAdditions} / -${d.totalDeletions}) | 自动校验: ${d.checksPassed ? '✅ 通过' : '❌ 失败'}`,
    );
    for (const f of d.files) {
      lines.push(`  • [${f.status.padEnd(8, ' ')}] ${f.path} (+${f.additions}/-${f.deletions})`);
    }
    if (d.checkOutputs.length > 0) {
      lines.push('校验命令结果:');
      for (const chk of d.checkOutputs) {
        lines.push(`  • \`${chk.command}\` -> exit ${chk.exitCode}: ${chk.summary}`);
      }
    }
  }

  if (task.errorMessage) {
    lines.push('');
    lines.push(`❌ 错误信息: ${task.errorMessage}`);
  }

  return lines.join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds the complete `commander` CLI program for `kimino`.
 */
export function createCliProgram(deps: CliDependencies = {}): Command {
  const out = deps.stdout ?? process.stdout;
  const errOut = deps.stderr ?? process.stderr;
  const writeOut = (msg: string = ''): void => {
    out.write(`${msg}\n`);
  };
  const writeErr = (msg: string = ''): void => {
    errOut.write(`${msg}\n`);
  };

  const program = new Command();
  program
    .name('kimino')
    .version('0.1.0')
    .description(
      'kimino-agent — Local-first always-on personal AI butler & external coding agent chief-of-staff',
    )
    .option('-c, --config <path>', 'Path to config.yaml (default: ~/.kimino/config.yaml)')
    .option('--env-file <path>', 'Path to .env file (default: ~/.kimino/.env)')
    .configureOutput({
      writeOut: (str) => out.write(str),
      writeErr: (str) => errOut.write(str),
    });

  const getGlobalFlags = (): GlobalCliFlags => program.opts<GlobalCliFlags>();

  // 1. `kimino init`
  program
    .command('init')
    .description('初始化 ~/.kimino 配置目录、.env (0600) 与可定制 Vault 灵魂种子目录')
    .option('--vault <dir>', '自定义 Obsidian Vault 目录 (默认: ~/kimino-vault)')
    .option('--runtime <dir>', '自定义运行时目录 (默认: ~/.kimino)')
    .option('--force', '覆盖已存在的 config.yaml（绝不覆盖已有 SOUL.md）', false)
    .option('--json', '以 JSON 格式输出初始化结果', false)
    .action((cmdOpts: { vault?: string; runtime?: string; force?: boolean; json?: boolean }) => {
      const globals = getGlobalFlags();
      const result = initializeKiminoEnvironment({
        homeDir: deps.homeDir ?? os.homedir(),
        ...(cmdOpts.vault ? { vaultDir: cmdOpts.vault } : {}),
        ...(cmdOpts.runtime ? { runtimeDir: cmdOpts.runtime } : {}),
        ...(globals.config ? { configPath: globals.config } : {}),
        ...(globals.envFile ? { envPath: globals.envFile } : {}),
        overwriteConfig: Boolean(cmdOpts.force),
      });

      if (cmdOpts.json) {
        writeOut(JSON.stringify(result, null, 2));
        return;
      }

      const initializedConfig = loadKiminoConfig({
        configPath: result.configPath,
        envPath: result.envPath,
        homeDir: deps.homeDir ?? os.homedir(),
        allowMissingConfigFile: true,
        ...(deps.env ? { env: deps.env } : {}),
      });
      const displayName = initializedConfig.soul.displayName?.trim() || 'Kimino';

      writeOut(`✨ kimino-agent 环境与 ${displayName} Vault 初始化完成！`);
      writeOut(`  Runtime 目录 : ${result.runtimeDir}`);
      writeOut(`  Vault 目录   : ${result.vaultDir}`);
      writeOut(
        `  配置文件     : ${result.configPath} (${result.createdConfig ? '新建' : '已存在，保留'})`,
      );
      writeOut(
        `  密钥文件     : ${result.envPath} (mode 0600, ${result.createdEnv ? '新建' : '已存在，保留'})`,
      );
      writeOut(
        `  灵魂种子     : 新写入 [${result.vaultInit.seededSoulFiles.join(', ') || '无'}]，受保护保留 [${result.vaultInit.skippedExistingSoulFiles.join(', ') || '无'}]`,
      );
    });

  // 2. `kimino start [--foreground]`
  program
    .command('start')
    .description('启动 kimino-agent 全系统守护进程（挂载全部 17 个核心插件含本地 Web 控制台）')
    .option('--foreground', '在当前前台终端运行守护进程（供调试或 launchd 托管使用）', false)
    .action(async (cmdOpts: { foreground?: boolean }) => {
      const globals = getGlobalFlags();
      ensureAutoInitializedForDaemon(globals, deps, writeOut);
      const cfgOpts = buildConfigLoadOptions(globals, deps, true);
      const config = loadKiminoConfig(cfgOpts);
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (await ipc.isOnline()) {
        const status = await ipc.call<{ pid: number }>('ping');
        writeOut(`🟢 kimino-agent 守护进程已在运行中 (PID ${status.pid}) — ${control.socketPath}`);
        return;
      }

      if (cmdOpts.foreground) {
        const daemon: KiminoDaemon = createKiminoDaemon({
          configPath: globals.config,
          envPath: globals.envFile,
          homeDir: deps.homeDir,
          configOptions: cfgOpts,
          installSignalHandlers: true,
          ...(deps.doctorBinaryRunner ? { doctorBinaryRunner: deps.doctorBinaryRunner } : {}),
          loggerOptions: {
            consoleStream: out,
          },
          ...deps.daemonOptions,
        });

        await daemon.start();
        const webUrl = daemon.getWebUiUrl();
        if (webUrl) {
          writeOut(`🌐 Local Web Console ready: ${webUrl}`);
        }

        // Wait until daemon stops via SIGINT / SIGTERM / IPC `stop`
        await daemon.waitForStop();
        return;
      }

      // Background detached spawn
      const cliEntry = resolveCliEntryPointPath();
      const spawnArgs: string[] = [cliEntry];
      if (globals.config) {
        spawnArgs.push('--config', globals.config);
      }
      if (globals.envFile) {
        spawnArgs.push('--env-file', globals.envFile);
      }
      spawnArgs.push('start', '--foreground');

      fs.mkdirSync(control.logDir, { recursive: true });
      const child = spawn(process.execPath, spawnArgs, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...deps.env } as NodeJS.ProcessEnv,
      });
      child.unref();

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (await ipc.isOnline(300)) {
          const ping = await ipc.call<{ pid: number }>('ping');
          let liveWebUrl: string | null = null;
          try {
            const liveStatus = await ipc.call<KiminoStatusReport>('status');
            liveWebUrl = liveStatus.webui?.url ?? null;
          } catch {
            // Ignore transient status lookup failure
          }
          writeOut(`🚀 kimino-agent 守护进程已在后台启动 (PID ${ping.pid})`);
          if (liveWebUrl) {
            writeOut(`   🌐 Local Web Console ready: ${liveWebUrl}`);
          }
          writeOut(`   IPC Socket : ${control.socketPath}`);
          writeOut(`   运行日志   : ${control.logFilePath}`);
          return;
        }
        await sleep(200);
      }

      throw new Error(
        `后台守护进程在 8 秒内未就绪，请执行 "kimino logs" 检查 ${control.logFilePath}`,
      );
    });

  // 2b. `kimino web [-p <port>] [--host <host>] [--open]`
  program
    .command('web')
    .description('一键启动本地可视化 Web 控制台（自动初始化环境、网页填 Key 零重启生效、扫码与在线对话）')
    .option('-p, --port <port>', '覆盖监听端口 (默认读取 config.webui.port，即 3210)')
    .option('--host <host>', '覆盖监听地址 (默认 127.0.0.1)')
    .option('--open', '启动就绪后自动调用系统默认浏览器打开面板 URL', false)
    .action(async (cmdOpts: { port?: string; host?: string; open?: boolean }) => {
      let overridePort: number | undefined;
      if (cmdOpts.port !== undefined) {
        const rawPort = String(cmdOpts.port).trim();
        const parsedPort = /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
        if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
          throw new Error(`无效端口号 "${cmdOpts.port}"（必须为 0..65535 之间的整数）`);
        }
        overridePort = parsedPort;
      }

      let overrideHost: string | undefined;
      if (cmdOpts.host !== undefined) {
        const trimmedHost = String(cmdOpts.host).trim();
        if (!trimmedHost) {
          throw new Error('--host 监听地址不能为空');
        }
        overrideHost = trimmedHost;
      }

      const openBrowserSafely = async (targetUrl: string): Promise<void> => {
        const opener: BrowserOpener =
          deps.browserOpener ?? ((u) => openUrlInDefaultBrowser(u));
        try {
          await opener(targetUrl);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          writeErr(
            `⚠️ 未能自动打开系统默认浏览器 (${reason})，请在浏览器中手动访问: ${targetUrl}`,
          );
        }
      };

      const globals = getGlobalFlags();
      ensureAutoInitializedForDaemon(globals, deps, writeOut);
      const cfgOpts = buildConfigLoadOptions(globals, deps, true);
      const config = loadKiminoConfig(cfgOpts);
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (await ipc.isOnline()) {
        const liveStatus = await ipc.call<KiminoStatusReport>('status');
        if (liveStatus.webui?.online && liveStatus.webui.url) {
          writeOut(
            `🌐 Local Web Console ready: ${liveStatus.webui.url} (守护进程已在运行中 PID ${liveStatus.pid ?? '-'})`,
          );
          if (cmdOpts.open) {
            await openBrowserSafely(liveStatus.webui.url);
          }
          await deps.onWebReady?.({ url: liveStatus.webui.url });
          return;
        }
        throw new Error(
          `守护进程已在运行中 (PID ${liveStatus.pid ?? 'unknown'}) 但 Web 控制台当前未启用，请先执行 "kimino stop" 后再运行 "kimino web"。`,
        );
      }

      const baseDaemonOpts = deps.daemonOptions ?? {};
      const mergedPlugins: KiminoDaemonPluginOverrides = {
        ...baseDaemonOpts.plugins,
        webui: {
          ...baseDaemonOpts.plugins?.webui,
          enabled: true,
          ...(overrideHost !== undefined ? { host: overrideHost } : {}),
          ...(overridePort !== undefined ? { port: overridePort } : {}),
        },
      };

      const daemon: KiminoDaemon = createKiminoDaemon({
        configPath: globals.config,
        envPath: globals.envFile,
        homeDir: deps.homeDir,
        configOptions: cfgOpts,
        installSignalHandlers: true,
        ...(deps.doctorBinaryRunner ? { doctorBinaryRunner: deps.doctorBinaryRunner } : {}),
        loggerOptions: {
          consoleStream: out,
        },
        ...baseDaemonOpts,
        plugins: mergedPlugins,
      });

      await daemon.start();
      const webUrl = daemon.getWebUiUrl();
      if (!webUrl) {
        const healthErr = daemon.host.health.getHealth('plugin-webui')?.lastError;
        await daemon.stop();
        throw new Error(
          `Web 控制台启动失败${healthErr ? `: ${healthErr}` : ''}（可尝试使用 "-p <port>" 指定其他端口）`,
        );
      }

      writeOut(`🌐 Local Web Console ready: ${webUrl}`);
      writeOut('   提示: 按 Ctrl+C 或在另一终端执行 "kimino stop" 可优雅关闭守护进程。');

      if (cmdOpts.open) {
        await openBrowserSafely(webUrl);
      }

      if (daemon.isRunning && deps.onWebReady) {
        await deps.onWebReady({ url: webUrl, daemon });
      }

      await daemon.waitForStop();
    });

  // 3. `kimino stop`
  program
    .command('stop')
    .description('优雅停止正在运行的 kimino-agent 守护进程并清理全部资源')
    .action(async () => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath, timeoutMs: 5_000 });

      if (await ipc.isOnline()) {
        const res = await ipc.call<{ stopping: boolean; pid: number }>('stop');
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const socketGone = !(await ipc.isOnline(150));
          const pidFileGone = !fs.existsSync(control.pidPath);
          const procGone = res.pid === process.pid || !isProcessAlive(res.pid);
          if (socketGone && pidFileGone && procGone) {
            break;
          }
          await sleep(100);
        }
        writeOut(`🛑 kimino-agent 守护进程已优雅停止 (PID ${res.pid})`);
        return;
      }

      const stalePid = readPidFile(control.pidPath);
      if (stalePid && isProcessAlive(stalePid)) {
        process.kill(stalePid, 'SIGTERM');
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline && isProcessAlive(stalePid)) {
          await sleep(150);
        }
        fs.rmSync(control.pidPath, { force: true });
        fs.rmSync(control.socketPath, { force: true });
        writeOut(`🛑 已通过 SIGTERM 停止守护进程 (PID ${stalePid})`);
        return;
      }

      fs.rmSync(control.pidPath, { force: true });
      fs.rmSync(control.socketPath, { force: true });
      writeOut('⚪ kimino-agent 守护进程当前未运行。');
    });

  // 4. `kimino status [--json]`
  program
    .command('status')
    .description('查看管家实时像素状态徽章、插件健康度、IM 通道与任务概览')
    .option('--json', '以 JSON 格式输出状态报告', false)
    .action(async (cmdOpts: { json?: boolean }) => {
      const globals = getGlobalFlags();
      const report = await collectKiminoStatus({
        configOptions: buildConfigLoadOptions(globals, deps, true),
      });

      if (cmdOpts.json) {
        writeOut(JSON.stringify(report, null, 2));
        return;
      }
      writeOut(renderKiminoStatusText(report));
    });

  // 5. `kimino doctor [--json]`
  program
    .command('doctor')
    .description('实测诊断本机运行环境 (Node >= 24、SQLite WAL/FTS5/sqlite-vec、外部 CLI 与灵魂资产)')
    .option('--json', '以 JSON 格式输出诊断报告', false)
    .action(async (cmdOpts: { json?: boolean }) => {
      const globals = getGlobalFlags();
      const report = await runKiminoDoctor({
        configOptions: buildConfigLoadOptions(globals, deps, true),
        ...(deps.doctorBinaryRunner ? { binaryRunner: deps.doctorBinaryRunner } : {}),
      });

      if (cmdOpts.json) {
        writeOut(JSON.stringify(report, null, 2));
      } else {
        writeOut(renderKiminoDoctorText(report));
      }

      if (!report.ok) {
        process.exitCode = 1;
      }
    });

  // 6. `kimino chat`
  program
    .command('chat')
    .description('启动终端交互式 REPL 与个人管家直接对话（支持 /status /todos /tasks /chattiness /dream）')
    .action(async () => {
      const globals = getGlobalFlags();
      await runKiminoChatRepl({
        configOptions: buildConfigLoadOptions(globals, deps, true),
        input: deps.stdin ?? process.stdin,
        output: out,
        ...deps.chatOptions,
      });
    });

  // 7. `kimino login <channel>`
  program
    .command('login')
    .description('执行微信个人助手终端扫码登录 (weixin) 或校验飞书/Telegram/QQ 通道凭据配置')
    .argument('<channel>', '目标通道: weixin | feishu | telegram | qq')
    .option('--timeout <seconds>', '扫码等待超时秒数 (默认 300)', '300')
    .action(async (rawChannel: string, cmdOpts: { timeout?: string }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const channel = normalizeChannelId(rawChannel);

      if (channel === 'weixin-official') {
        const sessionFile = resolveWeixinSessionFilePath(config);
        writeOut('📱 正在向微信官方个人助手网关申请登录二维码...');
        const { status, controller } = await requestQrLogin({
          config,
          sessionFile,
          smallQr: true,
          ...(deps.weixinTransport ? { transport: deps.weixinTransport } : {}),
        });

        const asciiQr =
          status.qrTerminalAscii ??
          (status.qrContent ? await renderWeixinQrTerminal(status.qrContent, true) : '');

        if (asciiQr) {
          writeOut('');
          writeOut(asciiQr);
        }
        writeOut(`请使用手机微信扫描上方二维码（有效期至 ${status.expiresAt ?? '5 分钟内'}）...`);

        if (!controller) {
          return;
        }

        const timeoutSec = Math.max(5, Number.parseInt(cmdOpts.timeout ?? '300', 10) || 300);
        const finalStatus = await controller.waitForQrLogin({
          timeoutMs: timeoutSec * 1000,
          onStatusChange: (next) => {
            if (next.state === 'qr_scanned') {
              writeOut('✨ 已成功扫码！请在手机微信上点击【确认登录】...');
            }
          },
        });

        if (finalStatus.state === 'authenticated') {
          writeOut(
            `✅ 微信个人助手登录成功！(accountId: ${finalStatus.accountId})`,
          );
          writeOut(`   会话凭据已安全落盘 (0600): ${finalStatus.sessionFile}`);

          const homeDir = deps.homeDir ?? os.homedir();
          const control = resolveRuntimeControlPaths(config.paths.runtimeDir, homeDir);
          const candidateConfigPath = globals.config
            ? path.resolve(expandHomePath(globals.config, homeDir))
            : path.resolve(expandHomePath('~/.kimino/config.yaml', homeDir));
          const existingConfigPath = fs.existsSync(candidateConfigPath)
            ? candidateConfigPath
            : undefined;

          const ownerUserId = finalStatus.ownerUserId?.trim() || undefined;
          if (ownerUserId) {
            savePersistedAllowlistEntry(
              control.allowlistFilePath,
              'weixin-official',
              ownerUserId,
            );
            if (existingConfigPath) {
              syncAllowlistToConfigYaml(existingConfigPath, 'weixin-official', ownerUserId);
            }
            writeOut(`   已自动将扫码账号 (${ownerUserId}) 加入 weixin-official 白名单。`);
          }

          const ipc = new DaemonIpcClient({ socketPath: control.socketPath });
          let hotReloaded = false;
          if (await ipc.isOnline()) {
            try {
              await ipc.call('syncAllowlist', {
                channel: 'weixin-official',
                ...(ownerUserId ? { senderId: ownerUserId } : {}),
              });
              await ipc.call('reloadChannels', {
                channels: ['weixin-official'],
              });
              hotReloaded = true;
              writeOut('   🔄 已自动同步白名单并唤醒运行中守护进程热激活微信通道！');
            } catch {
              // Ignore transient IPC disconnection if daemon stopped mid-login
            }
          }

          if (!config.channels.weixinOfficial.enabled) {
            writeOut(
              hotReloaded
                ? '   💡 提示: 请在 config.yaml 或 Web 控制台中将 channels.weixinOfficial.enabled 设为 true 以开启长轮询收发。'
                : '   💡 提示: 请在 config.yaml 中将 channels.weixinOfficial.enabled 设为 true 后重启守护进程。',
            );
          }
          return;
        }

        throw new Error(
          `微信扫码登录未完成 (状态: ${finalStatus.state}${finalStatus.errorMessage ? ` — ${finalStatus.errorMessage}` : ''})`,
        );
      }

      if (channel === 'feishu') {
        const hasCreds = Boolean(
          config.channels.feishu.appId.trim() && config.channels.feishu.appSecret.trim(),
        );
        writeOut('📘 [Feishu / 飞书官方长连接机器人配置校验]');
        writeOut(`  • enabled   : ${config.channels.feishu.enabled}`);
        writeOut(`  • 凭据状态  : ${hasCreds ? '✅ 已配置 FEISHU_APP_ID / FEISHU_APP_SECRET' : '⚠️ 未检测到完整凭据'}`);
        writeOut('  • 接入指引  :');
        writeOut('    1. 在飞书开放平台创建企业自建应用，开启【机器人】能力；');
        writeOut('    2. 事件订阅选择【使用长连接接收事件 (WebSocket)】（无需公网 IP），订阅 im.message.receive_v1 与 card.action.trigger；');
        writeOut('    3. 在 ~/.kimino/.env 填入 FEISHU_APP_ID 与 FEISHU_APP_SECRET，并在 config.yaml 开启 channels.feishu.enabled: true。');
        return;
      }

      if (channel === 'telegram') {
        const hasToken = Boolean(config.channels.telegram.botToken.trim());
        writeOut('✈️ [Telegram 官方 Bot 配置校验]');
        writeOut(`  • enabled   : ${config.channels.telegram.enabled}`);
        writeOut(`  • 凭据状态  : ${hasToken ? '✅ 已配置 TELEGRAM_BOT_TOKEN' : '⚠️ 未检测到 TELEGRAM_BOT_TOKEN'}`);
        writeOut(`  • 代理配置  : ${config.channels.telegram.proxyUrl || '(直连)'}`);
        writeOut('  • 接入指引  : 通过 @BotFather 创建机器人获取 Token，写入 ~/.kimino/.env 的 TELEGRAM_BOT_TOKEN，并在 config.yaml 开启 channels.telegram.enabled: true。');
        return;
      }

      if (channel === 'qq-official') {
        const hasCreds = Boolean(
          config.channels.qqOfficial.appId.trim() &&
            config.channels.qqOfficial.clientSecret.trim(),
        );
        writeOut('🐧 [QQ 官方开放平台沙箱机器人配置校验]');
        writeOut(`  • enabled   : ${config.channels.qqOfficial.enabled} (sandbox=${config.channels.qqOfficial.sandbox})`);
        writeOut(`  • 凭据状态  : ${hasCreds ? '✅ 已配置 QQ_BOT_APP_ID / QQ_BOT_CLIENT_SECRET' : '⚠️ 未检测到完整凭据'}`);
        writeOut('  • 接入指引  : 在 QQ 开放平台获取 AppID 与 AppSecret，填入 ~/.kimino/.env 的 QQ_BOT_APP_ID 与 QQ_BOT_CLIENT_SECRET，将测试 QQ 号加入沙箱成员并在 config.yaml 开启 channels.qqOfficial.enabled: true。');
        return;
      }

      throw new Error(
        `不支持的通道名称 "${rawChannel}"（可选: weixin | feishu | telegram | qq）`,
      );
    });

  // 8. `kimino approve <channel> <code>`
  program
    .command('approve')
    .description('批准 IM 陌生人 6 位一次性配对码并实时加入持久化白名单')
    .argument('<channel>', '通道名称 (feishu | telegram | weixin-official | qq-official)')
    .argument('<code>', '6 位数字配对码')
    .action(async (rawChannel: string, code: string) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const channel = normalizeChannelId(rawChannel);
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (!(await ipc.isOnline())) {
        throw new Error(
          `守护进程当前未在线 (${control.socketPath})，配对码由运行中的守护进程签发，请先启动 "kimino start"`,
        );
      }

      const res = await ipc.call<{
        approved: boolean;
        channel: string;
        senderId?: string;
      }>('approvePairingCode', {
        channel,
        code: code.trim(),
      });

      if (!res.approved) {
        throw new Error(`配对码无效或已过期: channel=${channel}, code=${code.trim()}`);
      }

      writeOut(
        `✅ 配对成功！已放行 [${res.channel}] 用户 "${res.senderId}" 并写入本地持久化白名单。`,
      );
    });

  // 9. `kimino ticket <decision> <token>`
  program
    .command('ticket')
    .description('通过本地 CLI 应急批准或拒绝待决安全审批票据 (ApprovalTicket)')
    .argument('<decision>', '审批动作: approve | reject')
    .argument('<token>', '票据 Token (apr_...)')
    .option('--option <key>', '可选具体选项键 (如 merge / keep_branch / approve / cancel)')
    .option('--note <text>', '可选审批备注')
    .action(
      async (
        rawDecision: string,
        token: string,
        cmdOpts: { option?: string; note?: string },
      ) => {
        const normalized = rawDecision.trim().toLowerCase();
        if (normalized !== 'approve' && normalized !== 'reject') {
          throw new Error(`无效审批动作 "${rawDecision}"（必须为 approve 或 reject）`);
        }
        const decision: ApprovalDecision = normalized;
        const globals = getGlobalFlags();
        const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
        const control = resolveRuntimeControlPaths(
          config.paths.runtimeDir,
          deps.homeDir ?? os.homedir(),
        );
        const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

        if (!(await ipc.isOnline())) {
          throw new Error('守护进程当前未在线，无法核销内存中的实时审批票据。');
        }

        const resolved = await ipc.call<ApprovalTicket>('resolveTicket', {
          token: token.trim(),
          decision,
          ...(cmdOpts.option ? { selectedOptionKey: cmdOpts.option } : {}),
          ...(cmdOpts.note ? { note: cmdOpts.note } : {}),
        });

        writeOut(
          `✅ 票据已处理: ${resolved.token} [${resolved.actionType}] -> ${resolved.status} (option=${resolved.selectedOptionKey})`,
        );
      },
    );

  // 10. `kimino tasks [list | show <taskId> | merge <taskId> | keep <taskId> | discard <taskId>]`
  const tasksCmd = program
    .command('tasks')
    .description('查看与操作外部编码代理 (agy / codex / cc) 任务及 git worktree Diff 摘要');

  const runTasksList = async (jsonFlag?: boolean): Promise<void> => {
    const globals = getGlobalFlags();
    const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
    const control = resolveRuntimeControlPaths(
      config.paths.runtimeDir,
      deps.homeDir ?? os.homedir(),
    );
    const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

    const tasks = (await ipc.isOnline())
      ? await ipc.call<WorkerTaskSnapshot[]>('tasks.list')
      : loadOfflineWorkerTasks(config);

    if (jsonFlag) {
      writeOut(JSON.stringify(tasks, null, 2));
      return;
    }

    if (tasks.length === 0) {
      writeOut('🛠️ 当前暂无编码代理任务记录。');
      return;
    }

    writeOut(`🛠️ 编码代理任务列表 (共 ${tasks.length} 项)：`);
    for (const t of tasks) {
      const diffPart = t.diffSummary
        ? ` | files=${t.diffSummary.filesChanged} (+${t.diffSummary.totalAdditions}/-${t.diffSummary.totalDeletions})`
        : '';
      writeOut(
        `  • ${t.id} | ${t.driver.padEnd(5, ' ')} | ${t.state.padEnd(22, ' ')} | ${t.title}${diffPart}`,
      );
    }
  };

  const isTasksJsonRequested = (subOpts?: { json?: boolean }): boolean =>
    Boolean(subOpts?.json || tasksCmd.opts<{ json?: boolean }>().json);

  tasksCmd
    .option('--json', '以 JSON 格式输出任务列表', false)
    .action(async (cmdOpts: { json?: boolean }) => {
      await runTasksList(isTasksJsonRequested(cmdOpts));
    });

  tasksCmd
    .command('list')
    .description('列出全部外部编码代理任务')
    .option('--json', '以 JSON 格式输出', false)
    .action(async (cmdOpts: { json?: boolean }) => {
      await runTasksList(isTasksJsonRequested(cmdOpts));
    });

  tasksCmd
    .command('show')
    .description('查看单个任务的详细状态、方案与 git worktree Diff 摘要')
    .argument('<taskId>', 'Worker 任务 ID (wrk_...)')
    .option('--json', '以 JSON 格式输出', false)
    .action(async (taskId: string, cmdOpts: { json?: boolean }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      const task = (await ipc.isOnline())
        ? await ipc.call<WorkerTaskSnapshot | null>('tasks.show', { taskId })
        : (loadOfflineWorkerTasks(config).find((t) => t.id === taskId) ?? null);

      if (!task) {
        throw new Error(`未找到任务: ${taskId}`);
      }

      if (isTasksJsonRequested(cmdOpts)) {
        writeOut(JSON.stringify(task, null, 2));
        return;
      }
      writeOut(formatWorkerTaskDetail(task));
    });

  tasksCmd
    .command('merge')
    .description('批准并将 awaiting_merge 任务的 git worktree 分支安全合入主仓库')
    .argument('<taskId>', 'Worker 任务 ID')
    .option('--token <approvalToken>', '可选显式 worker_merge 审批票据 Token')
    .option('--json', '以 JSON 格式输出', false)
    .action(async (taskId: string, cmdOpts: { token?: string; json?: boolean }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (!(await ipc.isOnline())) {
        throw new Error('守护进程未在线，请先启动 "kimino start" 后执行合入操作。');
      }

      const merged = await ipc.call<WorkerTaskSnapshot>('tasks.merge', {
        taskId,
        ...(cmdOpts.token ? { approvalToken: cmdOpts.token } : {}),
      });

      if (isTasksJsonRequested(cmdOpts)) {
        writeOut(JSON.stringify(merged, null, 2));
        return;
      }
      writeOut(`✅ 任务 ${merged.id} 已安全合入主仓库并清理临时 worktree (state=${merged.state})！`);
    });

  tasksCmd
    .command('keep')
    .description('保留 kimino/<taskId> 分支供 IDE 查看并清理临时 worktree 目录')
    .argument('<taskId>', 'Worker 任务 ID')
    .option('--json', '以 JSON 格式输出', false)
    .action(async (taskId: string, cmdOpts: { json?: boolean }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (!(await ipc.isOnline())) {
        throw new Error('守护进程未在线，请先启动 "kimino start"。');
      }

      const kept = await ipc.call<WorkerTaskSnapshot>('tasks.keep', { taskId });
      if (isTasksJsonRequested(cmdOpts)) {
        writeOut(JSON.stringify(kept, null, 2));
        return;
      }
      writeOut(
        `✅ 已保留分支 ${kept.branchName ?? kept.worktreePath} 供 IDE 审查，并清理临时 worktree 目录。`,
      );
    });

  tasksCmd
    .command('discard')
    .description('取消任务并安全销毁对应的 git worktree 沙箱与临时分支')
    .argument('<taskId>', 'Worker 任务 ID')
    .option('--json', '以 JSON 格式输出', false)
    .action(async (taskId: string, cmdOpts: { json?: boolean }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const ipc = new DaemonIpcClient({ socketPath: control.socketPath });

      if (!(await ipc.isOnline())) {
        throw new Error('守护进程未在线，请先启动 "kimino start"。');
      }

      const discarded = await ipc.call<WorkerTaskSnapshot>('tasks.discard', { taskId });
      if (isTasksJsonRequested(cmdOpts)) {
        writeOut(JSON.stringify(discarded, null, 2));
        return;
      }
      writeOut(`🗑️ 已丢弃并清理任务 ${discarded.id} 的沙箱工作区 (state=${discarded.state})。`);
    });

  // 11. `kimino logs [-n <lines>] [-f]`
  program
    .command('logs')
    .description('查看或实时追踪守护进程结构化运行日志 (kimino.log)')
    .option('-n, --lines <lines>', '显示末尾日志行数', '50')
    .option('-f, --follow', '持续实时追踪新增日志 (Ctrl+C 退出)', false)
    .action(async (cmdOpts: { lines?: string; follow?: boolean }) => {
      const globals = getGlobalFlags();
      const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
      const control = resolveRuntimeControlPaths(
        config.paths.runtimeDir,
        deps.homeDir ?? os.homedir(),
      );
      const lineCount = Math.max(1, Number.parseInt(cmdOpts.lines ?? '50', 10) || 50);

      const tail = readTailLogLines(control.logFilePath, lineCount);
      if (tail.length === 0 && !cmdOpts.follow) {
        writeOut(`(暂无日志文件或日志为空: ${control.logFilePath})`);
        return;
      }

      for (const rawLine of tail) {
        writeOut(formatLogLineForHumans(rawLine));
      }

      if (cmdOpts.follow) {
        const ac = new AbortController();
        const onSigInt = (): void => ac.abort();
        process.once('SIGINT', onSigInt);
        try {
          await followLogFile(control.logFilePath, {
            signal: ac.signal,
            onLine: (formatted) => writeOut(formatted),
          });
        } finally {
          process.off('SIGINT', onSigInt);
        }
      }
    });

  // 12. `kimino service <install | uninstall | restart | status> [--dry-run]`
  program
    .command('service')
    .description('管理 macOS launchd 开机自启后台服务 (com.kimino.agent.plist)')
    .argument('<action>', '操作类型: install | uninstall | restart | status')
    .option('--dry-run', '仅预览生成的 plist XML 与操作计划，不写入磁盘或调用 launchctl', false)
    .option('--json', '以 JSON 格式输出服务操作结果', false)
    .action(
      async (
        rawAction: string,
        cmdOpts: { dryRun?: boolean; json?: boolean },
      ) => {
        const action = rawAction.trim().toLowerCase();
        if (
          action !== 'install' &&
          action !== 'uninstall' &&
          action !== 'restart' &&
          action !== 'status'
        ) {
          throw new Error(
            `不支持的 service 操作 "${rawAction}"（可选: install | uninstall | restart | status）`,
          );
        }

        const globals = getGlobalFlags();
        const config = loadKiminoConfig(buildConfigLoadOptions(globals, deps, true));
        const manager = new LaunchdServiceManager({
          config,
          homeDir: deps.homeDir ?? os.homedir(),
          ...(deps.launchAgentsDir ? { launchAgentsDir: deps.launchAgentsDir } : {}),
          ...(deps.launchctlRunner ? { launchctlRunner: deps.launchctlRunner } : {}),
          ...(globals.config ? { configPath: globals.config } : {}),
          ...(globals.envFile ? { envPath: globals.envFile } : {}),
        });

        const dryRun = Boolean(cmdOpts.dryRun);
        const result =
          action === 'install'
            ? await manager.install({ dryRun })
            : action === 'uninstall'
              ? await manager.uninstall({ dryRun })
              : action === 'restart'
                ? await manager.restart({ dryRun })
                : await manager.status({ dryRun });

        if (cmdOpts.json) {
          writeOut(JSON.stringify(result, null, 2));
          return;
        }

        writeOut(`⚙️ ${result.message}`);
        if (dryRun && result.plistXml) {
          writeOut('');
          writeOut(result.plistXml.trimEnd());
        }
      },
    );

  // Prevent commander from calling `process.exit()` unconditionally during library/test invocations
  program.exitOverride();

  return program;
}

/**
 * Executes the `kimino` CLI with `argv` (e.g. `process.argv`), returning exit code `0` or `1`.
 */
export async function runCli(
  argv: readonly string[] = process.argv,
  deps: CliDependencies = {},
): Promise<number> {
  const errOut = deps.stderr ?? process.stderr;
  const program = createCliProgram(deps);

  const previousExitCode = process.exitCode;
  process.exitCode = 0;

  try {
    await program.parseAsync([...argv]);
    const code =
      typeof process.exitCode === 'number'
        ? process.exitCode
        : Number.parseInt(String(process.exitCode ?? 0), 10) || 0;
    process.exitCode = previousExitCode;
    return code;
  } catch (error) {
    process.exitCode = previousExitCode;
    // Commander help / version outputs throw CommanderError with exitCode 0
    const maybeCommander = error as { code?: string; exitCode?: number; message?: string };
    if (typeof maybeCommander?.exitCode === 'number') {
      if (maybeCommander.exitCode === 0) {
        return 0;
      }
      return maybeCommander.exitCode;
    }
    const msg = error instanceof Error ? error.message : String(error);
    errOut.write(`❌ 错误: ${msg}\n`);
    return 1;
  }
}
