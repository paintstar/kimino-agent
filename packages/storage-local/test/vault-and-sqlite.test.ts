import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalDatabase,
  SOUL_SEED_FILES,
  SqliteStore,
  VAULT_SUBDIRS,
  float32ToVecBuffer,
  initializeVault,
  toVecRowId,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Vault & Customizable Soul Seed Initializer + SQLite Engine', () => {
  it('initializes Vault + runtime directories and seeds default soul files without ever overwriting existing files', () => {
    const root = createTempDir('kimino-vault-init-');
    const vaultDir = path.join(root, 'vault');
    const runtimeDir = path.join(root, 'runtime');

    const firstInit = initializeVault({
      vaultDir,
      runtimePaths: {
        runtimeDir,
        dbPath: path.join(runtimeDir, 'kimino.db'),
        sessionsDir: path.join(runtimeDir, 'sessions'),
        scratchDir: path.join(runtimeDir, 'scratch'),
        worktreesDir: path.join(runtimeDir, 'worktrees'),
        modelsDir: path.join(runtimeDir, 'models'),
      },
    });

    for (const sub of VAULT_SUBDIRS) {
      expect(fs.existsSync(path.join(vaultDir, sub))).toBe(true);
    }
    for (const rtSub of ['sessions', 'scratch', 'worktrees', 'models']) {
      expect(fs.existsSync(path.join(runtimeDir, rtSub))).toBe(true);
    }

    expect(firstInit.seededSoulFiles).toEqual([...SOUL_SEED_FILES]);
    expect(firstInit.skippedExistingSoulFiles).toEqual([]);

    const soulPath = path.join(vaultDir, 'soul', 'SOUL.md');
    const relPath = path.join(vaultDir, 'soul', 'RELATIONSHIP.md');
    const userPath = path.join(vaultDir, 'soul', 'USER.md');

    const seededSoulContent = fs.readFileSync(soulPath, 'utf8');
    expect(seededSoulContent).toContain('Kimino');
    expect(seededSoulContent).toContain('Dual-Form Avatar Expressions');

    // Simulate protected SOUL.md and user-customized USER.md / RELATIONSHIP.md
    const lockedSoulCustom = `${seededSoulContent}\n<!-- LOCKED_MARKER_DO_NOT_OVERWRITE -->\n`;
    const customUserContent = '# USER.md\n- 自定义偏好：最爱手冲咖啡\n';
    fs.writeFileSync(soulPath, lockedSoulCustom, 'utf8');
    fs.writeFileSync(userPath, customUserContent, 'utf8');

    const secondInit = initializeVault({ vaultDir });
    expect(secondInit.seededSoulFiles).toEqual([]);
    expect(secondInit.skippedExistingSoulFiles).toEqual([...SOUL_SEED_FILES]);

    // Verify 100% byte-for-byte preservation (SOUL.md write lock respected)
    expect(fs.readFileSync(soulPath, 'utf8')).toBe(lockedSoulCustom);
    expect(fs.readFileSync(userPath, 'utf8')).toBe(customUserContent);
    expect(fs.existsSync(relPath)).toBe(true);
  });

  it('opens WAL SQLite database, loads sqlite-vec, creates all core PIM/Worker tables, and rebuilds chunks_vec on dimension change', () => {
    const root = createTempDir('kimino-sqlite-engine-');
    const dbPath = path.join(root, 'db', 'kimino.db');

    expect(LocalDatabase).toBe(SqliteStore);

    const store = new SqliteStore({
      dbPath,
      embeddingDimensions: 4,
    });

    try {
      expect(store.isOpen).toBe(true);
      expect(store.journalMode).toBe('wal');
      expect(store.foreignKeysEnabled).toBe(true);
      expect(store.sqliteVecVersion).toMatch(/^v?\d+\.\d+\.\d+/);
      expect(store.embeddingDimensions).toBe(4);

      const tables = store.listTables();
      for (const expectedTable of [
        'storage_meta',
        'vault_documents',
        'chunks',
        'chunks_fts',
        'chunks_vec',
        'tasks',
        'mail_messages',
        'calendar_events',
        'acg_events',
        'billing_subscriptions',
        'worker_tasks',
        'approval_tickets',
      ]) {
        expect(tables).toContain(expectedTable);
      }

      // Insert a 4-dim vector using BigInt rowid
      store.db
        .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
        .run(toVecRowId(1), float32ToVecBuffer(new Float32Array([1, 0, 0, 0])));

      // Calling ensureVectorDimensions with same dimension (4) is an idempotent no-op
      expect(store.ensureVectorDimensions(4)).toBe(false);
      const countBefore = store.db
        .prepare('SELECT COUNT(*) AS n FROM chunks_vec')
        .get() as { n: number };
      expect(countBefore.n).toBe(1);

      // Changing dimension to 8 automatically rebuilds chunks_vec for 8-dim float vectors
      expect(store.ensureVectorDimensions(8)).toBe(true);
      expect(store.embeddingDimensions).toBe(8);

      const eightDimVec = new Float32Array([0, 0, 1, 0, 0, 0, 0, 0]);
      store.db
        .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
        .run(toVecRowId(42), float32ToVecBuffer(eightDimVec));

      const knnHits = store.db
        .prepare(
          'SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = 1 ORDER BY distance',
        )
        .all(float32ToVecBuffer(eightDimVec)) as Array<{ rowid: number | bigint; distance: number }>;

      expect(knnHits).toHaveLength(1);
      expect(Number(knnHits[0]?.rowid)).toBe(42);
      expect(knnHits[0]?.distance).toBeCloseTo(0, 5);
    } finally {
      store.close();
      expect(store.isOpen).toBe(false);
    }
  });

  it('opens in readonly probe mode without running DDL, write PRAGMAs, or dropping chunks_vec when configured embeddingDimensions differs (P2-3)', () => {
    const root = createTempDir('kimino-sqlite-readonly-');
    const missingDir = path.join(root, 'never-created-dir');
    const missingDbPath = path.join(missingDir, 'missing.db');

    // Probing a non-existent DB in readonly mode fails cleanly without creating parent directories or files
    expect(() => new SqliteStore({ dbPath: missingDbPath, readonly: true })).toThrow();
    expect(fs.existsSync(missingDir)).toBe(false);

    const dbPath = path.join(root, 'existing', 'kimino.db');
    const rwStore = new SqliteStore({
      dbPath,
      embeddingDimensions: 4,
    });
    rwStore.db
      .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
      .run(toVecRowId(7), float32ToVecBuffer(new Float32Array([0, 1, 0, 0])));
    rwStore.close();

    // Open with readonly: true AND a different embeddingDimensions (1024 vs 4) -> MUST NOT drop chunks_vec!
    const roStore = new SqliteStore({
      dbPath,
      embeddingDimensions: 1024,
      readonly: true,
    });

    try {
      expect(roStore.isReadonly).toBe(true);
      expect(roStore.listTables()).toContain('chunks_vec');
      expect(roStore.embeddingDimensions).toBe(4);
      expect(roStore.ensureVectorDimensions(1024)).toBe(false);

      const vecCount = roStore.db
        .prepare('SELECT COUNT(*) AS n FROM chunks_vec')
        .get() as { n: number };
      expect(vecCount.n).toBe(1);

      const masterSql = roStore.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_vec'")
        .get() as { sql: string };
      expect(masterSql.sql).toContain('float[4]');

      // Writes are physically rejected by SQLite readonly connection
      expect(() => roStore.setMeta('probe_write', 'forbidden')).toThrow();
    } finally {
      roStore.close();
    }
  });
});
