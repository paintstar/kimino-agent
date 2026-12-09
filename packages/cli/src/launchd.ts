import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHomePath, type KiminoConfig } from '@kimino/core';

export const KIMINO_LAUNCHD_LABEL = 'com.kimino.agent' as const;
export const KIMINO_LAUNCHD_PLIST_FILENAME = `${KIMINO_LAUNCHD_LABEL}.plist` as const;

/**
 * Escapes arbitrary string text (including file paths containing spaces, `&`, `<`, `>`, `"`, `'`)
 * for safe inclusion inside an Apple `plist` XML `<string>` element.
 */
export function escapePlistXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Dynamically resolves the compiled `@kimino/cli` entry script (`dist/index.js`)
 * relative to the current module without hardcoding any user or workspace paths.
 */
export function resolveCliEntryPointPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  // If running from `dist/launchd.js`, sibling `dist/index.js` exists;
  // if running from `src/launchd.ts` under vitest/tsx, prefer `../dist/index.js` when built, else `src/index.ts`.
  const siblingJs = path.join(currentDir, 'index.js');
  if (fs.existsSync(siblingJs)) {
    return siblingJs;
  }
  const builtDistJs = path.resolve(currentDir, '..', 'dist', 'index.js');
  if (fs.existsSync(builtDistJs)) {
    return builtDistJs;
  }
  return path.join(currentDir, 'index.ts');
}

export interface GenerateLaunchdPlistInput {
  label?: string;
  nodeExecutablePath?: string;
  cliEntryPath?: string;
  configPath?: string;
  envPath?: string;
  workingDirectory: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  environmentVariables?: Record<string, string>;
  keepAlive?: boolean;
  runAtLoad?: boolean;
  throttleIntervalSeconds?: number;
}

/**
 * Generates a valid macOS `launchd` XML Property List (`plist` 1.0) for `kimino-agent`.
 * Uses `<key>ProgramArguments</key><array>...</array>` so paths containing spaces
 * (such as `/Volumes/External SSD 1TB/...`) are passed directly to `execve`
 * with zero shell word-splitting hazards.
 */
export function generateLaunchdPlist(input: GenerateLaunchdPlistInput): string {
  const label = input.label ?? KIMINO_LAUNCHD_LABEL;
  const nodeBin = path.resolve(input.nodeExecutablePath ?? process.execPath);
  const cliEntry = path.resolve(input.cliEntryPath ?? resolveCliEntryPointPath());
  const workingDir = path.resolve(input.workingDirectory);
  const stdoutLog = path.resolve(input.stdoutLogPath);
  const stderrLog = path.resolve(input.stderrLogPath);

  const programArgs: string[] = [nodeBin, cliEntry];
  if (input.configPath) {
    programArgs.push('--config', path.resolve(input.configPath));
  }
  if (input.envPath) {
    programArgs.push('--env-file', path.resolve(input.envPath));
  }
  programArgs.push('start', '--foreground');

  const defaultPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const envVars: Record<string, string> = {
    PATH: defaultPath,
    NODE_ENV: 'production',
    ...input.environmentVariables,
  };

  const keepAlive = input.keepAlive ?? true;
  const runAtLoad = input.runAtLoad ?? true;
  const throttle = input.throttleIntervalSeconds ?? 10;

  const argsXml = programArgs
    .map((arg) => `      <string>${escapePlistXml(arg)}</string>`)
    .join('\n');

  const envXml = Object.entries(envVars)
    .map(
      ([key, val]) =>
        `      <key>${escapePlistXml(key)}</key>\n      <string>${escapePlistXml(val)}</string>`,
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '  <dict>',
    '    <key>Label</key>',
    `    <string>${escapePlistXml(label)}</string>`,
    '    <key>ProgramArguments</key>',
    '    <array>',
    argsXml,
    '    </array>',
    '    <key>WorkingDirectory</key>',
    `    <string>${escapePlistXml(workingDir)}</string>`,
    '    <key>RunAtLoad</key>',
    `    <${runAtLoad ? 'true' : 'false'}/>`,
    '    <key>KeepAlive</key>',
    `    <${keepAlive ? 'true' : 'false'}/>`,
    '    <key>ThrottleInterval</key>',
    `    <integer>${Math.max(1, Math.floor(throttle))}</integer>`,
    '    <key>StandardOutPath</key>',
    `    <string>${escapePlistXml(stdoutLog)}</string>`,
    '    <key>StandardErrorPath</key>',
    `    <string>${escapePlistXml(stderrLog)}</string>`,
    '    <key>EnvironmentVariables</key>',
    '    <dict>',
    envXml,
    '    </dict>',
    '  </dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface LaunchctlExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type LaunchctlRunner = (args: readonly string[]) => Promise<LaunchctlExecResult>;

export const defaultLaunchctlRunner: LaunchctlRunner = (args) => {
  return new Promise<LaunchctlExecResult>((resolve) => {
    execFile(
      'launchctl',
      [...args],
      { timeout: 10_000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        const exitCode = typeof rawCode === 'number' ? rawCode : 1;
        resolve({
          exitCode,
          stdout: stdout ?? '',
          stderr: stderr || error.message,
        });
      },
    );
  });
};

export interface LaunchdServiceManagerOptions {
  config: KiminoConfig;
  homeDir?: string;
  /** Custom LaunchAgents directory (defaults to `~/Library/LaunchAgents`; injectable in tests so host `~/Library/LaunchAgents` is never touched). */
  launchAgentsDir?: string;
  /** Custom `launchctl` executor (injectable in tests). */
  launchctlRunner?: LaunchctlRunner;
  /** Custom UID supplier (defaults to `process.getuid?.() ?? 501`). */
  uid?: number;
  label?: string;
  nodeExecutablePath?: string;
  cliEntryPath?: string;
  configPath?: string;
  envPath?: string;
}

export interface LaunchdOperationResult {
  action: 'install' | 'uninstall' | 'restart' | 'status';
  dryRun: boolean;
  label: string;
  plistPath: string;
  plistXml?: string;
  installed: boolean;
  loaded: boolean;
  pid?: number | null;
  executedCommands: string[][];
  message: string;
}

/**
 * Manages macOS `launchd` user agent lifecycle (`install`, `uninstall`, `restart`, `status`)
 * with 100% injectable paths and `launchctl` runner for safe hermetic testing.
 */
export class LaunchdServiceManager {
  readonly label: string;
  readonly launchAgentsDir: string;
  readonly plistPath: string;
  readonly domainTarget: string;
  readonly serviceTarget: string;

  private readonly options: LaunchdServiceManagerOptions;
  private readonly runner: LaunchctlRunner;
  private readonly runtimeDir: string;

  constructor(options: LaunchdServiceManagerOptions) {
    this.options = options;
    const homeDir = options.homeDir ?? os.homedir();
    this.label = options.label ?? KIMINO_LAUNCHD_LABEL;
    this.launchAgentsDir = path.resolve(
      options.launchAgentsDir
        ? expandHomePath(options.launchAgentsDir, homeDir)
        : path.join(homeDir, 'Library', 'LaunchAgents'),
    );
    this.plistPath = path.join(this.launchAgentsDir, `${this.label}.plist`);
    this.runtimeDir = path.resolve(expandHomePath(options.config.paths.runtimeDir, homeDir));

    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
    this.domainTarget = `gui/${uid}`;
    this.serviceTarget = `${this.domainTarget}/${this.label}`;
    this.runner = options.launchctlRunner ?? defaultLaunchctlRunner;
  }

  buildPlistXml(): string {
    const logDir = path.join(this.runtimeDir, 'logs');
    return generateLaunchdPlist({
      label: this.label,
      ...(this.options.nodeExecutablePath
        ? { nodeExecutablePath: this.options.nodeExecutablePath }
        : {}),
      ...(this.options.cliEntryPath ? { cliEntryPath: this.options.cliEntryPath } : {}),
      ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
      ...(this.options.envPath ? { envPath: this.options.envPath } : {}),
      workingDirectory: this.runtimeDir,
      stdoutLogPath: path.join(logDir, 'launchd.stdout.log'),
      stderrLogPath: path.join(logDir, 'launchd.stderr.log'),
    });
  }

  async install(options: { dryRun?: boolean } = {}): Promise<LaunchdOperationResult> {
    const dryRun = options.dryRun ?? false;
    const plistXml = this.buildPlistXml();
    const executedCommands: string[][] = [];

    if (dryRun) {
      return {
        action: 'install',
        dryRun: true,
        label: this.label,
        plistPath: this.plistPath,
        plistXml,
        installed: fs.existsSync(this.plistPath),
        loaded: false,
        executedCommands,
        message: `[dry-run] Generated ${this.plistPath} without modifying disk or launchctl`,
      };
    }

    fs.mkdirSync(this.launchAgentsDir, { recursive: true });
    fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.runtimeDir, 'logs'), { recursive: true });

    const tmpPlist = `${this.plistPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPlist, plistXml, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPlist, this.plistPath);

    // Unload stale registration if any before bootstrapping fresh plist
    const bootoutCmd = ['bootout', this.domainTarget, this.plistPath];
    executedCommands.push(bootoutCmd);
    await this.runner(bootoutCmd);

    const bootstrapCmd = ['bootstrap', this.domainTarget, this.plistPath];
    executedCommands.push(bootstrapCmd);
    const bootRes = await this.runner(bootstrapCmd);

    if (bootRes.exitCode !== 0) {
      // Fallback for non-GUI ssh sessions where `gui/<uid>` domain may require legacy `load -w`
      const loadFallbackCmd = ['load', '-w', this.plistPath];
      executedCommands.push(loadFallbackCmd);
      const fallbackRes = await this.runner(loadFallbackCmd);
      if (fallbackRes.exitCode !== 0) {
        throw new Error(
          `launchctl bootstrap failed: ${bootRes.stderr.trim() || fallbackRes.stderr.trim()}`,
        );
      }
    }

    return {
      action: 'install',
      dryRun: false,
      label: this.label,
      plistPath: this.plistPath,
      plistXml,
      installed: true,
      loaded: true,
      executedCommands,
      message: `Installed and bootstrapped ${this.label} at ${this.plistPath}`,
    };
  }

  async uninstall(options: { dryRun?: boolean } = {}): Promise<LaunchdOperationResult> {
    const dryRun = options.dryRun ?? false;
    const executedCommands: string[][] = [];
    const existed = fs.existsSync(this.plistPath);

    if (dryRun) {
      return {
        action: 'uninstall',
        dryRun: true,
        label: this.label,
        plistPath: this.plistPath,
        installed: existed,
        loaded: false,
        executedCommands,
        message: `[dry-run] Would unload ${this.serviceTarget} and delete ${this.plistPath}`,
      };
    }

    const bootoutCmd = existed
      ? ['bootout', this.domainTarget, this.plistPath]
      : ['bootout', this.serviceTarget];
    executedCommands.push(bootoutCmd);
    await this.runner(bootoutCmd);

    if (fs.existsSync(this.plistPath)) {
      fs.rmSync(this.plistPath, { force: true });
    }

    return {
      action: 'uninstall',
      dryRun: false,
      label: this.label,
      plistPath: this.plistPath,
      installed: false,
      loaded: false,
      executedCommands,
      message: `Uninstalled ${this.label} and removed ${this.plistPath}`,
    };
  }

  async restart(options: { dryRun?: boolean } = {}): Promise<LaunchdOperationResult> {
    const dryRun = options.dryRun ?? false;
    const executedCommands: string[][] = [];
    const installed = fs.existsSync(this.plistPath);

    if (dryRun) {
      return {
        action: 'restart',
        dryRun: true,
        label: this.label,
        plistPath: this.plistPath,
        installed,
        loaded: installed,
        executedCommands,
        message: `[dry-run] Would kickstart -k ${this.serviceTarget}`,
      };
    }

    if (!installed) {
      throw new Error(
        `Launchd plist is not installed at ${this.plistPath}; run "kimino service install" first`,
      );
    }

    const kickstartCmd = ['kickstart', '-k', this.serviceTarget];
    executedCommands.push(kickstartCmd);
    const kickRes = await this.runner(kickstartCmd);

    if (kickRes.exitCode !== 0) {
      const bootstrapCmd = ['bootstrap', this.domainTarget, this.plistPath];
      executedCommands.push(bootstrapCmd);
      const bootRes = await this.runner(bootstrapCmd);
      if (bootRes.exitCode !== 0) {
        throw new Error(
          `Failed to restart ${this.label}: ${kickRes.stderr.trim() || bootRes.stderr.trim()}`,
        );
      }
    }

    return {
      action: 'restart',
      dryRun: false,
      label: this.label,
      plistPath: this.plistPath,
      installed: true,
      loaded: true,
      executedCommands,
      message: `Restarted ${this.label} (${this.serviceTarget})`,
    };
  }

  async status(options: { dryRun?: boolean } = {}): Promise<LaunchdOperationResult> {
    const dryRun = options.dryRun ?? false;
    const installed = fs.existsSync(this.plistPath);
    const executedCommands: string[][] = [];

    if (dryRun) {
      return {
        action: 'status',
        dryRun: true,
        label: this.label,
        plistPath: this.plistPath,
        installed,
        loaded: false,
        pid: null,
        executedCommands,
        message: `[dry-run] Plist installed=${installed} at ${this.plistPath}`,
      };
    }

    const printCmd = ['print', this.serviceTarget];
    executedCommands.push(printCmd);
    const printRes = await this.runner(printCmd);
    const loaded = printRes.exitCode === 0;

    let pid: number | null = null;
    if (loaded) {
      const pidMatch = printRes.stdout.match(/\bpid\s*=\s*(\d+)/i);
      if (pidMatch?.[1]) {
        pid = Number.parseInt(pidMatch[1], 10);
      }
    }

    return {
      action: 'status',
      dryRun: false,
      label: this.label,
      plistPath: this.plistPath,
      installed,
      loaded,
      pid,
      executedCommands,
      message: loaded
        ? `${this.label} is loaded${pid ? ` (PID ${pid})` : ''} — plist: ${this.plistPath}`
        : installed
          ? `${this.label} plist exists (${this.plistPath}) but is not currently loaded`
          : `${this.label} is not installed`,
    };
  }
}
