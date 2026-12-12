import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Holds an exclusive SQLite transaction for the full service lifetime. */
export function acquireServiceOwnership(dataDir: string): DatabaseSync | null {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'service-lock.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 150');
    db.exec('CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL)');
    db.prepare('INSERT INTO owner(id,pid) VALUES (1,?) ON CONFLICT(id) DO NOTHING').run(process.pid);
    db.exec('BEGIN EXCLUSIVE');
    db.prepare('UPDATE owner SET pid=? WHERE id=1').run(process.pid);
    return db;
  } catch (error: any) {
    try { db.exec('ROLLBACK'); } catch { /* transaction was not acquired */ }
    db.close();
    if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED'
      || error?.errcode === 5 || error?.errcode === 6) return null;
    throw error;
  }
}

export function releaseServiceOwnership(db: DatabaseSync) {
  try { db.exec('ROLLBACK'); } catch { /* the transaction may not have started */ }
  try { db.close(); } catch { /* process exit releases the lock as a final fallback */ }
}
