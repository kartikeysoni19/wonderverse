import type { DatabaseSync } from 'node:sqlite';
import type { ErrorCategory } from '../jobs/types.js';

export type RequestOutcome = 'SUCCESS' | 'FAILED' | 'RATE_LIMITED' | 'UNKNOWN_OUTCOME';

export interface UsageSnapshot {
  utcDate: string;
  dailyLimit: number;
  perMinuteLimit: number;
  maxConcurrentJobs: number;
  requestsTodayTotal: number;
  requestsTodayRemaining: number;
  requestsLastMinute: number;
  requestsMinuteRemaining: number;
  successfulToday: number;
  failedToday: number;
  rateLimitedToday: number;
  unknownOutcomeToday: number;
  activeGenerations: number;
  dailyQuotaExhausted: boolean;
  cooldownUntilIso: string | null;
  cooldownRemainingSeconds: number;
}

export class UsageLimiter {
  private activeCount = 0;
  private cooldownUntilMs = 0;
  private dailyExhaustedDate: string | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly limits: {
      dailyRequestLimit: number;
      perMinuteRequestLimit: number;
      maxConcurrentJobs: number;
    },
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  /**
   * Checks whether a new provider request can be dispatched right now.
   * Does NOT acquire the concurrency slot; call acquireConcurrencySlot() for that.
   */
  checkCanDispatch(options?: { ignoreConcurrency?: boolean }): {
    allowed: boolean;
    errorCategory?: ErrorCategory;
    reason?: string;
    retryAfterSeconds?: number;
  } {
    const now = this.nowFn();
    const today = toUtcDate(now);

    if (!options?.ignoreConcurrency && this.activeCount >= this.limits.maxConcurrentJobs) {
      return {
        allowed: false,
        errorCategory: 'CONCURRENCY_LIMIT',
        reason: `Maximum concurrent generations (${this.limits.maxConcurrentJobs}) already in progress. Please wait for the active job to finish.`,
      };
    }

    if (this.dailyExhaustedDate === today) {
      return {
        allowed: false,
        errorCategory: 'DAILY_QUOTA_EXHAUSTED',
        reason: 'Free-tier daily quota is exhausted for today (UTC). Generation is paused until UTC midnight; paid fallback is disabled.',
      };
    }

    const todayTotal = this.countRequestsForDate(today);
    if (todayTotal >= this.limits.dailyRequestLimit) {
      this.dailyExhaustedDate = today;
      return {
        allowed: false,
        errorCategory: 'DAILY_QUOTA_EXHAUSTED',
        reason: `Application daily limit (${this.limits.dailyRequestLimit} requests/day) reached. Generation paused to protect free-tier quota.`,
      };
    }

    if (this.cooldownUntilMs > now) {
      const waitSec = Math.ceil((this.cooldownUntilMs - now) / 1000);
      return {
        allowed: false,
        errorCategory: 'RATE_LIMITED',
        reason: `Provider rate-limit cooldown active. Retry after ${waitSec} seconds.`,
        retryAfterSeconds: waitSec,
      };
    }

    const lastMinuteCount = this.countRequestsSince(now - 60_000);
    if (lastMinuteCount >= this.limits.perMinuteRequestLimit) {
      return {
        allowed: false,
        errorCategory: 'RATE_LIMITED',
        reason: `Application per-minute limit (${this.limits.perMinuteRequestLimit} requests/minute) reached. Please wait a moment.`,
        retryAfterSeconds: 15,
      };
    }

    return { allowed: true };
  }

  acquireConcurrencySlot(): boolean {
    if (this.activeCount >= this.limits.maxConcurrentJobs) {
      return false;
    }
    this.activeCount += 1;
    return true;
  }

  releaseConcurrencySlot(): void {
    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
  }

  /**
   * Records every dispatched provider attempt (including failures and timeouts)
   * so failed requests are never assumed to be quota-free.
   */
  recordProviderAttempt(params: {
    jobId: string;
    outcome: RequestOutcome;
    httpStatus?: number | null;
    errorCategory?: ErrorCategory | null;
  }): void {
    const now = this.nowFn();
    const utcDate = toUtcDate(now);
    this.db
      .prepare(`
        INSERT INTO provider_requests (job_id, timestamp_ms, utc_date, outcome, http_status, error_category)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        params.jobId,
        now,
        utcDate,
        params.outcome,
        params.httpStatus ?? null,
        params.errorCategory ?? null,
      );
  }

  setCooldownSeconds(seconds: number): void {
    if (seconds <= 0) return;
    const target = this.nowFn() + seconds * 1000;
    if (target > this.cooldownUntilMs) {
      this.cooldownUntilMs = target;
    }
  }

  markDailyQuotaExhausted(): void {
    this.dailyExhaustedDate = toUtcDate(this.nowFn());
  }

  getUsageSnapshot(): UsageSnapshot {
    const now = this.nowFn();
    const utcDate = toUtcDate(now);

    const rows = this.db
      .prepare(`
        SELECT outcome, COUNT(*) as cnt
        FROM provider_requests
        WHERE utc_date = ?
        GROUP BY outcome
      `)
      .all(utcDate) as Array<{ outcome: RequestOutcome; cnt: number }>;

    let successfulToday = 0;
    let failedToday = 0;
    let rateLimitedToday = 0;
    let unknownOutcomeToday = 0;

    for (const row of rows) {
      switch (row.outcome) {
        case 'SUCCESS':
          successfulToday = row.cnt;
          break;
        case 'FAILED':
          failedToday = row.cnt;
          break;
        case 'RATE_LIMITED':
          rateLimitedToday = row.cnt;
          break;
        case 'UNKNOWN_OUTCOME':
          unknownOutcomeToday = row.cnt;
          break;
      }
    }

    const requestsTodayTotal =
      successfulToday + failedToday + rateLimitedToday + unknownOutcomeToday;
    const requestsLastMinute = this.countRequestsSince(now - 60_000);
    const cooldownRemainingSeconds =
      this.cooldownUntilMs > now ? Math.ceil((this.cooldownUntilMs - now) / 1000) : 0;
    const dailyQuotaExhausted =
      this.dailyExhaustedDate === utcDate || requestsTodayTotal >= this.limits.dailyRequestLimit;

    return {
      utcDate,
      dailyLimit: this.limits.dailyRequestLimit,
      perMinuteLimit: this.limits.perMinuteRequestLimit,
      maxConcurrentJobs: this.limits.maxConcurrentJobs,
      requestsTodayTotal,
      requestsTodayRemaining: Math.max(0, this.limits.dailyRequestLimit - requestsTodayTotal),
      requestsLastMinute,
      requestsMinuteRemaining: Math.max(0, this.limits.perMinuteRequestLimit - requestsLastMinute),
      successfulToday,
      failedToday,
      rateLimitedToday,
      unknownOutcomeToday,
      activeGenerations: this.activeCount,
      dailyQuotaExhausted,
      cooldownUntilIso:
        cooldownRemainingSeconds > 0 ? new Date(this.cooldownUntilMs).toISOString() : null,
      cooldownRemainingSeconds,
    };
  }

  private countRequestsForDate(utcDate: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM provider_requests WHERE utc_date = ?')
      .get(utcDate) as { cnt: number };
    return row.cnt;
  }

  private countRequestsSince(sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM provider_requests WHERE timestamp_ms >= ?')
      .get(sinceMs) as { cnt: number };
    return row.cnt;
  }
}

function toUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
