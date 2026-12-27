export type JobStatus =
  | 'VALIDATING'
  | 'QUEUED'
  | 'GENERATING'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'FAILED'
  | 'UNKNOWN_OUTCOME';

export type ErrorCategory =
  | 'INVALID_INPUT'
  | 'MISSING_CREDENTIALS'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'MODEL_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'DAILY_QUOTA_EXHAUSTED'
  | 'PROVIDER_ERROR'
  | 'PROVIDER_OUTAGE'
  | 'TIMEOUT_UNKNOWN'
  | 'EMPTY_AUDIO'
  | 'CORRUPT_AUDIO'
  | 'INVALID_CONTENT_TYPE'
  | 'DISK_FULL'
  | 'SERVER_RESTART'
  | 'CONCURRENCY_LIMIT'
  | 'INTERNAL_ERROR';

export interface RetryAttempt {
  attempt: number;
  timestamp: string;
  reason: string;
  httpStatus?: number;
  delayMs: number;
}

export interface JobRecord {
  jobId: string;
  idempotencyKey: string;
  modelId: string;
  language: string;
  emotion: string;
  outputFormat: string;
  textLength: number;
  status: JobStatus;
  audioFileRef: string | null;
  durationSeconds: number | null;
  errorCategory: ErrorCategory | null;
  errorMessage: string | null;
  retryHistory: RetryAttempt[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
