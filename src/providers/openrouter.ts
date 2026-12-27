import {
  LOCKED_MODEL_ID,
  LOCKED_MODELS_ENDPOINT,
  LOCKED_PROVIDER,
  LOCKED_RESPONSE_FORMAT,
  LOCKED_SPEECH_ENDPOINT,
  type AppConfig,
} from '../config/index.js';
import { assertSafeOpenRouterUrl } from '../security/auth.js';
import { redactSecrets, type Logger } from '../security/logger.js';
import type { ErrorCategory } from '../jobs/types.js';

export type FetchLike = typeof fetch;

export interface SpeechGenerationResult {
  ok: boolean;
  httpStatus?: number;
  audioBuffer?: Buffer;
  contentType?: string | null;
  errorCategory?: ErrorCategory;
  errorMessage?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
  dailyQuotaExhausted?: boolean;
  isUnknownOutcome?: boolean;
}

export interface VoiceDiscoveryResult {
  modelId: string;
  provider: string;
  modelAvailable: boolean;
  voicesPublishedByProvider: boolean;
  voices: Array<{ id: string; name?: string }>;
  defaultVoiceConfigured: string | null;
  narratorIdentityNote: string;
  warning?: string;
}

export interface ConnectionTestResult {
  connected: boolean;
  apiKeyConfigured: boolean;
  modelId: string;
  modelListedInCatalog: boolean;
  httpStatus?: number;
  message: string;
}

export class OpenRouterProvider {
  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  /**
   * Generates MP3 speech using strictly locked OpenRouter + fish-audio/s3-pro:free.
   * Never falls back to any paid model or different provider.
   */
  async generateSpeech(params: {
    formattedInput: string;
    voice?: string | undefined;
    modelId?: string;
  }): Promise<SpeechGenerationResult> {
    if (!this.config.openrouterApiKey) {
      return {
        ok: false,
        errorCategory: 'MISSING_CREDENTIALS',
        errorMessage: 'OPENROUTER_API_KEY is not configured in environment variables.',
        retryable: false,
      };
    }

    // Fail closed if anything ever attempts to request a different or paid model
    if (params.modelId && params.modelId !== LOCKED_MODEL_ID) {
      return {
        ok: false,
        errorCategory: 'MODEL_UNAVAILABLE',
        errorMessage: `Model "${params.modelId}" is blocked. Only "${LOCKED_MODEL_ID}" is permitted; paid fallback is disabled.`,
        retryable: false,
      };
    }

    const url = assertSafeOpenRouterUrl(LOCKED_SPEECH_ENDPOINT);

    const requestBody: {
      model: string;
      input: string;
      response_format: string;
      provider: { only: string[]; allow_fallbacks: boolean };
      voice?: string;
    } = {
      model: LOCKED_MODEL_ID,
      input: params.formattedInput,
      response_format: LOCKED_RESPONSE_FORMAT,
      provider: {
        only: [LOCKED_PROVIDER],
        allow_fallbacks: false,
      },
    };

    if (params.voice && params.voice.trim().toLowerCase() !== 'default') {
      requestBody.voice = params.voice.trim();
    }

    try {
      const response = await this.fetchFn(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.openrouterApiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.config.openrouterHttpReferer,
          'X-Title': this.config.openrouterAppTitle,
        },
        body: JSON.stringify(requestBody),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });

      const contentType = response.headers.get('content-type');

      if (!response.ok) {
        const rawErrBody = await safeReadText(response);
        const cleanErr = redactSecrets(rawErrBody, [this.config.openrouterApiKey]).slice(0, 300);
        return this.mapHttpError(response.status, response.headers, cleanErr);
      }

      const arrayBuffer = await response.arrayBuffer();
      const audioBuffer = Buffer.from(arrayBuffer);

      return {
        ok: true,
        httpStatus: response.status,
        audioBuffer,
        contentType,
      };
    } catch (err: unknown) {
      if (isTimeoutError(err)) {
        this.logger.warn('OpenRouter request timed out; marking outcome as UNKNOWN_OUTCOME.');
        return {
          ok: false,
          errorCategory: 'TIMEOUT_UNKNOWN',
          errorMessage:
            'OpenRouter request timed out. Generation may have completed on the provider; outcome is UNKNOWN_OUTCOME (do not blindly retry).',
          retryable: false,
          isUnknownOutcome: true,
        };
      }

      const msg = redactSecrets(
        err instanceof Error ? err.message : 'Network error contacting OpenRouter.',
        [this.config.openrouterApiKey],
      );
      this.logger.error('OpenRouter network failure', { error: msg });
      return {
        ok: false,
        errorCategory: 'PROVIDER_OUTAGE',
        errorMessage: `Provider network error: ${msg}`,
        retryable: true,
      };
    }
  }

  /**
   * Queries OpenRouter's speech models endpoint to inspect published voices for fish-audio/s3-pro:free.
   * Never invents voice IDs if none are published.
   */
  async listVerifiedVoices(): Promise<VoiceDiscoveryResult> {
    const baseNote =
      'Fish Audio S3 Pro Free narrator identity cannot be strictly guaranteed across requests if the provider does not publish a persistent voice ID list; emotional delivery tags ([curious], [calm], etc.) are applied without intentionally changing the configured voice parameter.';

    if (!this.config.openrouterApiKey) {
      return {
        modelId: LOCKED_MODEL_ID,
        provider: LOCKED_PROVIDER,
        modelAvailable: false,
        voicesPublishedByProvider: false,
        voices: [],
        defaultVoiceConfigured: this.config.defaultVoice ?? null,
        narratorIdentityNote: baseNote,
        warning: 'OPENROUTER_API_KEY is not configured; cannot query live OpenRouter model catalog.',
      };
    }

    const url = assertSafeOpenRouterUrl(LOCKED_MODELS_ENDPOINT);
    try {
      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.openrouterApiKey}`,
          'HTTP-Referer': this.config.openrouterHttpReferer,
          'X-Title': this.config.openrouterAppTitle,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(this.config.requestTimeoutMs, 15_000)),
      });

      if (!response.ok) {
        return {
          modelId: LOCKED_MODEL_ID,
          provider: LOCKED_PROVIDER,
          modelAvailable: false,
          voicesPublishedByProvider: false,
          voices: [],
          defaultVoiceConfigured: this.config.defaultVoice ?? null,
          narratorIdentityNote: baseNote,
          warning: `OpenRouter models endpoint returned HTTP ${response.status}.`,
        };
      }

      const payload = (await response.json()) as {
        data?: Array<{
          id?: string;
          supported_voices?: Array<string | { id?: string; name?: string }>;
        }>;
      };

      const modelEntry = payload.data?.find((m) => m.id === LOCKED_MODEL_ID);
      if (!modelEntry) {
        return {
          modelId: LOCKED_MODEL_ID,
          provider: LOCKED_PROVIDER,
          modelAvailable: false,
          voicesPublishedByProvider: false,
          voices: [],
          defaultVoiceConfigured: this.config.defaultVoice ?? null,
          narratorIdentityNote: baseNote,
          warning: `Model "${LOCKED_MODEL_ID}" was not found in OpenRouter's current speech models catalog.`,
        };
      }

      const rawVoices = Array.isArray(modelEntry.supported_voices)
        ? modelEntry.supported_voices
        : [];
      const voices = rawVoices
        .map((v) => {
          if (typeof v === 'string') return { id: v };
          if (v && typeof v.id === 'string') {
            return v.name ? { id: v.id, name: v.name } : { id: v.id };
          }
          return null;
        })
        .filter((v): v is { id: string; name?: string } => v !== null);

      return {
        modelId: LOCKED_MODEL_ID,
        provider: LOCKED_PROVIDER,
        modelAvailable: true,
        voicesPublishedByProvider: voices.length > 0,
        voices,
        defaultVoiceConfigured: this.config.defaultVoice ?? null,
        narratorIdentityNote: baseNote,
        ...(voices.length === 0
          ? {
              warning:
                'OpenRouter does not publish a supported_voices list for fish-audio/s3-pro:free; omitting the optional voice parameter without inventing voice IDs.',
            }
          : {}),
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : 'Unknown error', [
        this.config.openrouterApiKey,
      ]);
      return {
        modelId: LOCKED_MODEL_ID,
        provider: LOCKED_PROVIDER,
        modelAvailable: false,
        voicesPublishedByProvider: false,
        voices: [],
        defaultVoiceConfigured: this.config.defaultVoice ?? null,
        narratorIdentityNote: baseNote,
        warning: `Failed to query OpenRouter models catalog: ${msg}`,
      };
    }
  }

  /**
   * Tests OpenRouter connectivity and API key validity without spending TTS quota.
   */
  async testConnection(): Promise<ConnectionTestResult> {
    if (!this.config.openrouterApiKey) {
      return {
        connected: false,
        apiKeyConfigured: false,
        modelId: LOCKED_MODEL_ID,
        modelListedInCatalog: false,
        message: 'OPENROUTER_API_KEY is missing. Set it in .env to enable OpenRouter requests.',
      };
    }

    const url = assertSafeOpenRouterUrl(LOCKED_MODELS_ENDPOINT);
    try {
      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.openrouterApiKey}`,
          'HTTP-Referer': this.config.openrouterHttpReferer,
          'X-Title': this.config.openrouterAppTitle,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(this.config.requestTimeoutMs, 15_000)),
      });

      if (response.status === 401) {
        return {
          connected: false,
          apiKeyConfigured: true,
          modelId: LOCKED_MODEL_ID,
          modelListedInCatalog: false,
          httpStatus: 401,
          message: 'OpenRouter rejected the API key (HTTP 401 Unauthorized).',
        };
      }
      if (response.status === 403) {
        return {
          connected: false,
          apiKeyConfigured: true,
          modelId: LOCKED_MODEL_ID,
          modelListedInCatalog: false,
          httpStatus: 403,
          message: 'OpenRouter denied access (HTTP 403 Forbidden).',
        };
      }
      if (!response.ok) {
        return {
          connected: false,
          apiKeyConfigured: true,
          modelId: LOCKED_MODEL_ID,
          modelListedInCatalog: false,
          httpStatus: response.status,
          message: `OpenRouter returned HTTP ${response.status}.`,
        };
      }

      const payload = (await response.json()) as { data?: Array<{ id?: string }> };
      const listed = Boolean(payload.data?.some((m) => m.id === LOCKED_MODEL_ID));

      return {
        connected: true,
        apiKeyConfigured: true,
        modelId: LOCKED_MODEL_ID,
        modelListedInCatalog: listed,
        httpStatus: response.status,
        message: listed
          ? `Connected to OpenRouter. Free model "${LOCKED_MODEL_ID}" is listed in the speech catalog.`
          : `Connected to OpenRouter, but "${LOCKED_MODEL_ID}" was not found in the speech catalog (fail-closed if unavailable).`,
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : 'Network error', [
        this.config.openrouterApiKey,
      ]);
      return {
        connected: false,
        apiKeyConfigured: true,
        modelId: LOCKED_MODEL_ID,
        modelListedInCatalog: false,
        message: `Connection test failed: ${msg}`,
      };
    }
  }

  private mapHttpError(
    status: number,
    headers: Headers,
    cleanBody: string,
  ): SpeechGenerationResult {
    if (status === 400) {
      return {
        ok: false,
        httpStatus: 400,
        errorCategory: 'INVALID_INPUT',
        errorMessage: `OpenRouter rejected the request as invalid (HTTP 400): ${cleanBody || 'Bad Request'}`,
        retryable: false,
      };
    }
    if (status === 401) {
      return {
        ok: false,
        httpStatus: 401,
        errorCategory: 'UNAUTHORIZED',
        errorMessage: 'OpenRouter authentication failed (HTTP 401). Check OPENROUTER_API_KEY.',
        retryable: false,
      };
    }
    if (status === 403) {
      return {
        ok: false,
        httpStatus: 403,
        errorCategory: 'FORBIDDEN',
        errorMessage:
          'OpenRouter denied access to this model or provider (HTTP 403). Paid fallback is disabled.',
        retryable: false,
      };
    }
    if (status === 404) {
      return {
        ok: false,
        httpStatus: 404,
        errorCategory: 'MODEL_UNAVAILABLE',
        errorMessage: `Free model "${LOCKED_MODEL_ID}" is unavailable (HTTP 404). Failing closed without paid fallback.`,
        retryable: false,
      };
    }
    if (status === 429) {
      const retryAfterSec = parseRetryAfterSeconds(headers.get('retry-after')) ?? 15;
      const lowerBody = cleanBody.toLowerCase();
      const isDailyExhausted =
        lowerBody.includes('daily') ||
        lowerBody.includes('per day') ||
        lowerBody.includes('free-models-per-day') ||
        headers.get('x-ratelimit-remaining') === '0';

      if (isDailyExhausted && retryAfterSec > 60) {
        return {
          ok: false,
          httpStatus: 429,
          errorCategory: 'DAILY_QUOTA_EXHAUSTED',
          errorMessage:
            'OpenRouter daily free-tier quota appears exhausted (HTTP 429). Generation paused; paid fallback disabled.',
          retryable: false,
          retryAfterSeconds: retryAfterSec,
          dailyQuotaExhausted: true,
        };
      }

      return {
        ok: false,
        httpStatus: 429,
        errorCategory: 'RATE_LIMITED',
        errorMessage: `OpenRouter rate limit hit (HTTP 429). Retry after ${retryAfterSec}s.`,
        retryable: retryAfterSec <= 10,
        retryAfterSeconds: retryAfterSec,
        dailyQuotaExhausted: false,
      };
    }
    if (status >= 500) {
      return {
        ok: false,
        httpStatus: status,
        errorCategory: status === 503 || status === 502 || status === 504 ? 'PROVIDER_OUTAGE' : 'PROVIDER_ERROR',
        errorMessage: `OpenRouter / Fish Audio server error (HTTP ${status}). No paid fallback will be used.`,
        retryable: true,
      };
    }

    return {
      ok: false,
      httpStatus: status,
      errorCategory: 'PROVIDER_ERROR',
      errorMessage: `Unexpected HTTP ${status} from OpenRouter.`,
      retryable: false,
    };
  }
}

export function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.ceil(asNum);
  }
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) {
    const diffSec = Math.ceil((asDate - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 1;
  }
  return null;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as Error).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
