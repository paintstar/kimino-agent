import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KiminoConfig } from '@kimino/core';

export const VAULT_SUBDIRS = ['soul', 'daily', 'inbox', 'knowledge', 'views'] as const;
export type VaultSubdir = (typeof VAULT_SUBDIRS)[number];

/**
 * Vault subdirectories where Markdown files are the single source of truth
 * and watched incrementally by `chokidar`.
 * NOTE: `views` is intentionally excluded because `views/*.md` are one-way
 * read-only dashboards rendered from SQLite (`AGENTS.md` Section 4).
 */
export const INDEXED_VAULT_SUBDIRS = ['soul', 'daily', 'inbox', 'knowledge'] as const;
export type IndexedVaultSubdir = (typeof INDEXED_VAULT_SUBDIRS)[number];

export const SOUL_SEED_FILES = ['SOUL.md', 'RELATIONSHIP.md', 'USER.md'] as const;
export type SoulSeedFileName = (typeof SOUL_SEED_FILES)[number];

const FALLBACK_SOUL_SEEDS: Record<SoulSeedFileName, string> = {
  'SOUL.md':
    '# SOUL.md — Kimino\n\n> 写入保护说明：本文件由 SoulService 物理锁定为只读。\n',
  'RELATIONSHIP.md': '# RELATIONSHIP.md — 我们的长期默契与共同记忆\n',
  'USER.md': '# USER.md — 关于你的个人档案与偏好配置\n',
};

export interface InitializeVaultOptions {
  /** Target Vault root directory (e.g. `config.paths.vaultDir`). */
  vaultDir: string;
  /** Optional runtime paths configuration (`sessions`, `scratch`, `worktrees`, `models`, etc.). */
  runtimePaths?: Partial<
    Pick<
      KiminoConfig['paths'],
      'runtimeDir' | 'dbPath' | 'sessionsDir' | 'modelsDir' | 'scratchDir' | 'worktreesDir'
    >
  >;
  /** Explicit directory containing `SOUL.md`, `RELATIONSHIP.md`, and `USER.md` seed files. */
  soulTemplatesDir?: string;
}

export interface VaultInitResult {
  vaultDir: string;
  soulTemplatesDir: string | null;
  ensuredDirs: string[];
  seededSoulFiles: SoulSeedFileName[];
  skippedExistingSoulFiles: SoulSeedFileName[];
}

/**
 * Walks upward from `@kimino/storage-local` module location (and fallback `cwd`)
 * to locate the canonical `templates/vault/soul` directory in the repository.
 */
export function resolveDefaultSoulTemplatesDir(): string | null {
  const candidates: string[] = [];
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));

  let cursor = moduleDir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(cursor, 'templates', 'vault', 'soul'));
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  let cwdCursor = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(path.join(cwdCursor, 'templates', 'vault', 'soul'));
    const parent = path.dirname(cwdCursor);
    if (parent === cwdCursor) {
      break;
    }
    cwdCursor = parent;
  }

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'SOUL.md'))) {
      return candidate;
    }
  }

  return null;
}

/**
 * Ensures all Vault directories (`soul/`, `daily/`, `inbox/`, `knowledge/`, `views/`),
 * configured runtime directories (`sessions/`, `scratch/`, `worktrees/`, `models/`),
 * and customizable Vault soul seed files exist.
 *
 * Strictly enforces non-overwrite semantics: existing `SOUL.md`, `RELATIONSHIP.md`,
 * or `USER.md` files are NEVER modified or overwritten.
 */
export function initializeVault(options: InitializeVaultOptions): VaultInitResult {
  const vaultDir = path.resolve(options.vaultDir);
  const ensuredDirsSet = new Set<string>();

  const ensureDir = (dirPath: string): void => {
    const resolved = path.resolve(dirPath);
    fs.mkdirSync(resolved, { recursive: true });
    ensuredDirsSet.add(resolved);
  };

  ensureDir(vaultDir);
  for (const sub of VAULT_SUBDIRS) {
    ensureDir(path.join(vaultDir, sub));
  }

  const runtimePaths = options.runtimePaths;
  if (runtimePaths) {
    if (runtimePaths.runtimeDir) {
      ensureDir(runtimePaths.runtimeDir);
      // Also ensure canonical runtime subdirectories under runtimeDir if individual overrides omitted
      ensureDir(runtimePaths.sessionsDir ?? path.join(runtimePaths.runtimeDir, 'sessions'));
      ensureDir(runtimePaths.scratchDir ?? path.join(runtimePaths.runtimeDir, 'scratch'));
      ensureDir(runtimePaths.worktreesDir ?? path.join(runtimePaths.runtimeDir, 'worktrees'));
      ensureDir(runtimePaths.modelsDir ?? path.join(runtimePaths.runtimeDir, 'models'));
    } else {
      if (runtimePaths.sessionsDir) ensureDir(runtimePaths.sessionsDir);
      if (runtimePaths.scratchDir) ensureDir(runtimePaths.scratchDir);
      if (runtimePaths.worktreesDir) ensureDir(runtimePaths.worktreesDir);
      if (runtimePaths.modelsDir) ensureDir(runtimePaths.modelsDir);
    }

    if (runtimePaths.dbPath && runtimePaths.dbPath !== ':memory:') {
      ensureDir(path.dirname(runtimePaths.dbPath));
    }
  }

  const templatesDir =
    options.soulTemplatesDir !== undefined
      ? path.resolve(options.soulTemplatesDir)
      : resolveDefaultSoulTemplatesDir();

  if (options.soulTemplatesDir !== undefined && !fs.existsSync(templatesDir!)) {
    throw new Error(`Configured soulTemplatesDir does not exist: ${templatesDir}`);
  }

  const soulDir = path.join(vaultDir, 'soul');
  const seededSoulFiles: SoulSeedFileName[] = [];
  const skippedExistingSoulFiles: SoulSeedFileName[] = [];

  for (const fileName of SOUL_SEED_FILES) {
    const targetPath = path.join(soulDir, fileName);
    if (fs.existsSync(targetPath)) {
      skippedExistingSoulFiles.push(fileName);
      continue;
    }

    const templatePath = templatesDir ? path.join(templatesDir, fileName) : null;

    try {
      if (templatePath && fs.existsSync(templatePath)) {
        fs.copyFileSync(templatePath, targetPath, fs.constants.COPYFILE_EXCL);
      } else {
        fs.writeFileSync(targetPath, FALLBACK_SOUL_SEEDS[fileName], {
          encoding: 'utf8',
          flag: 'wx',
        });
      }
      seededSoulFiles.push(fileName);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        skippedExistingSoulFiles.push(fileName);
      } else {
        throw error;
      }
    }
  }

  return {
    vaultDir,
    soulTemplatesDir: templatesDir,
    ensuredDirs: Array.from(ensuredDirsSet),
    seededSoulFiles,
    skippedExistingSoulFiles,
  };
}
