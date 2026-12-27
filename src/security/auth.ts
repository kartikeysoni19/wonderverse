import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { LOCKED_MODELS_ENDPOINT, LOCKED_SPEECH_ENDPOINT } from '../config/index.js';

const ALLOWED_OPENROUTER_URLS = new Set<string>([
  LOCKED_SPEECH_ENDPOINT,
  LOCKED_MODELS_ENDPOINT,
]);

/**
 * Validates that a target URL is strictly an allowed HTTPS OpenRouter endpoint.
 * Prevents SSRF and arbitrary URL redirection.
 */
export function assertSafeOpenRouterUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid provider URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Provider URL must use HTTPS.');
  }
  if (parsed.hostname !== 'openrouter.ai') {
    throw new Error('Provider hostname is not in the allowlist.');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('Non-standard HTTPS port is not allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are not allowed.');
  }
  if (!ALLOWED_OPENROUTER_URLS.has(parsed.toString())) {
    throw new Error('Provider endpoint is not in the strict allowlist.');
  }

  return parsed;
}

/**
 * Performs constant-time comparison of two bearer tokens using SHA-256 digests
 * so token length is never leaked via timing side-channels.
 */
export function constantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Creates a short-lived HMAC-SHA256 signed download token bound to a specific filename.
 */
export function createSignedAudioToken(
  filename: string,
  secret: string,
  ttlSeconds = 900,
  nowMs = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const payload = `${filename}:${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
  return `${exp}.${sig}`;
}

/**
 * Verifies a short-lived HMAC-SHA256 audio download token for a specific filename.
 */
export function verifySignedAudioToken(
  filename: string,
  token: string | undefined,
  secret: string | undefined,
  nowMs = Date.now(),
): { valid: boolean; reason?: string } {
  if (!secret) {
    return { valid: false, reason: 'Server auth secret not configured.' };
  }
  if (!token) {
    return { valid: false, reason: 'Missing download token.' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Malformed download token.' };
  }
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || Math.floor(nowMs / 1000) > exp) {
    return { valid: false, reason: 'Download link has expired.' };
  }
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${filename}:${exp}`, 'utf8')
    .digest('base64url');
  if (!constantTimeTokenMatch(parts[1], expectedSig)) {
    return { valid: false, reason: 'Invalid download token signature.' };
  }
  return { valid: true };
}

/**
 * Extracts and verifies the Authorization: Bearer <token> header from an HTTP request.
 * Supports either the configured MCP_AUTH_TOKEN or a signed OAuth 2.1 access token.
 */
export function verifyBearerAuthHeader(
  authHeader: string | undefined,
  expectedToken: string | undefined,
  extraVerifier?: (token: string) => boolean,
): { authorized: boolean; reason?: string } {
  if (!expectedToken) {
    return {
      authorized: false,
      reason: 'Server MCP_AUTH_TOKEN is not configured; remote access is disabled.',
    };
  }
  if (!authHeader) {
    return { authorized: false, reason: 'Missing Authorization header.' };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return { authorized: false, reason: 'Invalid Authorization header format. Expected Bearer token.' };
  }

  if (constantTimeTokenMatch(match[1], expectedToken)) {
    return { authorized: true };
  }

  if (extraVerifier && extraVerifier(match[1])) {
    return { authorized: true };
  }

  return { authorized: false, reason: 'Invalid bearer token.' };
}

const TRUSTED_CLAUDE_ORIGINS = new Set<string>([
  'https://claude.ai',
  'https://claude.com',
]);

/**
 * Validates the HTTP Origin header to mitigate DNS rebinding and unauthorized browser requests.
 * Allows:
 * - Requests without Origin (non-browser MCP clients, still protected by Bearer/OAuth auth)
 * - Explicitly configured ALLOWED_ORIGINS
 * - Verified Claude web origins (https://claude.ai, https://claude.com)
 * - The server's own public/tunnel origin (for same-origin OAuth /authorize form POSTs)
 * - Loopback origins (localhost, 127.0.0.1, [::1])
 */
export function isAllowedOrigin(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  serverOrigin?: string,
): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }
  if (allowedOrigins.includes(origin)) {
    return true;
  }
  if (TRUSTED_CLAUDE_ORIGINS.has(origin)) {
    return true;
  }
  if (serverOrigin && origin === serverOrigin) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
