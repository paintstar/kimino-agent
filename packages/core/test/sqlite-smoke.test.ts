import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { describe, expect, it } from 'vitest';

describe('Node 24 + Apple Silicon SQLite Native Smoke Test', () => {
  it('opens WAL SQLite database, executes FTS5 BM25 queries, and runs sqlite-vec KNN search', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimino-sqlite-smoke-'));
    const dbPath = path.join(tmpDir, 'kimino-smoke.db');
    const db = new Database(dbPath);

    try {
      const journalMode = db.pragma('journal_mode = WAL', { simple: true });
      expect(journalMode).toBe('wal');

      sqliteVec.load(db);
      const vecRow = db.prepare('SELECT vec_version() AS version').get() as {
        version: string;
      };
      expect(vecRow.version).toMatch(/^v?\d+\.\d+\.\d+/);

      // 1. Verify FTS5 full-text search
      db.exec(`
        CREATE VIRTUAL TABLE chunks_fts USING fts5(
          chunk_id UNINDEXED,
          title,
          content
        );
      `);

      const insertFts = db.prepare(
        'INSERT INTO chunks_fts(chunk_id, title, content) VALUES (?, ?, ?)',
      );
      insertFts.run('c1', 'SOUL Kimino', 'Customizable local-first AI butler and chief-of-staff');
      insertFts.run('c2', 'ACG Radar', 'Wuthering Waves 300 Astrites livestream redemption code');

      const ftsHits = db
        .prepare(
          "SELECT chunk_id, title FROM chunks_fts WHERE chunks_fts MATCH 'Astrites' ORDER BY rank",
        )
        .all() as Array<{ chunk_id: string; title: string }>;

      expect(ftsHits).toEqual([{ chunk_id: 'c2', title: 'ACG Radar' }]);

      // 2. Verify sqlite-vec virtual table vector similarity search
      db.exec('CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[4])');

      const insertVec = db.prepare(
        'INSERT INTO chunks_vec(rowid, embedding) VALUES (?, ?)',
      );
      insertVec.run(
        BigInt(1),
        Buffer.from(new Float32Array([1.0, 0.0, 0.0, 0.0]).buffer),
      );
      insertVec.run(
        BigInt(2),
        Buffer.from(new Float32Array([0.0, 1.0, 0.0, 0.0]).buffer),
      );

      const queryVector = Buffer.from(new Float32Array([0.05, 0.98, 0.0, 0.0]).buffer);
      const vecHits = db
        .prepare(
          'SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? ORDER BY distance LIMIT 2',
        )
        .all(queryVector) as Array<{ rowid: number | bigint; distance: number }>;

      expect(vecHits).toHaveLength(2);
      expect(Number(vecHits[0]?.rowid)).toBe(2);
      expect(vecHits[0]?.distance).toBeLessThan(vecHits[1]?.distance ?? Infinity);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
