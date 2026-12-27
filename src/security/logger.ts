import type { LogLevel } from '../config/index.js';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const SENSITIVE_KEY_PATTERN =
  /^(authorization|x-api-key|api[_-]?key|openrouter[_-]?api[_-]?key|token|mcp[_-]?auth[_-]?token|secret|password|bearer)$/i;

/**
 * Redacts API keys, Bearer tokens, and Authorization header values from strings.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;

  // Redact explicit secret values if provided
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  // Redact Bearer tokens
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');

  // Redact OpenRouter style keys (sk-or-...) and generic sk-... keys
  output = output.replace(/\bsk-or-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_KEY]');
  output = output.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]');

  // Redact Authorization header dumps
  output = output.replace(
    /("?authorization"?\s*[:=]\s*"?)([^"\s,}]+)/gi,
    '$1[REDACTED]',
  );

  return output;
}

/**
 * Recursively sanitizes objects for safe logging without leaking secrets.
 */
export function sanitizeLogMeta(
  value: unknown,
  extraSecrets: readonly string[] = [],
  depth = 0,
): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSecrets(value.message, extraSecrets),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogMeta(item, extraSecrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogMeta(v, extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface Logger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Creates a secret-redacting logger that writes to stderr (keeping stdout clean for MCP stdio).
 */
export function createLogger(
  level: LogLevel = 'info',
  extraSecrets: readonly string[] = [],
  sink: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Logger {
  const minPriority = LEVEL_PRIORITY[level];

  const write = (msgLevel: LogLevel, message: string, meta?: Record<string, unknown>) => {
    if (LEVEL_PRIORITY[msgLevel] > minPriority) return;
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level: msgLevel,
      message: redactSecrets(message, extraSecrets),
    };
    if (meta && Object.keys(meta).length > 0) {
      entry.meta = sanitizeLogMeta(meta, extraSecrets);
    }
    sink(JSON.stringify(entry));
  };

  return {
    error: (msg, meta) => write('error', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    debug: (msg, meta) => write('debug', msg, meta),
  };
}
