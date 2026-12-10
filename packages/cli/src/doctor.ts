import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SOUL_EMOTION_TAGS,
  loadKiminoConfig,
  type KiminoConfig,
  type LoadKiminoConfigOptions,
} from '@kimino/core';
import {
  SqliteStore,
  float32ToVecBuffer,
  resolveDefaultSoulTemplatesDir,
  toVecRowId,
} from '@kimino/storage-local';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  category: 'runtime' | 'binary' | 'sqlite' | 'soul' | 'assets';
  label: string;
  required: boolean;
  status: DoctorCheckStatus;
  detail: string;
  metadata?: Record<string, unknown>;
}

export interface KiminoDoctorReport {
  ok: boolean;
  checkedAt: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  soulDisplayName: string;
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
  checks: DoctorCheckItem[];
}

export type BinaryProbeRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ available: boolean; versionOutput?: string; error?: string }>;

export const defaultBinaryProbeRunner: BinaryProbeRunner = (command, args) => {
  if (!command.trim() || /[\x00\r\n&|<>^;`]/.test(command)) {
    return Promise.resolve({
      available: false,
      error: 'Rejected unsafe binary command string',
    });
  }
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        timeout: 3_500,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
          const firstLine = combined.split(/\r?\n/)[0]?.trim() ?? 'available';
          resolve({ available: true, versionOutput: firstLine });
          return;
        }
        const errCode = (error as NodeJS.ErrnoException).code;
        if (errCode === 'ENOENT') {
          resolve({ available: false, error: `${command} not found in PATH` });
          return;
        }
        // Some CLIs exit non-zero on --version if unauthenticated, yet binary exists on disk
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
        const firstLine = combined.split(/\r?\n/)[0]?.trim();
        if (firstLine && errCode !== 'EACCES') {
          resolve({ available: true, versionOutput: firstLine });
          return;
        }
        resolve({ available: false, error: error.message });
      },
    );
  });
};

export interface RunKiminoDoctorOptions {
  config?: KiminoConfig;
  configOptions?: LoadKiminoConfigOptions;
  binaryRunner?: BinaryProbeRunner;
  nodeVersionOverride?: string;
}

function checkNodeVersion(versionStr: string): DoctorCheckItem {
  const clean = versionStr.replace(/^v/i, '');
  const major = Number.parseInt(clean.split('.')[0] ?? '0', 10);
  const pass = Number.isInteger(major) && major >= 24;
  return {
    id: 'node',
    category: 'runtime',
    label: 'Node.js Runtime (>= 24)',
    required: true,
    status: pass ? 'pass' : 'fail',
    detail: pass
      ? `Node.js v${clean} (${process.platform}/${process.arch})`
      : `Node.js v${clean} detected; kimino-agent requires Node >= 24`,
    metadata: {
      version: clean,
      major,
      arch: process.arch,
      platform: process.platform,
    },
  };
}

function checkSqliteCapabilities(): DoctorCheckItem {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'km-doc-sql-'));
  let store: SqliteStore | null = null;

  try {
    const dbPath = path.join(probeDir, 'doctor.db');
    store = new SqliteStore({
      dbPath,
      embeddingDimensions: 4,
    });

    const journalMode = store.journalMode;
    if (journalMode !== 'wal') {
      return {
        id: 'sqlite',
        category: 'sqlite',
        label: 'SQLite WAL + FTS5 + sqlite-vec',
        required: true,
        status: 'fail',
        detail: `Expected WAL journal_mode, got "${journalMode}"`,
      };
    }

    // 1. Verify FTS5 full-text search
    store.db.exec('CREATE VIRTUAL TABLE doctor_fts_probe USING fts5(title, content);');
    store.db
      .prepare(
        "INSERT INTO doctor_fts_probe (title, content) VALUES ('鸣潮前瞻', 'Kimino 安静待命')",
      )
      .run();
    const ftsHit = store.db
      .prepare("SELECT title FROM doctor_fts_probe WHERE doctor_fts_probe MATCH '安静待命'")
      .get() as { title: string } | undefined;
    if (ftsHit?.title !== '鸣潮前瞻') {
      throw new Error('FTS5 MATCH query did not return inserted probe row');
    }

    // 2. Verify sqlite-vec extension & vec0 KNN search
    const vecVersionRow = store.db
      .prepare('SELECT vec_version() AS version')
      .get() as { version: string } | undefined;
    const vecBuf = float32ToVecBuffer(new Float32Array([1, 0, 0, 0]));
    store.db
      .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
      .run(toVecRowId(1), vecBuf);
    const vecHit = store.db
      .prepare(
        'SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = 1',
      )
      .get(vecBuf) as { rowid: number | bigint; distance: number } | undefined;
    if (!vecHit) {
      throw new Error('sqlite-vec KNN MATCH query returned no rows');
    }

    return {
      id: 'sqlite',
      category: 'sqlite',
      label: 'SQLite WAL + FTS5 + sqlite-vec',
      required: true,
      status: 'pass',
      detail: `WAL active, FTS5 verified, sqlite-vec ${vecVersionRow?.version ?? 'loaded'} KNN verified`,
      metadata: {
        journalMode,
        sqliteVecVersion: vecVersionRow?.version ?? 'unknown',
      },
    };
  } catch (error) {
    return {
      id: 'sqlite',
      category: 'sqlite',
      label: 'SQLite WAL + FTS5 + sqlite-vec',
      required: true,
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      store?.close();
    } catch {
      // Ignore
    }
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function checkVaultSoulIntegrity(config: KiminoConfig): DoctorCheckItem {
  const soulPath = path.join(config.paths.vaultDir, 'soul', 'SOUL.md');
  if (fs.existsSync(soulPath)) {
    const content = fs.readFileSync(soulPath, 'utf8').trim();
    if (content.length < 32) {
      return {
        id: 'vault_soul',
        category: 'soul',
        label: 'Vault SOUL.md Integrity & Write-Lock',
        required: true,
        status: 'fail',
        detail: `SOUL.md at ${soulPath} is unexpectedly empty or truncated (${content.length} chars)`,
      };
    }
    return {
      id: 'vault_soul',
      category: 'soul',
      label: 'Vault SOUL.md Integrity & Write-Lock',
      required: false,
      status: config.soul.writeLock ? 'pass' : 'warn',
      detail: `${soulPath} (${Buffer.byteLength(content, 'utf8')} bytes, writeLock=${config.soul.writeLock})`,
      metadata: {
        soulPath,
        writeLock: config.soul.writeLock,
        seeded: true,
      },
    };
  }

  const templateDir = resolveDefaultSoulTemplatesDir();
  const templateSoul = templateDir ? path.join(templateDir, 'SOUL.md') : null;
  if (templateSoul && fs.existsSync(templateSoul)) {
    return {
      id: 'vault_soul',
      category: 'soul',
      label: 'Vault SOUL.md Integrity & Write-Lock',
      required: false,
      status: 'warn',
      detail: `Vault not initialized yet at ${soulPath} (canonical seed ready at ${templateSoul}; run "kimino init")`,
      metadata: {
        soulPath,
        templateSoul,
        writeLock: config.soul.writeLock,
        seeded: false,
      },
    };
  }

  return {
    id: 'vault_soul',
    category: 'soul',
    label: 'Vault SOUL.md Integrity & Write-Lock',
    required: false,
    status: 'warn',
    detail: `Vault not initialized yet at ${soulPath} (run "kimino init")`,
    metadata: {
      soulPath,
      seeded: false,
    },
  };
}

function checkSoulDualFormAssets(config: KiminoConfig): DoctorCheckItem[] {
  const portraitDir = config.soul.assets.portraitDir;
  const pixelDir = config.soul.assets.pixelAvatarDir;
  const displayName = config.soul.displayName?.trim() || 'Kimino';

  const portraitDirExists = fs.existsSync(portraitDir);
  let foundStickers = 0;
  if (portraitDirExists) {
    for (const tag of SOUL_EMOTION_TAGS) {
      const fileName = config.soul.assets.stickers[tag];
      if (fileName && fs.existsSync(path.resolve(portraitDir, fileName))) {
        foundStickers += 1;
      }
    }
  }

  const pixelDirExists = fs.existsSync(pixelDir);

  return [
    {
      id: 'assets_portrait',
      category: 'assets',
      label: `${displayName} Portrait Stickers (portraitDir)`,
      required: false,
      status: portraitDirExists && foundStickers > 0 ? 'pass' : 'warn',
      detail: portraitDirExists
        ? `${portraitDir} (${foundStickers}/${SOUL_EMOTION_TAGS.length} sticker files found)`
        : `Configured at ${portraitDir} (directory not present yet; text/card replies remain fully functional)`,
      metadata: {
        portraitDir,
        exists: portraitDirExists,
        foundStickers,
        totalEmotionTags: SOUL_EMOTION_TAGS.length,
      },
    },
    {
      id: 'assets_pixel_avatar',
      category: 'assets',
      label: `${displayName} Pixel Avatar Assets (pixelAvatarDir)`,
      required: false,
      status: pixelDirExists ? 'pass' : 'warn',
      detail: pixelDirExists
        ? `${pixelDir} (directory present; CLI & WebUI pixel avatar active)`
        : `Configured at ${pixelDir} (CLI/IM/WebUI pixel state badges active; custom sprite pack optional)`,
      metadata: {
        pixelAvatarDir: pixelDir,
        exists: pixelDirExists,
      },
    },
  ];
}

/**
 * Runs real host environment diagnostics (`Node >= 24`, external CLI binaries,
 * SQLite WAL + `FTS5` + `sqlite-vec`, Vault `SOUL.md`, and Dual-Form Avatar asset paths).
 */
export async function runKiminoDoctor(
  options: RunKiminoDoctorOptions = {},
): Promise<KiminoDoctorReport> {
  const config =
    options.config ??
    loadKiminoConfig({
      allowMissingConfigFile: true,
      ...options.configOptions,
    });
  const runner = options.binaryRunner ?? defaultBinaryProbeRunner;

  const binarySpecs: Array<{
    id: string;
    command: string;
    args: readonly string[];
    label: string;
    required: boolean;
    purpose: string;
  }> = [
    {
      id: 'git',
      command: 'git',
      args: ['--version'],
      label: 'Git CLI (worktree isolation)',
      required: true,
      purpose: 'Required for WorkerSupervisor git worktree isolation',
    },
    {
      id: 'ffmpeg',
      command: config.speech.ffmpegBin || 'ffmpeg',
      args: ['-version'],
      label: 'FFmpeg (voice note transcoding)',
      required: false,
      purpose: 'Used by SpeechService for IM audio transcoding',
    },
    {
      id: 'agy',
      command: config.workers.drivers.agy.command || 'agy',
      args: ['--version'],
      label: 'Antigravity CLI (agy worker driver)',
      required: false,
      purpose: 'External heavy coding worker (agy)',
    },
    {
      id: 'codex',
      command: config.workers.drivers.codex.command || 'codex',
      args: ['--version'],
      label: 'OpenAI Codex CLI (codex worker driver)',
      required: false,
      purpose: 'External heavy coding worker (codex)',
    },
    {
      id: 'claude',
      command: config.workers.drivers.cc.command || 'claude',
      args: ['--version'],
      label: 'Claude Code CLI (cc worker driver)',
      required: false,
      purpose: 'External heavy coding worker (cc)',
    },
    {
      id: 'docker',
      command: 'docker',
      args: ['--version'],
      label: 'Docker (optional local RSSHub container)',
      required: false,
      purpose: 'Optional local private RSSHub container for ACG feeds',
    },
  ];

  const binaryChecks = await Promise.all(
    binarySpecs.map(async (spec): Promise<DoctorCheckItem> => {
      const probe = await runner(spec.command, spec.args);
      if (probe.available) {
        return {
          id: `bin_${spec.id}`,
          category: 'binary',
          label: spec.label,
          required: spec.required,
          status: 'pass',
          detail: probe.versionOutput ?? `${spec.command} available`,
          metadata: { command: spec.command, available: true },
        };
      }
      return {
        id: `bin_${spec.id}`,
        category: 'binary',
        label: spec.label,
        required: spec.required,
        status: spec.required ? 'fail' : 'warn',
        detail: `${spec.command} not detected (${spec.purpose})`,
        metadata: { command: spec.command, available: false },
      };
    }),
  );

  const checks: DoctorCheckItem[] = [
    checkNodeVersion(options.nodeVersionOverride ?? process.versions.node),
    checkSqliteCapabilities(),
    ...binaryChecks,
    checkVaultSoulIntegrity(config),
    ...checkSoulDualFormAssets(config),
  ];

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: options.nodeVersionOverride ?? process.versions.node,
    soulDisplayName: config.soul.displayName?.trim() || 'Kimino',
    summary,
    checks,
  };
}

export function renderKiminoDoctorText(report: KiminoDoctorReport): string {
  const displayName = report.soulDisplayName?.trim() || 'Kimino';
  const lines: string[] = [
    '======================================================================',
    `  🩺 kimino doctor — 本机运行环境与 ${displayName} 灵魂资产诊断报告`,
    '======================================================================',
    `平台环境 : ${report.platform}/${report.arch} | Node v${report.nodeVersion} | ${report.checkedAt}`,
    `总体结论 : ${report.ok ? '✅ READY (核心依赖全部就绪)' : '❌ FAILED (存在必须修复的核心环境问题)'}`,
    `检查统计 : ${report.summary.pass} 通过 | ${report.summary.warn} 提示 | ${report.summary.fail} 失败`,
    '',
  ];

  for (const item of report.checks) {
    const icon =
      item.status === 'pass' ? '✅' : item.status === 'warn' ? '⚠️ ' : '❌';
    lines.push(`${icon} [${item.status.toUpperCase().padEnd(4, ' ')}] ${item.label}`);
    lines.push(`      ↳ ${item.detail}`);
  }

  return lines.join('\n');
}
