import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_INDIAN_ENGLISH_INSTRUCTION, type AppConfig } from '../../src/config/index.js';
import { createRuntime, type WonderVerseRuntime } from '../../src/runtime.js';
import type { FetchLike } from '../../src/providers/openrouter.js';
import type { Logger } from '../../src/security/logger.js';

/**
 * Generates a synthetically valid MPEG1 Layer III (MP3) buffer
 * (128 kbps, 44100 Hz, 417 bytes per frame, 5 frames = 2085 bytes)
 * that passes structural MP3 validation without needing external audio files.
 */
export function createValidMp3Buffer(frameCount = 5): Buffer {
  // Header: 0xFF 0xFB (MPEG1, Layer III, no CRC), 0x90 (128kbps, 44100Hz, no padding), 0x00
  const frameSize = 417;
  const buf = Buffer.alloc(frameSize * frameCount, 0);
  for (let i = 0; i < frameCount; i++) {
    const offset = i * frameSize;
    buf[offset] = 0xff;
    buf[offset + 1] = 0xfb;
    buf[offset + 2] = 0x90;
    buf[offset + 3] = 0x00;
  }
  return buf;
}

export function createTempTestDir(prefix = 'wonderverse-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createTestConfig(
  tempDir: string,
  overrides: Partial<AppConfig> = {},
): AppConfig {
  return {
    openrouterApiKey: 'sk-or-v1-test-secret-key-1234567890',
    openrouterHttpReferer: 'https://wonderverse.test',
    openrouterAppTitle: 'WonderVerse Test',
    mcpTransport: 'http',
    port: 0,
    host: '127.0.0.1',
    mcpAuthToken: 'test-mcp-bearer-token-abcdef123456',
    allowedOrigins: [],
    publicBaseUrl: undefined,
    dailyRequestLimit: 40,
    perMinuteRequestLimit: 5,
    maxConcurrentJobs: 1,
    maxTextLength: 1000,
    requestTimeoutMs: 5000,
    defaultVoice: undefined,
    indianEnglishAccent: true,
    accentInstruction: DEFAULT_INDIAN_ENGLISH_INSTRUCTION,
    dataDir: tempDir,
    audioDir: path.join(tempDir, 'audio'),
    ambienceDir: path.join(tempDir, 'ambience'),
    metadataDir: path.join(tempDir, 'metadata'),
    quarantineDir: path.join(tempDir, 'quarantine'),
    dbPath: path.join(tempDir, 'metadata', 'wonderverse.sqlite'),
    audioRetentionDays: 30,
    quarantineRetentionDays: 7,
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe-nonexistent-for-unit-tests',
    logLevel: 'debug',
    ...overrides,
  };
}

export function createTestRuntime(options: {
  tempDir: string;
  configOverrides?: Partial<AppConfig>;
  fetchFn?: FetchLike;
  logger?: Logger;
}): WonderVerseRuntime {
  const config = createTestConfig(options.tempDir, options.configOverrides);
  return createRuntime({
    config,
    dbPath: config.dbPath,
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

export function cleanupTempDir(tempDir: string): void {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
