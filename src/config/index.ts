import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Locked provider and model constants.
 * WonderVerse MUST NEVER silently switch to a paid model or another provider.
 */
export const LOCKED_MODEL_ID = 'fish-audio/s3-pro:free' as const;
export const LOCKED_PROVIDER = 'fish-audio' as const;
export const LOCKED_SPEECH_ENDPOINT = 'https://openrouter.ai/api/v1/audio/speech' as const;
export const LOCKED_MODELS_ENDPOINT = 'https://openrouter.ai/api/v1/models?output_modalities=speech' as const;
export const LOCKED_RESPONSE_FORMAT = 'mp3' as const;

export const DEFAULT_INDIAN_ENGLISH_INSTRUCTION =
  'in a natural Indian English accent, conversational, clear, confident' as const;

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
export type TransportMode = 'http' | 'stdio';

export interface AppConfig {
  openrouterApiKey: string | undefined;
  openrouterHttpReferer: string;
  openrouterAppTitle: string;
  mcpTransport: TransportMode;
  port: number;
  host: string;
  mcpAuthToken: string | undefined;
  allowedOrigins: string[];
  publicBaseUrl: string | undefined;
  dailyRequestLimit: number;
  perMinuteRequestLimit: number;
  maxConcurrentJobs: number;
  maxTextLength: number;
  requestTimeoutMs: number;
  defaultVoice: string | undefined;
  indianEnglishAccent: boolean;
  accentInstruction: string;
  dataDir: string;
  audioDir: string;
  ambienceDir: string;
  metadataDir: string;
  quarantineDir: string;
  dbPath: string;
  audioRetentionDays: number;
  quarantineRetentionDays: number;
  ffmpegPath: string;
  ffprobePath: string;
  logLevel: LogLevel;
}

const EnvSchema = z.object({
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_HTTP_REFERER: z.string().default('https://wonderverse.local'),
  OPENROUTER_APP_TITLE: z.string().default('WonderVerse AI Voice Connector'),
  MCP_TRANSPORT: z.enum(['http', 'stdio']).default('http'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  MCP_AUTH_TOKEN: z.string().optional(),
  ALLOWED_ORIGINS: z.string().default(''),
  PUBLIC_BASE_URL: z.string().optional(),
  DAILY_REQUEST_LIMIT: z.coerce.number().int().min(1).max(40).default(40),
  PER_MINUTE_REQUEST_LIMIT: z.coerce.number().int().min(1).max(5).default(5),
  MAX_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(1).default(1),
  MAX_TEXT_LENGTH: z.coerce.number().int().min(10).max(5000).default(1000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  DEFAULT_VOICE: z.string().max(100).optional(),
  INDIAN_ENGLISH_ACCENT: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  ACCENT_INSTRUCTION: z.string().min(1).max(300).default(DEFAULT_INDIAN_ENGLISH_INSTRUCTION),
  DATA_DIR: z.string().min(1).default('./data'),
  AUDIO_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  QUARANTINE_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

/**
 * Loads configuration from environment variables (and .env if present),
 * enforcing conservative free-tier ceilings and locked provider settings.
 */
export function loadConfig(envOverride?: NodeJS.ProcessEnv): AppConfig {
  if (!envOverride) {
    dotenv.config({ quiet: true });
  }
  const rawEnv = envOverride ?? process.env;
  const parsed = EnvSchema.parse({
    OPENROUTER_API_KEY: emptyToUndefined(rawEnv.OPENROUTER_API_KEY),
    OPENROUTER_HTTP_REFERER: emptyToUndefined(rawEnv.OPENROUTER_HTTP_REFERER),
    OPENROUTER_APP_TITLE: emptyToUndefined(rawEnv.OPENROUTER_APP_TITLE),
    MCP_TRANSPORT: emptyToUndefined(rawEnv.MCP_TRANSPORT),
    PORT: emptyToUndefined(rawEnv.PORT),
    HOST: emptyToUndefined(rawEnv.HOST),
    MCP_AUTH_TOKEN: emptyToUndefined(rawEnv.MCP_AUTH_TOKEN),
    ALLOWED_ORIGINS: rawEnv.ALLOWED_ORIGINS ?? '',
    PUBLIC_BASE_URL: emptyToUndefined(rawEnv.PUBLIC_BASE_URL),
    DAILY_REQUEST_LIMIT: emptyToUndefined(rawEnv.DAILY_REQUEST_LIMIT),
    PER_MINUTE_REQUEST_LIMIT: emptyToUndefined(rawEnv.PER_MINUTE_REQUEST_LIMIT),
    MAX_CONCURRENT_JOBS: emptyToUndefined(rawEnv.MAX_CONCURRENT_JOBS),
    MAX_TEXT_LENGTH: emptyToUndefined(rawEnv.MAX_TEXT_LENGTH),
    REQUEST_TIMEOUT_MS: emptyToUndefined(rawEnv.REQUEST_TIMEOUT_MS),
    DEFAULT_VOICE: emptyToUndefined(rawEnv.DEFAULT_VOICE),
    INDIAN_ENGLISH_ACCENT: emptyToUndefined(rawEnv.INDIAN_ENGLISH_ACCENT),
    ACCENT_INSTRUCTION: emptyToUndefined(rawEnv.ACCENT_INSTRUCTION),
    DATA_DIR: emptyToUndefined(rawEnv.DATA_DIR),
    AUDIO_RETENTION_DAYS: emptyToUndefined(rawEnv.AUDIO_RETENTION_DAYS),
    QUARANTINE_RETENTION_DAYS: emptyToUndefined(rawEnv.QUARANTINE_RETENTION_DAYS),
    FFMPEG_PATH: emptyToUndefined(rawEnv.FFMPEG_PATH),
    FFPROBE_PATH: emptyToUndefined(rawEnv.FFPROBE_PATH),
    LOG_LEVEL: emptyToUndefined(rawEnv.LOG_LEVEL),
  });

  const dataDir = path.resolve(parsed.DATA_DIR);
  const audioDir = path.join(dataDir, 'audio');
  const ambienceDir = path.join(dataDir, 'ambience');
  const metadataDir = path.join(dataDir, 'metadata');
  const quarantineDir = path.join(dataDir, 'quarantine');
  const dbPath = path.join(metadataDir, 'wonderverse.sqlite');

  const allowedOrigins = parsed.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    openrouterApiKey: parsed.OPENROUTER_API_KEY?.trim(),
    openrouterHttpReferer: parsed.OPENROUTER_HTTP_REFERER,
    openrouterAppTitle: parsed.OPENROUTER_APP_TITLE,
    mcpTransport: parsed.MCP_TRANSPORT,
    port: parsed.PORT,
    host: parsed.HOST,
    mcpAuthToken: parsed.MCP_AUTH_TOKEN?.trim(),
    allowedOrigins,
    publicBaseUrl: parsed.PUBLIC_BASE_URL?.replace(/\/+$/, ''),
    dailyRequestLimit: parsed.DAILY_REQUEST_LIMIT,
    perMinuteRequestLimit: parsed.PER_MINUTE_REQUEST_LIMIT,
    maxConcurrentJobs: parsed.MAX_CONCURRENT_JOBS,
    maxTextLength: parsed.MAX_TEXT_LENGTH,
    requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
    defaultVoice: normalizeVoiceConfig(parsed.DEFAULT_VOICE),
    indianEnglishAccent: parsed.INDIAN_ENGLISH_ACCENT,
    accentInstruction: parsed.ACCENT_INSTRUCTION,
    dataDir,
    audioDir,
    ambienceDir,
    metadataDir,
    quarantineDir,
    dbPath,
    audioRetentionDays: parsed.AUDIO_RETENTION_DAYS,
    quarantineRetentionDays: parsed.QUARANTINE_RETENTION_DAYS,
    ffmpegPath: parsed.FFMPEG_PATH,
    ffprobePath: parsed.FFPROBE_PATH,
    logLevel: parsed.LOG_LEVEL,
  };
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalizes DEFAULT_VOICE so unset, empty, or placeholder "default" values
 * are treated as undefined (omitted from OpenRouter requests, since Fish Audio
 * treats `voice` as a reference_id and rejects "default" with HTTP 400).
 */
function normalizeVoiceConfig(value: string | undefined): string | undefined {
  const cleaned = emptyToUndefined(value);
  if (!cleaned || cleaned.toLowerCase() === 'default') {
    return undefined;
  }
  return cleaned;
}
