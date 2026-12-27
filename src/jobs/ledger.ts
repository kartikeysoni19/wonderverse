import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ErrorCategory, JobRecord, JobStatus, RetryAttempt } from './types.js';

interface JobRow {
  job_id: string;
  idempotency_key: string;
  model_id: string;
  language: string;
  emotion: string;
  output_format: string;
  text_length: number;
  status: JobStatus;
  audio_file_ref: string | null;
  duration_seconds: number | null;
  error_category: ErrorCategory | null;
  error_message: string | null;
  retry_history: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

/**
 * Computes a deterministic SHA-256 idempotency key without storing the user script.
 */
export function computeIdempotencyKey(params: {
  text: string;
  language: string;
  emotion: string;
  outputFormat: string;
  voice: string;
  modelId: string;
}): string {
  const canonical = JSON.stringify({
    text: params.text.trim(),
    language: params.language,
    emotion: params.emotion,
    outputFormat: params.outputFormat,
    voice: params.voice,
    modelId: params.modelId,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class JobLedger {
  constructor(private readonly db: DatabaseSync) {}

  createJob(params: {
    jobId: string;
    idempotencyKey: string;
    modelId: string;
    language: string;
    emotion: string;
    outputFormat: string;
    textLength: number;
    status: JobStatus;
  }): JobRecord {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO jobs (
        job_id, idempotency_key, model_id, language, emotion, output_format,
        text_length, status, retry_history, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)
    `);
    stmt.run(
      params.jobId,
      params.idempotencyKey,
      params.modelId,
      params.language,
      params.emotion,
      params.outputFormat,
      params.textLength,
      params.status,
      now,
      now,
    );

    const created = this.getJob(params.jobId);
    if (!created) {
      throw new Error('Failed to persist job record.');
    }
    return created;
  }

  getJob(jobId: string): JobRecord | null {
    const stmt = this.db.prepare('SELECT * FROM jobs WHERE job_id = ?');
    const row = stmt.get(jobId) as JobRow | undefined;
    return row ? mapRow(row) : null;
  }

  /**
   * Finds an existing non-failed job with the same idempotency key to prevent duplicate
   * provider calls and wasted free-tier quota.
   */
  findReusableJob(idempotencyKey: string): JobRecord | null {
    const stmt = this.db.prepare(`
      SELECT * FROM jobs
      WHERE idempotency_key = ?
        AND status IN ('QUEUED', 'GENERATING', 'VERIFYING', 'COMPLETED', 'UNKNOWN_OUTCOME')
      ORDER BY created_at DESC
      LIMIT 1
    `);
    const row = stmt.get(idempotencyKey) as JobRow | undefined;
    return row ? mapRow(row) : null;
  }

  updateStatus(
    jobId: string,
    status: JobStatus,
    updates?: {
      audioFileRef?: string | null;
      durationSeconds?: number | null;
      errorCategory?: ErrorCategory | null;
      errorMessage?: string | null;
      retryHistory?: RetryAttempt[];
      completedAt?: string | null;
    },
  ): void {
    const existing = this.getJob(jobId);
    if (!existing) {
      throw new Error(`Job ${jobId} not found.`);
    }

    const now = new Date().toISOString();
    const isTerminal =
      status === 'COMPLETED' || status === 'FAILED' || status === 'UNKNOWN_OUTCOME';
    const completedAt =
      updates?.completedAt !== undefined
        ? updates.completedAt
        : isTerminal
          ? now
          : existing.completedAt;

    const stmt = this.db.prepare(`
      UPDATE jobs SET
        status = ?,
        audio_file_ref = ?,
        duration_seconds = ?,
        error_category = ?,
        error_message = ?,
        retry_history = ?,
        updated_at = ?,
        completed_at = ?
      WHERE job_id = ?
    `);

    stmt.run(
      status,
      updates?.audioFileRef !== undefined ? updates.audioFileRef : existing.audioFileRef,
      updates?.durationSeconds !== undefined ? updates.durationSeconds : existing.durationSeconds,
      updates?.errorCategory !== undefined ? updates.errorCategory : existing.errorCategory,
      updates?.errorMessage !== undefined ? updates.errorMessage : existing.errorMessage,
      JSON.stringify(updates?.retryHistory ?? existing.retryHistory),
      now,
      completedAt,
      jobId,
    );
  }

  /**
   * Marks any in-flight jobs interrupted by a server crash/restart as UNKNOWN_OUTCOME
   * so they are never blindly re-executed.
   */
  markInterruptedJobsUnknown(): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET status = 'UNKNOWN_OUTCOME',
          error_category = 'SERVER_RESTART',
          error_message = 'Server restarted while job was in progress. Outcome is unknown; do not blindly regenerate.',
          updated_at = ?,
          completed_at = ?
      WHERE status IN ('VALIDATING', 'QUEUED', 'GENERATING', 'VERIFYING')
    `);
    const result = stmt.run(now, now);
    return Number(result.changes);
  }

  countActiveJobs(): number {
    const stmt = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM jobs
      WHERE status IN ('QUEUED', 'GENERATING', 'VERIFYING')
    `);
    const row = stmt.get() as { cnt: number };
    return row.cnt;
  }

  listJobsByAudioRef(audioFileRef: string): JobRecord[] {
    const stmt = this.db.prepare('SELECT * FROM jobs WHERE audio_file_ref = ?');
    const rows = stmt.all(audioFileRef) as unknown as JobRow[];
    return rows.map(mapRow);
  }

  clearAudioRef(jobId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE jobs SET audio_file_ref = NULL, updated_at = ? WHERE job_id = ?')
      .run(now, jobId);
  }
}

function mapRow(row: JobRow): JobRecord {
  let retryHistory: RetryAttempt[] = [];
  try {
    const parsed = JSON.parse(row.retry_history);
    if (Array.isArray(parsed)) {
      retryHistory = parsed as RetryAttempt[];
    }
  } catch {
    retryHistory = [];
  }

  return {
    jobId: row.job_id,
    idempotencyKey: row.idempotency_key,
    modelId: row.model_id,
    language: row.language,
    emotion: row.emotion,
    outputFormat: row.output_format,
    textLength: row.text_length,
    status: row.status,
    audioFileRef: row.audio_file_ref,
    durationSeconds: row.duration_seconds,
    errorCategory: row.error_category,
    errorMessage: row.error_message,
    retryHistory,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}
