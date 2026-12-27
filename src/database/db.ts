import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Opens and initializes the SQLite database with WAL mode and schema migrations.
 * Uses Node.js built-in node:sqlite (DatabaseSync).
 */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      model_id TEXT NOT NULL,
      language TEXT NOT NULL,
      emotion TEXT NOT NULL,
      output_format TEXT NOT NULL,
      text_length INTEGER NOT NULL,
      status TEXT NOT NULL,
      audio_file_ref TEXT,
      duration_seconds REAL,
      error_category TEXT,
      error_message TEXT,
      retry_history TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_idempotency ON jobs (idempotency_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status);

    CREATE TABLE IF NOT EXISTS provider_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      timestamp_ms INTEGER NOT NULL,
      utc_date TEXT NOT NULL,
      outcome TEXT NOT NULL,
      http_status INTEGER,
      error_category TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_provider_requests_date ON provider_requests (utc_date);
    CREATE INDEX IF NOT EXISTS idx_provider_requests_ts ON provider_requests (timestamp_ms);
  `);

  return db;
}
