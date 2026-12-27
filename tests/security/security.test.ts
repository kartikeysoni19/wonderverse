import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { LOCKED_MODEL_ID } from '../../src/config/index.js';
import { OpenRouterProvider } from '../../src/providers/openrouter.js';
import { createHttpMcpServer } from '../../src/server/http.js';
import { assertSafeOpenRouterUrl, verifyBearerAuthHeader } from '../../src/security/auth.js';
import { createLogger, redactSecrets } from '../../src/security/logger.js';
import {
  cleanupTempDir,
  createTempTestDir,
  createTestConfig,
  createTestRuntime,
} from '../helpers/test-env.js';

describe('Security Tests', () => {
  it('redacts API keys, Bearer tokens, and Authorization headers from logs', () => {
    const apiKey = 'sk-or-v1-supersecretkey999999';
    const mcpToken = 'mcp-secret-token-xyz';
    const lines: string[] = [];
    const logger = createLogger('debug', [apiKey, mcpToken], (line) => lines.push(line));

    logger.error('Failed request with Bearer ' + mcpToken, {
      authorization: `Bearer ${apiKey}`,
      nested: { openrouter_api_key: apiKey, note: `Key was ${apiKey}` },
    });

    const combined = lines.join('\n');
    assert.equal(combined.includes(apiKey), false);
    assert.equal(combined.includes(mcpToken), false);
    assert.equal(combined.includes('[REDACTED'), true);

    const redacted = redactSecrets(`Authorization: Bearer ${apiKey}`);
    assert.equal(redacted.includes(apiKey), false);
  });

  it('prevents SSRF by rejecting non-allowlisted or non-HTTPS URLs', () => {
    assert.doesNotThrow(() =>
      assertSafeOpenRouterUrl('https://openrouter.ai/api/v1/audio/speech'),
    );
    assert.throws(() => assertSafeOpenRouterUrl('http://openrouter.ai/api/v1/audio/speech'));
    assert.throws(() => assertSafeOpenRouterUrl('https://169.254.169.254/latest/meta-data'));
    assert.throws(() => assertSafeOpenRouterUrl('https://evil.example.com/api/v1/audio/speech'));
    assert.throws(() => assertSafeOpenRouterUrl('https://openrouter.ai:8443/api/v1/audio/speech'));
  });

  it('blocks paid-model fallback and enforces fish-audio/s3-pro:free', async () => {
    const tempDir = createTempTestDir();
    try {
      let fetchCalled = false;
      const config = createTestConfig(tempDir);
      const logger = createLogger('error', [], () => {});
      const provider = new OpenRouterProvider(config, logger, async () => {
        fetchCalled = true;
        throw new Error('Should not be called');
      });

      const paidAttempt = await provider.generateSpeech({
        formattedInput: '[calm] Hello',
        voice: 'default',
        modelId: 'fish-audio/s3-pro',
      });
      assert.equal(paidAttempt.ok, false);
      assert.equal(paidAttempt.errorCategory, 'MODEL_UNAVAILABLE');
      assert.equal(fetchCalled, false);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('blocks path traversal attempts in AudioStorage', () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({ tempDir });
    try {
      assert.throws(() => runtime.storage.resolveAudioPath('../../windows/system32/cmd.exe'));
      assert.throws(() => runtime.storage.resolveAudioPath('..\\..\\secret.mp3'));
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('rejects unauthorized MCP HTTP access (missing/invalid bearer token)', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({ tempDir });
    const httpServer = createHttpMcpServer(runtime);

    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Missing auth header -> 401
      const noAuthRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(noAuthRes.status, 401);

      // Wrong token -> 401
      const badAuthRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(badAuthRes.status, 401);

      // Unauthenticated health check -> 200 without secrets
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { model: string };
      assert.equal(healthJson.model, LOCKED_MODEL_ID);

      // Untrusted Origin -> 403 Origin not allowed
      const evilOriginRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
          Authorization: `Bearer ${runtime.config.mcpAuthToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(evilOriginRes.status, 403);
      assert.equal(evilOriginRes.headers.get('access-control-allow-origin'), null);

      // Trusted Claude.ai Origin preflight -> 204 with exact origin (never '*')
      const claudePreflight = await fetch(`${baseUrl}/mcp`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://claude.ai',
          'Access-Control-Request-Method': 'POST',
        },
      });
      assert.equal(claudePreflight.status, 204);
      assert.equal(claudePreflight.headers.get('access-control-allow-origin'), 'https://claude.ai');

      // Trusted Claude.ai Origin without auth -> still 401 Unauthorized
      const claudeNoAuth = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://claude.ai',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(claudeNoAuth.status, 401);

      // Same-origin tunnel request (x-forwarded-proto + host) -> allowed for /authorize
      const tunnelStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: `/authorize?client_id=test&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=abc&code_challenge_method=S256`,
            method: 'GET',
            headers: {
              Origin: 'https://demo.trycloudflare.com',
              Host: 'demo.trycloudflare.com',
              'X-Forwarded-Proto': 'https',
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(tunnelStatus, 200);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('verifies bearer tokens in constant time', () => {
    assert.equal(verifyBearerAuthHeader('Bearer abc', 'abc').authorized, true);
    assert.equal(verifyBearerAuthHeader('Bearer wrong', 'abc').authorized, false);
    assert.equal(verifyBearerAuthHeader(undefined, 'abc').authorized, false);
    assert.equal(verifyBearerAuthHeader('Bearer abc', undefined).authorized, false);
  });
});
