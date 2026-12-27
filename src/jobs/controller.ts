import crypto from 'node:crypto';
import fs from 'node:fs';
import { LOCKED_MODEL_ID, type AppConfig } from '../config/index.js';
import { mixVoiceWithAmbience } from '../audio/mix.js';
import { AudioStorage, DiskFullError, safeUnlink } from '../audio/storage.js';
import { probeMp3WithFfprobe, validateMp3Buffer } from '../audio/verify.js';
import { computeIdempotencyKey, JobLedger } from '../jobs/ledger.js';
import type { ErrorCategory, JobRecord, RetryAttempt } from '../jobs/types.js';
import { OpenRouterProvider, type SpeechGenerationResult } from '../providers/openrouter.js';
import type { Logger } from '../security/logger.js';
import { UsageLimiter } from '../usage/limiter.js';
import {
  createVoiceGenerateSchema,
  formatScriptWithEmotion,
  type VoiceGenerateInput,
} from '../validation/schemas.js';

export interface GenerateVoiceResponse {
  job: JobRecord;
  deduplicated: boolean;
  message: string;
}

export class VoiceGenerationController {
  private readonly generateSchema;

  constructor(
    private readonly config: AppConfig,
    private readonly ledger: JobLedger,
    private readonly limiter: UsageLimiter,
    private readonly provider: OpenRouterProvider,
    private readonly storage: AudioStorage,
    private readonly logger: Logger,
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.generateSchema = createVoiceGenerateSchema(config.maxTextLength);
  }

  async generateVoice(rawInput: unknown): Promise<GenerateVoiceResponse> {
    // 1. VALIDATING
    const parsed = this.generateSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issueMsg = parsed.error.issues.map((i) => i.message).join('; ');
      throw new ValidationError(issueMsg || 'Invalid voice generation input.');
    }

    const input: VoiceGenerateInput = parsed.data;
    const formattedScript = formatScriptWithEmotion(input.text, input.emotion, {
      language: input.language,
      indianEnglishAccent: this.config.indianEnglishAccent,
      accentInstruction: this.config.accentInstruction,
    });
    const voice = this.config.defaultVoice;

    if (!this.config.openrouterApiKey) {
      throw new ControllerError(
        'MISSING_CREDENTIALS',
        'OPENROUTER_API_KEY is missing. Configure it in .env before generating audio.',
      );
    }

    // 2. Idempotency check (avoid duplicate provider calls)
    const idempotencyKey = computeIdempotencyKey({
      text: input.text,
      language: input.language,
      emotion: input.emotion,
      outputFormat: input.outputFormat,
      voice: `${voice ?? 'unassigned'}|ie:${this.config.indianEnglishAccent}|amb:${input.ambience}:${input.ambienceLevel}|pitch:${input.pitch}`,
      modelId: LOCKED_MODEL_ID,
    });

    const reusable = this.ledger.findReusableJob(idempotencyKey);
    if (reusable) {
      this.logger.info('Returning existing idempotent job', {
        jobId: reusable.jobId,
        status: reusable.status,
      });
      return {
        job: reusable,
        deduplicated: true,
        message: `Duplicate request matched existing job (${reusable.status}). No additional quota spent.`,
      };
    }

    // 3. Rate limits & concurrency check
    const gate = this.limiter.checkCanDispatch();
    if (!gate.allowed) {
      throw new ControllerError(
        gate.errorCategory ?? 'RATE_LIMITED',
        gate.reason ?? 'Request blocked by rate limiter.',
      );
    }

    if (!this.limiter.acquireConcurrencySlot()) {
      throw new ControllerError(
        'CONCURRENCY_LIMIT',
        'Another voice generation job is already active. Please wait.',
      );
    }

    const jobId = crypto.randomUUID();
    const retryHistory: RetryAttempt[] = [];

    try {
      this.ledger.createJob({
        jobId,
        idempotencyKey,
        modelId: LOCKED_MODEL_ID,
        language: input.language,
        emotion: input.emotion,
        outputFormat: input.outputFormat,
        textLength: input.text.length,
        status: 'QUEUED',
      });

      this.ledger.updateStatus(jobId, 'GENERATING');

      // 4. Call OpenRouter (max 1 automatic retry ONLY when safe)
      let result = await this.dispatchWithTracking(jobId, formattedScript, voice);

      if (!result.ok && result.retryable && !result.isUnknownOutcome && !result.dailyQuotaExhausted) {
        const delayMs = result.retryAfterSeconds
          ? Math.min(result.retryAfterSeconds * 1000, 10_000)
          : 1500;

        retryHistory.push({
          attempt: 1,
          timestamp: new Date().toISOString(),
          reason: result.errorCategory ?? 'TRANSIENT_ERROR',
          ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
          delayMs,
        });

        // Re-check rate limits before retrying (already holding concurrency slot)
        const retryGate = this.limiter.checkCanDispatch({ ignoreConcurrency: true });
        if (retryGate.allowed) {
          this.logger.info('Retrying safe transient error once', { jobId, delayMs });
          await this.sleepFn(delayMs);
          result = await this.dispatchWithTracking(jobId, formattedScript, voice);
        }
      }

      if (!result.ok || !result.audioBuffer) {
        const finalStatus = result.isUnknownOutcome ? 'UNKNOWN_OUTCOME' : 'FAILED';
        this.ledger.updateStatus(jobId, finalStatus, {
          errorCategory: result.errorCategory ?? 'PROVIDER_ERROR',
          errorMessage: result.errorMessage ?? 'Voice generation failed.',
          retryHistory,
        });

        const failedJob = this.ledger.getJob(jobId)!;
        return {
          job: failedJob,
          deduplicated: false,
          message: failedJob.errorMessage ?? 'Voice generation failed.',
        };
      }

      // 5. VERIFYING audio
      this.ledger.updateStatus(jobId, 'VERIFYING', { retryHistory });

      const bufferCheck = validateMp3Buffer(result.audioBuffer, result.contentType);
      if (!bufferCheck.valid) {
        const errCat = bufferCheck.errorCategory ?? 'CORRUPT_AUDIO';
        const reason = bufferCheck.reason ?? 'Audio buffer failed MP3 validation.';
        await this.storage.quarantineBuffer(result.audioBuffer, reason, errCat);

        this.ledger.updateStatus(jobId, 'FAILED', {
          errorCategory: errCat,
          errorMessage: reason,
          retryHistory,
        });
        const failedJob = this.ledger.getJob(jobId)!;
        return {
          job: failedJob,
          deduplicated: false,
          message: reason,
        };
      }

      let stagedPath: string | undefined;
      try {
        stagedPath = await this.storage.writeStagingFile(result.audioBuffer);

        if (input.ambience !== 'none' || input.pitch !== 'normal') {
          try {
            const mixRes = await mixVoiceWithAmbience({
              voicePath: stagedPath,
              ambienceDir: this.config.ambienceDir,
              ambience: input.ambience,
              ambienceLevel: input.ambienceLevel,
              pitch: input.pitch,
              ffmpegPath: this.config.ffmpegPath,
            });
            if (mixRes.applied) {
              await safeUnlink(stagedPath);
              stagedPath = mixRes.outputPath;
            } else if (mixRes.skippedReason) {
              this.logger.warn('Skipping FFmpeg mix', { reason: mixRes.skippedReason });
            }
          } catch (mixErr) {
            this.logger.warn('FFmpeg mixing failed; preserving unmixed TTS audio', {
              error: mixErr instanceof Error ? mixErr.message : 'unknown error',
            });
          }
        }

        const probe = await probeMp3WithFfprobe(stagedPath, this.config.ffprobePath);

        if (probe.available && !probe.valid) {
          const reason = probe.reason ?? 'ffprobe rejected audio file.';
          await this.storage.quarantineBuffer(result.audioBuffer, reason, 'CORRUPT_AUDIO', stagedPath);
          this.ledger.updateStatus(jobId, 'FAILED', {
            errorCategory: 'CORRUPT_AUDIO',
            errorMessage: reason,
            retryHistory,
          });
          const failedJob = this.ledger.getJob(jobId)!;
          return {
            job: failedJob,
            deduplicated: false,
            message: reason,
          };
        }

        const finalBuffer = fs.existsSync(stagedPath)
          ? await fs.promises.readFile(stagedPath)
          : result.audioBuffer;
        const savedFilename = await this.storage.saveVerifiedAudio(finalBuffer, stagedPath);
        const durationSeconds =
          probe.available && probe.durationSeconds !== undefined && probe.durationSeconds !== null
            ? probe.durationSeconds
            : (bufferCheck.estimatedDurationSeconds ?? null);

        this.ledger.updateStatus(jobId, 'COMPLETED', {
          audioFileRef: savedFilename,
          durationSeconds,
          retryHistory,
        });

        const completedJob = this.ledger.getJob(jobId)!;
        this.logger.info('Voice generation completed', {
          jobId,
          audioFileRef: savedFilename,
          durationSeconds,
        });

        return {
          job: completedJob,
          deduplicated: false,
          message: `Audio generated and verified (${savedFilename}).`,
        };
      } catch (err) {
        if (stagedPath) await safeUnlink(stagedPath);

        if (err instanceof DiskFullError) {
          this.ledger.updateStatus(jobId, 'FAILED', {
            errorCategory: 'DISK_FULL',
            errorMessage: 'Disk is full; stopped saving to preserve existing audio files.',
            retryHistory,
          });
          const failedJob = this.ledger.getJob(jobId)!;
          return {
            job: failedJob,
            deduplicated: false,
            message: failedJob.errorMessage!,
          };
        }
        throw err;
      }
    } finally {
      this.limiter.releaseConcurrencySlot();
    }
  }

  private async dispatchWithTracking(
    jobId: string,
    formattedInput: string,
    voice: string | undefined,
  ): Promise<SpeechGenerationResult> {
    const res = await this.provider.generateSpeech({ formattedInput, voice });

    if (res.ok) {
      this.limiter.recordProviderAttempt({
        jobId,
        outcome: 'SUCCESS',
        httpStatus: res.httpStatus ?? 200,
      });
    } else if (res.isUnknownOutcome) {
      this.limiter.recordProviderAttempt({
        jobId,
        outcome: 'UNKNOWN_OUTCOME',
        httpStatus: res.httpStatus ?? null,
        errorCategory: res.errorCategory ?? 'TIMEOUT_UNKNOWN',
      });
    } else if (res.errorCategory === 'RATE_LIMITED' || res.errorCategory === 'DAILY_QUOTA_EXHAUSTED') {
      this.limiter.recordProviderAttempt({
        jobId,
        outcome: 'RATE_LIMITED',
        httpStatus: res.httpStatus ?? 429,
        errorCategory: res.errorCategory,
      });
      if (res.dailyQuotaExhausted) {
        this.limiter.markDailyQuotaExhausted();
      } else if (res.retryAfterSeconds) {
        this.limiter.setCooldownSeconds(res.retryAfterSeconds);
      }
    } else {
      this.limiter.recordProviderAttempt({
        jobId,
        outcome: 'FAILED',
        httpStatus: res.httpStatus ?? null,
        errorCategory: res.errorCategory ?? 'PROVIDER_ERROR',
      });
    }

    return res;
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class ControllerError extends Error {
  constructor(
    public readonly category: ErrorCategory,
    message: string,
  ) {
    super(message);
    this.name = 'ControllerError';
  }
}
