import type { DatabaseSync } from 'node:sqlite';
import { AudioStorage } from './audio/storage.js';
import { loadConfig, type AppConfig } from './config/index.js';
import { openDatabase } from './database/db.js';
import { VoiceGenerationController } from './jobs/controller.js';
import { JobLedger } from './jobs/ledger.js';
import { OpenRouterProvider, type FetchLike } from './providers/openrouter.js';
import { createLogger, type Logger } from './security/logger.js';
import { UsageLimiter } from './usage/limiter.js';

export interface WonderVerseRuntime {
  config: AppConfig;
  db: DatabaseSync;
  logger: Logger;
  ledger: JobLedger;
  limiter: UsageLimiter;
  storage: AudioStorage;
  provider: OpenRouterProvider;
  controller: VoiceGenerationController;
  close(): void;
}

export function createRuntime(options?: {
  config?: AppConfig;
  dbPath?: string;
  fetchFn?: FetchLike;
  logger?: Logger;
}): WonderVerseRuntime {
  const config = options?.config ?? loadConfig();
  const extraSecrets: string[] = [];
  if (config.openrouterApiKey) extraSecrets.push(config.openrouterApiKey);
  if (config.mcpAuthToken) extraSecrets.push(config.mcpAuthToken);

  const logger = options?.logger ?? createLogger(config.logLevel, extraSecrets);
  const db = openDatabase(options?.dbPath ?? config.dbPath);
  const ledger = new JobLedger(db);

  // Recover safely from any previous crash/restart during generation
  const interrupted = ledger.markInterruptedJobsUnknown();
  if (interrupted > 0) {
    logger.warn('Marked interrupted in-flight jobs as UNKNOWN_OUTCOME on startup', {
      count: interrupted,
    });
  }

  const limiter = new UsageLimiter(db, {
    dailyRequestLimit: config.dailyRequestLimit,
    perMinuteRequestLimit: config.perMinuteRequestLimit,
    maxConcurrentJobs: config.maxConcurrentJobs,
  });

  const storage = new AudioStorage(config.audioDir, config.quarantineDir);
  storage.ensureDirectories();

  const provider = new OpenRouterProvider(config, logger, options?.fetchFn);
  const controller = new VoiceGenerationController(
    config,
    ledger,
    limiter,
    provider,
    storage,
    logger,
  );

  return {
    config,
    db,
    logger,
    ledger,
    limiter,
    storage,
    provider,
    controller,
    close() {
      db.close();
    },
  };
}
