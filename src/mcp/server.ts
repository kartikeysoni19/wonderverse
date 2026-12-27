import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ControllerError, ValidationError } from '../jobs/controller.js';
import { createSignedAudioToken } from '../security/auth.js';
import { redactSecrets } from '../security/logger.js';
import type { WonderVerseRuntime } from '../runtime.js';
import {
  AMBIENCE_LEVELS,
  APPROVED_EMOTIONS,
  JobIdSchema,
  SUPPORTED_AMBIENCE,
  SUPPORTED_LANGUAGES,
  SUPPORTED_OUTPUT_FORMATS,
  VOICE_PITCH_PRESETS,
} from '../validation/schemas.js';

export interface McpServerContext {
  publicBaseUrl?: string | undefined;
}

/**
 * Creates a configured WonderVerse McpServer with strict tool schemas and zero
 * shell, filesystem, or arbitrary HTTP exposure.
 */
export function createWonderVerseMcpServer(
  runtime: WonderVerseRuntime,
  context?: McpServerContext,
): McpServer {
  const server = new McpServer({
    name: 'wonderverse-ai-voice-connector',
    version: '1.0.0',
  });

  const secretsToRedact = [
    runtime.config.openrouterApiKey ?? '',
    runtime.config.mcpAuthToken ?? '',
  ].filter(Boolean);

  const safeTextResponse = (payload: unknown, isError = false) => ({
    isError,
    content: [
      {
        type: 'text' as const,
        text: redactSecrets(JSON.stringify(payload, null, 2), secretsToRedact),
      },
    ],
  });

  const buildDownloadInfo = (audioFileRef: string | null) => {
    const baseUrl = context?.publicBaseUrl ?? runtime.config.publicBaseUrl;
    if (!audioFileRef || !baseUrl || !runtime.config.mcpAuthToken) {
      return {};
    }
    const ttlSeconds = 900;
    const token = createSignedAudioToken(audioFileRef, runtime.config.mcpAuthToken, ttlSeconds);
    return {
      downloadUrl: `${baseUrl}/audio/${encodeURIComponent(audioFileRef)}?token=${encodeURIComponent(token)}`,
      downloadExpiresInSeconds: ttlSeconds,
    };
  };

  // 1. voice_generate
  server.registerTool(
    'voice_generate',
    {
      title: 'Generate Voiceover (Free Tier)',
      description:
        'Generate an MP3 voiceover using OpenRouter fish-audio/s3-pro:free. Supports English, Hindi, and Hinglish with approved emotional narration directions. Never falls back to paid models.',
      inputSchema: {
        text: z
          .string()
          .min(1)
          .max(runtime.config.maxTextLength)
          .describe(`Script text to synthesize (1 to ${runtime.config.maxTextLength} characters).`),
        language: z
          .enum(SUPPORTED_LANGUAGES)
          .describe('Target language: English, Hindi, or Hinglish.'),
        emotion: z
          .enum(APPROVED_EMOTIONS)
          .describe(
            'Approved emotional/style direction: Curious, Suspenseful, Inspiring, Serious, Emotional, Calm, Excited, Whispering, Professional, or Neutral.',
          ),
        outputFormat: z
          .enum(SUPPORTED_OUTPUT_FORMATS)
          .default('mp3')
          .describe('Output audio format. Only "mp3" is supported.'),
        ambience: z
          .enum(SUPPORTED_AMBIENCE)
          .optional()
          .default('none')
          .describe(
            'Optional background ambience mixed locally via FFmpeg (no extra API cost): none, wind, rain, forest, fireplace, or suspense.',
          ),
        ambienceLevel: z
          .enum(AMBIENCE_LEVELS)
          .optional()
          .default('low')
          .describe('Background ambience volume relative to voice: low (subtle) or medium.'),
        pitch: z
          .enum(VOICE_PITCH_PRESETS)
          .optional()
          .default('normal')
          .describe('Optional voice pitch/tone shaping via FFmpeg: normal, warm_deep, or bright.'),
      },
    },
    async (args) => {
      try {
        const result = await runtime.controller.generateVoice(args);
        const isFailed = result.job.status === 'FAILED' || result.job.status === 'UNKNOWN_OUTCOME';
        const downloadInfo =
          result.job.status === 'COMPLETED' ? buildDownloadInfo(result.job.audioFileRef) : {};
        return safeTextResponse(
          {
            jobId: result.job.jobId,
            status: result.job.status,
            modelId: result.job.modelId,
            language: result.job.language,
            emotion: result.job.emotion,
            outputFormat: result.job.outputFormat,
            audioFileRef: result.job.audioFileRef,
            durationSeconds: result.job.durationSeconds,
            ...downloadInfo,
            deduplicated: result.deduplicated,
            errorCategory: result.job.errorCategory,
            message: result.message,
            narratorIdentityNote:
              'Indian English natural-language delivery cues are embedded when enabled, without inventing unsupported accent/voice_id API parameters. Regional accent consistency is not strictly guaranteed by the free endpoint.',
          },
          isFailed,
        );
      } catch (err) {
        if (err instanceof ValidationError) {
          return safeTextResponse(
            { errorCategory: 'INVALID_INPUT', message: err.message },
            true,
          );
        }
        if (err instanceof ControllerError) {
          return safeTextResponse(
            { errorCategory: err.category, message: err.message },
            true,
          );
        }
        const msg = err instanceof Error ? err.message : 'Unexpected internal error.';
        return safeTextResponse({ errorCategory: 'INTERNAL_ERROR', message: msg }, true);
      }
    },
  );

  // 2. voice_check_status
  server.registerTool(
    'voice_check_status',
    {
      title: 'Check Voice Job Status',
      description: 'Inspect the persisted SQLite status and metadata of a voice generation job by jobId.',
      inputSchema: {
        jobId: JobIdSchema.describe('UUID of the voice generation job.'),
      },
    },
    async ({ jobId }) => {
      const job = runtime.ledger.getJob(jobId);
      if (!job) {
        return safeTextResponse(
          { errorCategory: 'NOT_FOUND', message: `Job "${jobId}" was not found.` },
          true,
        );
      }
      return safeTextResponse({
        jobId: job.jobId,
        status: job.status,
        modelId: job.modelId,
        language: job.language,
        emotion: job.emotion,
        outputFormat: job.outputFormat,
        textLength: job.textLength,
        audioFileRef: job.audioFileRef,
        durationSeconds: job.durationSeconds,
        errorCategory: job.errorCategory,
        errorMessage: job.errorMessage,
        retryHistory: job.retryHistory,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        completedAt: job.completedAt,
      });
    },
  );

  // 3. voice_get_audio
  server.registerTool(
    'voice_get_audio',
    {
      title: 'Get Generated Audio',
      description:
        'Retrieve verified audio metadata and optional base64 MP3 payload for a completed jobId. Never exposes host filesystem paths.',
      inputSchema: {
        jobId: JobIdSchema.describe('UUID of the completed voice generation job.'),
        includeBase64: z
          .boolean()
          .optional()
          .default(false)
          .describe('Set true to include base64-encoded MP3 bytes in the response.'),
      },
    },
    async ({ jobId, includeBase64 }) => {
      const job = runtime.ledger.getJob(jobId);
      if (!job) {
        return safeTextResponse(
          { errorCategory: 'NOT_FOUND', message: `Job "${jobId}" was not found.` },
          true,
        );
      }
      if (job.status !== 'COMPLETED' || !job.audioFileRef) {
        return safeTextResponse(
          {
            jobId: job.jobId,
            status: job.status,
            errorCategory: job.errorCategory ?? 'AUDIO_NOT_READY',
            message: `Audio is not available for job "${jobId}" (status: ${job.status}).`,
          },
          true,
        );
      }

      const meta = await runtime.storage.getAudioMetadata(job.audioFileRef);
      if (!meta) {
        return safeTextResponse(
          {
            jobId: job.jobId,
            errorCategory: 'AUDIO_MISSING',
            message: 'Audio file is no longer present in storage (may have been deleted or expired).',
          },
          true,
        );
      }

      let audioBase64: string | undefined;
      if (includeBase64) {
        const buf = await runtime.storage.readAudio(job.audioFileRef);
        audioBase64 = buf.toString('base64');
      }

      const downloadInfo = buildDownloadInfo(meta.filename);

      return safeTextResponse({
        jobId: job.jobId,
        audioFileRef: meta.filename,
        mimeType: 'audio/mpeg',
        byteLength: meta.byteLength,
        durationSeconds: job.durationSeconds,
        createdAt: meta.createdAt,
        ...downloadInfo,
        ...(audioBase64 !== undefined ? { audioBase64 } : {}),
      });
    },
  );

  // 4. voice_check_usage
  server.registerTool(
    'voice_check_usage',
    {
      title: 'Check Free-Tier Usage & Rate Limits',
      description:
        'Returns current daily and per-minute request counts, remaining free-tier quota, failed vs successful counts, and cooldown status.',
      inputSchema: {},
    },
    async () => {
      const usage = runtime.limiter.getUsageSnapshot();
      return safeTextResponse(usage);
    },
  );

  // 5. voice_list_voices
  server.registerTool(
    'voice_list_voices',
    {
      title: 'List Verified Voices',
      description:
        'Queries OpenRouter for verified voice options published for fish-audio/s3-pro:free. Never invents voice IDs.',
      inputSchema: {},
    },
    async () => {
      const voices = await runtime.provider.listVerifiedVoices();
      return safeTextResponse(voices);
    },
  );

  // 6. voice_test_connection
  server.registerTool(
    'voice_test_connection',
    {
      title: 'Test OpenRouter Connection',
      description:
        'Tests OpenRouter API connectivity and credential validity without spending TTS generation quota.',
      inputSchema: {},
    },
    async () => {
      const result = await runtime.provider.testConnection();
      return safeTextResponse(result, !result.connected);
    },
  );

  return server;
}
