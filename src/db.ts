import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Status = 'scheduled' | 'recording' | 'finishing' | 'done' | 'partial' | 'failed' | 'cancelled';

/** All times are Unix milliseconds. */
export interface Recording {
  id: number;
  channel_id: string;
  channel_name: string;
  title: string;
  subtitle: string;
  description: string;
  image: string;
  start: number;
  stop: number;
  rec_from: number;
  rec_to: number;
  status: Status;
  file: string | null;
  size: number;
  error: string | null;
  rule_id: number | null;
}

export interface Rule { id: number; title: string; channel_id: string }

export function openDatabase(dataDir: string): DatabaseSync {
  let path = dataDir;
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    path = join(dataDir, 'videorekorder.db');
  }
  const db = new DatabaseSync(path);
  // SQLite only folds ASCII by itself; titles have umlauts.
  db.function('fold', { deterministic: true }, (text) => String(text ?? '').toLowerCase());
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS epg_channels (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS programmes (
      epg_id TEXT NOT NULL, start INTEGER NOT NULL, stop INTEGER NOT NULL, title TEXT NOT NULL,
      subtitle TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL,
      episode TEXT NOT NULL, image TEXT NOT NULL,
      PRIMARY KEY (epg_id, start)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, channel_id TEXT NOT NULL, UNIQUE (title, channel_id)
    );
    CREATE TABLE IF NOT EXISTS recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, channel_name TEXT NOT NULL,
      title TEXT NOT NULL, subtitle TEXT NOT NULL, description TEXT NOT NULL, image TEXT NOT NULL,
      start INTEGER NOT NULL, stop INTEGER NOT NULL, rec_from INTEGER NOT NULL, rec_to INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled', file TEXT, size INTEGER NOT NULL DEFAULT 0,
      error TEXT, rule_id INTEGER, UNIQUE (channel_id, start)
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  return db;
}

export function transaction(db: DatabaseSync, work: () => void): void {
  db.exec('BEGIN');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
