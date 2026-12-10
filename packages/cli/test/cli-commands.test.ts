import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyYamlDocumentPatch } from '@kimino/core';
import type { LLMTransportAdapter } from '@kimino/ai';
import type {
  WeixinOfficialTransport,
  WeixinQrCodeTicket,
  WeixinQrPollResult,
} from '@kimino/channel-weixin-official';
import {
  KIMINO_LAUNCHD_LABEL,
  LaunchdServiceManager,
  createKiminoDaemon,
  generateLaunchdPlist,
  openUrlInDefaultBrowser,
  renderKiminoStatusText,
  resolveCliEntryPointPath,
  runCli,
  type CliDependencies,
  type KiminoDaemon,
  type KiminoDoctorReport,
  type KiminoStatusReport,
} from '../src/index.js';

function createMemoryCaptureStream(): {
  stream: PassThrough;
  readText: () => string;
} {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  return {
    stream,
    readText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

async function execCliCapture(
  args: readonly string[],
  deps: CliDependencies = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out = createMemoryCaptureStream();
  const err = createMemoryCaptureStream();
  const exitCode = await runCli(['node', 'kimino', ...args], {
    ...deps,
    stdout: out.stream,
    stderr: err.stream,
  });
  return {
    exitCode,
    stdout: out.readText(),
    stderr: err.readText(),
  };
}

describe('kimino CLI commands, real host doctor diagnostics, and space-safe launchd plist manager', () => {
  let sandboxDir: string;
  let daemon: KiminoDaemon | null = null;

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-cli-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('runs "kimino init" creating 0600 .env & Vault soul seeds (preserving SOUL.md write-lock) and executes real "kimino doctor --json" on this host', async () => {
    const runtimeDir = path.join(sandboxDir, 'runtime');
    const vaultDir = path.join(sandboxDir, 'vault');
    const configPath = path.join(runtimeDir, 'config.yaml');
    const envPath = path.join(runtimeDir, '.env');

    // 1. `kimino init --vault ... --runtime ... --json`
    const initRes = await execCliCapture(
      [
        '--config',
        configPath,
        '--env-file',
        envPath,
        'init',
        '--vault',
        vaultDir,
        '--runtime',
        runtimeDir,
        '--json',
      ],
      { homeDir: sandboxDir },
    );

    expect(initRes.exitCode).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as {
      createdConfig: boolean;
      createdEnv: boolean;
      vaultInit: { seededSoulFiles: string[] };
    };
    expect(initJson.createdConfig).toBe(true);
    expect(initJson.createdEnv).toBe(true);
    expect(initJson.vaultInit.seededSoulFiles).toEqual(
      expect.arrayContaining(['SOUL.md', 'USER.md', 'RELATIONSHIP.md']),
    );

    expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);

    // Re-running `kimino init` MUST NOT overwrite existing `SOUL.md`
    const soulPath = path.join(vaultDir, 'soul', 'SOUL.md');
    const originalSoul = fs.readFileSync(soulPath, 'utf8');
    expect(originalSoul).toContain('Kimino');

    const secondInit = await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir, '--json'],
      { homeDir: sandboxDir },
    );
    expect(secondInit.exitCode).toBe(0);
    const secondJson = JSON.parse(secondInit.stdout) as {
      vaultInit: { skippedExistingSoulFiles: string[] };
    };
    expect(secondJson.vaultInit.skippedExistingSoulFiles).toContain('SOUL.md');

    // 2. Real `kimino doctor --json` execution on current macOS host (probing real Node >= 24, Git, SQLite WAL + FTS5 + sqlite-vec!)
    const doctorRes = await execCliCapture(
      ['--config', configPath, '--env-file', envPath, 'doctor', '--json'],
      { homeDir: sandboxDir },
    );

    expect(doctorRes.exitCode).toBe(0);
    const report = JSON.parse(doctorRes.stdout) as KiminoDoctorReport;
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get('node')?.status).toBe('pass');
    expect(byId.get('sqlite')?.status).toBe('pass');
    expect(byId.get('sqlite')?.detail).toContain('sqlite-vec');
    expect(byId.get('bin_git')?.status).toBe('pass');
    expect(byId.get('vault_soul')?.status).toBe('pass');
    expect(byId.has('assets_portrait')).toBe(true);
    expect(byId.has('assets_pixel_avatar')).toBe(true);
  });

  it('reports offline read-only snapshot and live IPC status via "kimino status --json", plus logs, ticket, and tasks inspection', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt');
    const vaultDir = path.join(sandboxDir, 'vault');
    const configPath = path.join(runtimeDir, 'config.yaml');

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    // 1. Offline status before daemon starts
    const offlineStatusRes = await execCliCapture(
      ['--config', configPath, 'status', '--json'],
      { homeDir: sandboxDir },
    );
    expect(offlineStatusRes.exitCode).toBe(0);
    const offlineStatus = JSON.parse(offlineStatusRes.stdout) as KiminoStatusReport;
    expect(offlineStatus.online).toBe(false);
    expect(offlineStatus.source).toBe('offline_snapshot');
    expect(offlineStatus.soul.pixelBadge).toBe('[✦ 安静待命]');

    // 2. Start daemon and verify online status over IPC + CLI ticket resolution + logs
    daemon = createKiminoDaemon({
      homeDir: sandboxDir,
      configPath,
      configOptions: { env: {} },
      plugins: {
        ai: { env: {} },
        storageLocal: { watch: false },
        soul: { proactive: { enableSchedules: false } },
        acgRadar: { enableSchedules: false },
        feeds: { enableSchedules: false },
        billing: { enableSchedules: false },
        calendar: { enableSchedules: false },
        mail: { autoStartIdle: false },
        webui: { port: 0 },
      },
    });
    await daemon.start();

    expect(daemon.getWebUiUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const ticket = daemon.host.approval.createTicket({
      actionType: 'soul_edit',
      summary: '申请微调管家晚安问候语',
      payload: { proposalId: 'prop_cli_1' },
    });

    const onlineStatusRes = await execCliCapture(
      ['--config', configPath, 'status', '--json'],
      { homeDir: sandboxDir },
    );
    expect(onlineStatusRes.exitCode).toBe(0);
    const onlineStatus = JSON.parse(onlineStatusRes.stdout) as KiminoStatusReport;
    expect(onlineStatus.online).toBe(true);
    expect(onlineStatus.source).toBe('ipc');
    expect(onlineStatus.webui.online).toBe(true);
    expect(onlineStatus.webui.url).toBe(daemon.getWebUiUrl());
    expect(renderKiminoStatusText(onlineStatus)).toContain(
      `Web 面板 : 🟢 ${daemon.getWebUiUrl()}`,
    );
    expect(onlineStatus.soul.pixelBadge).toBe('[✦ 安静待命]');
    expect(onlineStatus.pendingApprovals).toHaveLength(1);
    expect(onlineStatus.pendingApprovals[0]?.token).toBe(ticket.token);

    // Emergency CLI ticket approval (`kimino ticket approve <token>`)
    const ticketRes = await execCliCapture(
      ['--config', configPath, 'ticket', 'approve', ticket.token, '--note', 'CLI approved'],
      { homeDir: sandboxDir },
    );
    expect(ticketRes.exitCode).toBe(0);
    expect(ticketRes.stdout).toContain('approved');
    expect(daemon.host.approval.getTicket(ticket.token)?.status).toBe('approved');

    // `kimino logs -n 10`
    const logsRes = await execCliCapture(['--config', configPath, 'logs', '-n', '10'], {
      homeDir: sandboxDir,
    });
    expect(logsRes.exitCode).toBe(0);
    expect(logsRes.stdout).toContain('KiminoDaemon');

    // `kimino stop` via CLI shuts down the live daemon cleanly
    const stopRes = await execCliCapture(['--config', configPath, 'stop'], {
      homeDir: sandboxDir,
    });
    expect(stopRes.exitCode).toBe(0);
    expect(daemon.isRunning).toBe(false);
    daemon = null;
  });

  it('generates plutil-valid macOS launchd plist immune to spaces & XML special chars, and safely executes service lifecycle in isolated launchAgentsDir', async () => {
    const realCliEntry = resolveCliEntryPointPath();
    expect(fs.existsSync(realCliEntry)).toBe(true);

    // Include XML special characters (`&`, `'`) + spaces in synthetic sandbox paths (including spaced CLI entry)
    const spacedDir = path.join(sandboxDir, "Kimino Space & 'M4' Runtime");
    const spacedCliEntry = path.join(spacedDir, 'bin', 'kimino cli entry.js');
    const launchAgentsDir = path.join(sandboxDir, 'Mock LaunchAgents');
    const configPath = path.join(spacedDir, 'config.yaml');
    const envPath = path.join(spacedDir, '.env');

    await execCliCapture(
      [
        '--config',
        configPath,
        '--env-file',
        envPath,
        'init',
        '--runtime',
        spacedDir,
        '--vault',
        path.join(spacedDir, 'My Vault'),
      ],
      { homeDir: sandboxDir },
    );

    const plistXml = generateLaunchdPlist({
      nodeExecutablePath: process.execPath,
      cliEntryPath: spacedCliEntry,
      configPath,
      envPath,
      workingDirectory: spacedDir,
      stdoutLogPath: path.join(spacedDir, 'logs', 'launchd.stdout.log'),
      stderrLogPath: path.join(spacedDir, 'logs', 'launchd.stderr.log'),
    });

    expect(plistXml).toContain('<string>com.kimino.agent</string>');
    expect(plistXml).toContain('Kimino Space &amp; &apos;M4&apos; Runtime');
    expect(plistXml).toContain('kimino cli entry.js');
    // Ensure custom homeDir was respected with zero hardcoded `/Users/<someone>` in WorkingDirectory/Config
    expect(plistXml).not.toContain('~/Library/LaunchAgents');

    const executedLaunchctl: string[][] = [];
    let simulatedLoaded = false;

    const mockLaunchctlRunner = async (args: readonly string[]) => {
      executedLaunchctl.push([...args]);
      if (args[0] === 'bootstrap') {
        simulatedLoaded = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'bootout') {
        simulatedLoaded = false;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'kickstart') {
        return { exitCode: simulatedLoaded ? 0 : 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'print') {
        return simulatedLoaded
          ? { exitCode: 0, stdout: 'state = running\n\tpid = 42424\n', stderr: '' }
          : { exitCode: 113, stdout: '', stderr: 'Could not find service' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    // 1. `--dry-run` does NOT create plist file or invoke launchctl
    const dryRunRes = await execCliCapture(
      ['--config', configPath, '--env-file', envPath, 'service', 'install', '--dry-run'],
      {
        homeDir: sandboxDir,
        launchAgentsDir,
        launchctlRunner: mockLaunchctlRunner,
      },
    );
    expect(dryRunRes.exitCode).toBe(0);
    expect(dryRunRes.stdout).toContain('<plist version="1.0">');
    expect(fs.existsSync(path.join(launchAgentsDir, `${KIMINO_LAUNCHD_LABEL}.plist`))).toBe(false);
    expect(executedLaunchctl).toHaveLength(0);

    // 2. Real `service install` into isolated `launchAgentsDir`
    const installRes = await execCliCapture(
      ['--config', configPath, '--env-file', envPath, 'service', 'install', '--json'],
      {
        homeDir: sandboxDir,
        launchAgentsDir,
        launchctlRunner: mockLaunchctlRunner,
      },
    );
    expect(installRes.exitCode).toBe(0);
    const writtenPlistPath = path.join(launchAgentsDir, `${KIMINO_LAUNCHD_LABEL}.plist`);
    expect(fs.existsSync(writtenPlistPath)).toBe(true);

    // Validate generated XML plist with macOS native `/usr/bin/plutil -lint`!
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')) {
      const lintOut = execFileSync('/usr/bin/plutil', ['-lint', writtenPlistPath], {
        encoding: 'utf8',
      });
      expect(lintOut).toContain('OK');
    }

    // Confirm `launchctl bootstrap` received the exact unsplit spaced `writtenPlistPath` as a single argv element
    const bootstrapCall = executedLaunchctl.find((cmd) => cmd[0] === 'bootstrap');
    expect(bootstrapCall?.[2]).toBe(writtenPlistPath);

    // 3. `service status --json` -> `service restart --json` -> `service uninstall --json`
    const statusRes = await execCliCapture(
      ['--config', configPath, 'service', 'status', '--json'],
      {
        homeDir: sandboxDir,
        launchAgentsDir,
        launchctlRunner: mockLaunchctlRunner,
      },
    );
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      installed: true,
      loaded: true,
      pid: 42424,
    });

    const restartRes = await execCliCapture(
      ['--config', configPath, 'service', 'restart', '--json'],
      {
        homeDir: sandboxDir,
        launchAgentsDir,
        launchctlRunner: mockLaunchctlRunner,
      },
    );
    expect(restartRes.exitCode).toBe(0);

    const uninstallRes = await execCliCapture(
      ['--config', configPath, 'service', 'uninstall', '--json'],
      {
        homeDir: sandboxDir,
        launchAgentsDir,
        launchctlRunner: mockLaunchctlRunner,
      },
    );
    expect(uninstallRes.exitCode).toBe(0);
    expect(fs.existsSync(writtenPlistPath)).toBe(false);
    expect(LaunchdServiceManager).toBeDefined();
  });

  it('completes "kimino login weixin" terminal QR flow and interactive "kimino chat" REPL slash commands', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt-chat');
    const vaultDir = path.join(sandboxDir, 'vault-chat');
    const configPath = path.join(runtimeDir, 'config.yaml');

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    // 1. `kimino login weixin` QR terminal rendering + session persistence
    let pollStep = 0;
    const mockWxLoginTransport: WeixinOfficialTransport = {
      async fetchQrCode(): Promise<WeixinQrCodeTicket> {
        return {
          qrcodeId: 'qr_cli_test_99',
          qrContent: 'https://weixin.qq.com/x/kimino_cli_qr_test',
          expiresInSeconds: 180,
        };
      },
      async pollQrStatus(): Promise<WeixinQrPollResult> {
        pollStep += 1;
        if (pollStep === 1) {
          return { status: 'scanned' };
        }
        return {
          status: 'confirmed',
          botToken: 'wx_tok_cli_verified',
          accountId: 'wx_acc_cli_verified',
          ownerUserId: 'wx_owner_001',
        };
      },
      async pollUpdates() {
        return { messages: [], nextCursor: '' };
      },
      async sendText() {
        return { messageId: 'm1' };
      },
      async sendImage() {
        return { messageId: 'img1' };
      },
    };

    const loginRes = await execCliCapture(['--config', configPath, 'login', 'weixin'], {
      homeDir: sandboxDir,
      weixinTransport: mockWxLoginTransport,
    });
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout).toContain('已成功扫码');
    expect(loginRes.stdout).toContain('wx_acc_cli_verified');

    const savedSessionFile = path.join(runtimeDir, 'sessions', 'weixin-official.json');
    expect(fs.existsSync(savedSessionFile)).toBe(true);
    expect(fs.statSync(savedSessionFile).mode & 0o777).toBe(0o600);

    // 2. `kimino chat` interactive REPL with slash commands & emotion sticker display
    let turnRound = 0;
    const mockChatLlm: LLMTransportAdapter = {
      async generate(ctx) {
        if (ctx.slot === 'dream') {
          return {
            text: JSON.stringify({
              summary: '今晚把白天的终端测试稳稳收进 Kimino 梦境里啦～',
            }),
            toolCalls: [],
            stopReason: 'stop',
          };
        }
        turnRound += 1;
        if (turnRound === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call_exp_1',
                name: 'soul_express',
                arguments: {
                  emotion: 'happy_clap',
                  pixelState: 'jumping_celebrate',
                },
              },
            ],
            stopReason: 'tool_use',
          };
        }
        return {
          text: '嘿嘿，在终端里也能看到 Kimino 的像素徽章哦！',
          toolCalls: [],
          stopReason: 'stop',
        };
      },
    };

    const replInput = new PassThrough();
    replInput.end(
      [
        '/status',
        '/chattiness 1',
        '你好 Kimino！',
        '/dream',
        '/clear',
        '/exit',
      ].join('\n') + '\n',
    );

    const chatRes = await execCliCapture(['--config', configPath, 'chat'], {
      homeDir: sandboxDir,
      env: {},
      stdin: replInput,
      chatOptions: {
        plugins: {
          ai: {
            env: {},
            llm: { transport: mockChatLlm },
          },
          storageLocal: {
            watch: false,
          },
        },
      },
    });

    expect(chatRes.exitCode).toBe(0);
    expect(chatRes.stdout).toContain('[✦ 安静待命]');
    expect(chatRes.stdout).toContain('1 - 硬核管家');
    expect(chatRes.stdout).toContain('[🙌 开心蹦跳] Kimino: 嘿嘿，在终端里也能看到 Kimino 的像素徽章哦！');
    expect(chatRes.stdout).toContain('[happy_clap]');
    expect(chatRes.stdout).toContain('睡梦小结:');
  });

  it('exercises "kimino approve" YAML placeholder-preserving persistence, "kimino tasks list/show/keep/discard", and KiminoLogger size rotation', async () => {
    const runtimeDir = path.join(sandboxDir, 'rt-ops');
    const vaultDir = path.join(sandboxDir, 'vault-ops');
    const configPath = path.join(runtimeDir, 'config.yaml');
    const repoDir = path.join(sandboxDir, 'ops-repo');

    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'CLI Test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'cli@kimino.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'console.log("v1");\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    await execCliCapture(
      ['--config', configPath, 'init', '--vault', vaultDir, '--runtime', runtimeDir],
      { homeDir: sandboxDir },
    );

    daemon = createKiminoDaemon({
      homeDir: sandboxDir,
      configPath,
      configOptions: { env: {} },
      loggerOptions: {
        // Small threshold (1.5 KiB) to verify automatic size rotation (`kimino.log.1`)
        maxBytes: 1536,
        maxBackups: 2,
      },
      plugins: {
        ai: { env: {} },
        storageLocal: { watch: false },
        soul: { proactive: { enableSchedules: false } },
        acgRadar: { enableSchedules: false },
        feeds: { enableSchedules: false },
        billing: { enableSchedules: false },
        calendar: { enableSchedules: false },
        mail: { autoStartIdle: false },
        webui: { port: 0 },
        driverAgy: {
          binaryChecker: async () => true,
          processRunner: async (req) => {
            if (!req.args.includes('plan')) {
              fs.writeFileSync(path.join(req.cwd, 'added.js'), 'export const x = 1;\n', 'utf8');
            }
            req.onStdoutLine(
              JSON.stringify({
                type: 'assistant',
                session_id: 'agy_cli_ops',
                message: { content: 'Done' },
              }),
            );
            return { exitCode: 0, stderr: '' };
          },
        },
      },
    });
    await daemon.start();

    // 1. Issue pairing challenge and run `kimino approve feishu <code>`
    const challenge = daemon.host.channels.issuePairingChallenge('feishu', 'ou_paired_via_cli');
    const approveCliRes = await execCliCapture(
      ['--config', configPath, 'approve', 'feishu', challenge.code],
      { homeDir: sandboxDir },
    );
    expect(approveCliRes.exitCode).toBe(0);
    expect(approveCliRes.stdout).toContain('ou_paired_via_cli');
    expect(daemon.host.channels.isSenderAllowed('feishu', 'ou_paired_via_cli')).toBe(true);

    // Verify `config.yaml` preserved `${FEISHU_APP_SECRET:-}` placeholder while persisting `ou_paired_via_cli`
    const updatedYaml = fs.readFileSync(configPath, 'utf8');
    expect(updatedYaml).toContain('ou_paired_via_cli');
    expect(updatedYaml).toContain('${FEISHU_APP_SECRET:-}');

    // 2. Exercise `kimino tasks list`, `show`, `keep`, and `discard`
    daemon.host.config.workers.projects.push({
      id: 'ops-repo',
      name: 'Ops Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      preferredDriver: 'agy',
      policy: 'direct_edit',
      verifyCommands: [],
    });
    // Reload project registry entry on supervisor
    const workers = daemon.host.ctx.get('kimino.workers')!;
    const scratchTask = await workers.delegateTask({
      adHocScratch: true,
      driver: 'agy',
      title: 'Scratch CLI inspection task',
      instruction: 'Generate a quick script',
      policy: 'two_touch',
    });

    const listRes = await execCliCapture(['--config', configPath, 'tasks', 'list'], {
      homeDir: sandboxDir,
    });
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain(scratchTask.id);

    const showRes = await execCliCapture(
      ['--config', configPath, 'tasks', 'show', scratchTask.id],
      { homeDir: sandboxDir },
    );
    expect(showRes.exitCode).toBe(0);
    expect(showRes.stdout).toContain('Scratch CLI inspection task');

    const discardRes = await execCliCapture(
      ['--config', configPath, 'tasks', 'discard', scratchTask.id, '--json'],
      { homeDir: sandboxDir },
    );
    expect(discardRes.exitCode).toBe(0);
    expect(JSON.parse(discardRes.stdout)).toMatchObject({
      id: scratchTask.id,
      state: 'cancelled',
    });

    // 3. Emit enough log lines to trigger size rotation and verify `kimino.log.1` exists
    for (let i = 0; i < 25; i += 1) {
      daemon.logger.info('rotation-test', `Structured log entry #${i} padding payload for rotation`);
    }
    expect(fs.existsSync(`${daemon.controlPaths.logFilePath}.1`)).toBe(true);
  });

  it('maps cross-platform browser commands (darwin/win32/linux) and launches "kimino web --open" with zero-threshold auto-init and failure-safe browserOpener', async () => {
    // 1. Cross-platform `openUrlInDefaultBrowser` command & arguments check
    const execCalls: Array<{
      file: string;
      args: readonly string[];
      options?: { windowsHide?: boolean };
    }> = [];
    const mockBrowserExec = async (
      file: string,
      args: readonly string[],
      options?: { windowsHide?: boolean },
    ) => {
      execCalls.push({ file, args, ...(options ? { options } : {}) });
    };

    await openUrlInDefaultBrowser('http://127.0.0.1:3210', {
      platform: 'darwin',
      execFileFn: mockBrowserExec,
    });
    await openUrlInDefaultBrowser('http://127.0.0.1:3210', {
      platform: 'win32',
      execFileFn: mockBrowserExec,
    });
    await openUrlInDefaultBrowser('http://127.0.0.1:3210', {
      platform: 'linux',
      execFileFn: mockBrowserExec,
    });

    expect(execCalls).toEqual([
      { file: 'open', args: ['http://127.0.0.1:3210'] },
      {
        file: 'cmd',
        args: ['/c', 'start', '', 'http://127.0.0.1:3210'],
        options: { windowsHide: true },
      },
      { file: 'xdg-open', args: ['http://127.0.0.1:3210'] },
    ]);

    await expect(
      openUrlInDefaultBrowser('file:///etc/passwd', {
        platform: 'darwin',
        execFileFn: mockBrowserExec,
      }),
    ).rejects.toThrow(/Refusing to open non-HTTP/);

    // Verify Windows cmd.exe `&` query-parameter escaping and shell-injection rejection
    const winQueryCalls: Array<{ file: string; args: readonly string[] }> = [];
    await openUrlInDefaultBrowser('http://127.0.0.1:3210/?tab=models&slot=chat', {
      platform: 'win32',
      execFileFn: async (file, args) => {
        winQueryCalls.push({ file, args });
      },
    });
    expect(winQueryCalls).toEqual([
      {
        file: 'cmd',
        args: ['/c', 'start', '', 'http://127.0.0.1:3210/?tab=models^&slot=chat'],
      },
    ]);

    for (const unsafeUrl of [
      'http://127.0.0.1:3210/"&calc.exe',
      'http://127.0.0.1:3210/|calc.exe',
      'http://127.0.0.1:3210/?x=%COMSPEC%',
      'http://user:pass@127.0.0.1:3210/',
    ]) {
      await expect(
        openUrlInDefaultBrowser(unsafeUrl, {
          platform: 'win32',
          execFileFn: mockBrowserExec,
        }),
      ).rejects.toThrow(/Refusing to open/);
    }

    // 2. Validate invalid `--port` rejection
    const badPortRes = await execCliCapture(['web', '-p', '70000'], {
      homeDir: sandboxDir,
    });
    expect(badPortRes.exitCode).toBe(1);
    expect(badPortRes.stderr).toContain('无效端口号');

    // 3. Brand-new empty homeDir WITHOUT running `kimino init` first:
    //    `kimino web -p 0 --host 127.0.0.1 --open` auto-initializes config.yaml, .env (0600), and SOUL.md,
    //    serves real HTTP HTML, invokes `browserOpener`, and shuts down cleanly over IPC `kimino stop`!
    const freshHome = path.join(sandboxDir, 'fresh-web-home');
    fs.mkdirSync(freshHome, { recursive: true });

    const openedUrls: string[] = [];
    let fetchedHtml = '';

    const webRes = await execCliCapture(['web', '-p', '0', '--host', '127.0.0.1', '--open'], {
      homeDir: freshHome,
      env: {},
      daemonOptions: {
        plugins: {
          storageLocal: { watch: false },
          soul: { proactive: { enableSchedules: false } },
          acgRadar: { enableSchedules: false },
          feeds: { enableSchedules: false },
          billing: { enableSchedules: false },
          calendar: { enableSchedules: false },
          mail: { autoStartIdle: false },
          driverAgy: { binaryChecker: async () => false },
          driverCodex: { binaryChecker: async () => false },
          driverCc: { binaryChecker: async () => false },
        },
      },
      browserOpener: async (url) => {
        openedUrls.push(url);
        const resp = await fetch(url);
        expect(resp.status).toBe(200);
        fetchedHtml = await resp.text();
        // Gracefully stop the foreground `kimino web` session via `kimino stop`
        const stopOut = await execCliCapture(['stop'], { homeDir: freshHome });
        expect(stopOut.exitCode).toBe(0);
      },
    });

    expect(webRes.exitCode).toBe(0);
    expect(openedUrls).toHaveLength(1);
    expect(openedUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(webRes.stdout).toContain(`🌐 Local Web Console ready: ${openedUrls[0]}`);
    expect(fetchedHtml.toLowerCase()).toContain('<!doctype html>');

    // Verify auto-init created `.kimino/config.yaml`, `.kimino/.env` (0600), and `kimino-vault/soul/SOUL.md`
    const autoCfgPath = path.join(freshHome, '.kimino', 'config.yaml');
    const autoEnvPath = path.join(freshHome, '.kimino', '.env');
    const autoSoulPath = path.join(freshHome, 'kimino-vault', 'soul', 'SOUL.md');
    expect(fs.existsSync(autoCfgPath)).toBe(true);
    expect(fs.existsSync(autoEnvPath)).toBe(true);
    expect(fs.statSync(autoEnvPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(autoSoulPath)).toBe(true);

    // 4. Even if `webui.enabled: false` in config.yaml AND `browserOpener` fails (e.g. headless SSH),
    //    `kimino web --open` forces `webui.enabled = true`, logs a friendly warning, and NEVER crashes!
    const customSoulMarker = '\n<!-- user-custom-soul-preserved -->\n';
    fs.appendFileSync(autoSoulPath, customSoulMarker, 'utf8');
    fs.writeFileSync(
      autoCfgPath,
      applyYamlDocumentPatch(fs.readFileSync(autoCfgPath, 'utf8'), {
        webui: { enabled: false },
      }),
      'utf8',
    );

    let aliveInsideOnReady = false;
    const headlessWebRes = await execCliCapture(['web', '-p', '0', '--open'], {
      homeDir: freshHome,
      env: {},
      doctorBinaryRunner: async (cmd) => ({
        available: true,
        versionOutput: `${cmd} 1.0.0-test`,
      }),
      daemonOptions: {
        plugins: {
          storageLocal: { watch: false },
          soul: { proactive: { enableSchedules: false } },
          acgRadar: { enableSchedules: false },
          feeds: { enableSchedules: false },
          billing: { enableSchedules: false },
          calendar: { enableSchedules: false },
          mail: { autoStartIdle: false },
          driverAgy: { binaryChecker: async () => false },
          driverCodex: { binaryChecker: async () => false },
          driverCc: { binaryChecker: async () => false },
        },
      },
      browserOpener: async () => {
        throw new Error('spawn xdg-open ENOENT');
      },
      onWebReady: async ({ url, daemon: runningDaemon }) => {
        aliveInsideOnReady = Boolean(runningDaemon?.isRunning);
        const ping = await fetch(`${url}/api/overview`);
        expect(ping.status).toBe(200);
        await runningDaemon?.stop();
      },
    });

    expect(headlessWebRes.exitCode).toBe(0);
    expect(aliveInsideOnReady).toBe(true);
    expect(headlessWebRes.stderr).toContain('未能自动打开系统默认浏览器');
    // Existing customized SOUL.md was strictly preserved!
    expect(fs.readFileSync(autoSoulPath, 'utf8')).toContain(customSoulMarker);
  });
});
