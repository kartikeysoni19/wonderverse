import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { LOCKED_MODEL_ID } from '../../src/config/index.js';
import { createHttpMcpServer } from '../../src/server/http.js';
import { createSignedAudioToken } from '../../src/security/auth.js';
import {
  cleanupTempDir,
  createTempTestDir,
  createTestRuntime,
  createValidMp3Buffer,
} from '../helpers/test-env.js';

describe('Integration Tests (Generation, Idempotency, Voices & HTTP MCP)', () => {
  it('generates valid English, Hindi, and Hinglish MP3s and deduplicates identical requests', async () => {
    const tempDir = createTempTestDir();
    const validMp3 = createValidMp3Buffer(6);
    let providerCalls = 0;

    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async (_url, init) => {
        providerCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          model: string;
          response_format: string;
          voice?: string;
        };
        assert.equal(body.model, LOCKED_MODEL_ID);
        assert.equal(body.response_format, 'mp3');
        assert.equal('voice' in body, false);
        return new Response(new Uint8Array(validMp3), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      },
    });

    try {
      const en = await runtime.controller.generateVoice({
        text: 'Welcome to WonderVerse.',
        language: 'English',
        emotion: 'Inspiring',
        outputFormat: 'mp3',
      });
      assert.equal(en.job.status, 'COMPLETED');
      assert.equal(en.deduplicated, false);
      assert.ok(en.job.audioFileRef?.endsWith('.mp3'));

      // Duplicate request -> idempotent hit, zero extra provider call
      const enDup = await runtime.controller.generateVoice({
        text: 'Welcome to WonderVerse.',
        language: 'English',
        emotion: 'Inspiring',
        outputFormat: 'mp3',
      });
      assert.equal(enDup.deduplicated, true);
      assert.equal(enDup.job.jobId, en.job.jobId);
      assert.equal(providerCalls, 1);

      // Hindi
      const hi = await runtime.controller.generateVoice({
        text: 'नमस्ते, वंडरवर्स में आपका स्वागत है।',
        language: 'Hindi',
        emotion: 'Emotional',
        outputFormat: 'mp3',
      });
      assert.equal(hi.job.status, 'COMPLETED');

      // Hinglish
      const hinglish = await runtime.controller.generateVoice({
        text: 'Aaj hum ek amazing kahani sunenge!',
        language: 'Hinglish',
        emotion: 'Excited',
        outputFormat: 'mp3',
      });
      assert.equal(hinglish.job.status, 'COMPLETED');
      assert.equal(providerCalls, 3);
      assert.equal(runtime.limiter.getUsageSnapshot().successfulToday, 3);
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('reports accurately when provider does not publish a voice list', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            data: [{ id: LOCKED_MODEL_ID, name: 'Fish Audio S3 Pro Free' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    try {
      const voices = await runtime.provider.listVerifiedVoices();
      assert.equal(voices.modelAvailable, true);
      assert.equal(voices.voicesPublishedByProvider, false);
      assert.deepEqual(voices.voices, []);
      assert.ok(voices.warning?.includes('does not publish'));
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('serves authenticated MCP Streamable HTTP tools/list and voice_check_usage', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({ tempDir });
    const httpServer = createHttpMcpServer(runtime);

    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address() as { port: number };
      const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${runtime.config.mcpAuthToken}`,
      };

      const listRes = await fetch(mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.ok(listText.includes('voice_generate'));
      assert.ok(listText.includes('voice_check_status'));
      assert.ok(listText.includes('voice_get_audio'));
      assert.ok(listText.includes('voice_check_usage'));
      assert.ok(listText.includes('voice_list_voices'));
      assert.ok(listText.includes('voice_test_connection'));

      const usageRes = await fetch(mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'voice_check_usage', arguments: {} },
        }),
      });
      assert.equal(usageRes.status, 200);
      const usageText = await usageRes.text();
      assert.ok(usageText.includes('dailyLimit'));
      assert.ok(usageText.includes('perMinuteLimit'));
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('supports OAuth 2.1 DCR + PKCE flow and signed audio download URLs', async () => {
    const tempDir = createTempTestDir();
    const validMp3 = createValidMp3Buffer(5);
    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () =>
        new Response(new Uint8Array(validMp3), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        }),
    });
    const httpServer = createHttpMcpServer(runtime);

    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. OAuth discovery metadata
      const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      assert.equal(metaRes.status, 200);

      // 2. Dynamic Client Registration
      const regRes = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { client_id: string };

      // 3. PKCE S256 Authorization
      const codeVerifier = 'wonderverse-pkce-verifier-string-1234567890';
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

      const authRes = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: regJson.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          state: 'xyz',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          passphrase: runtime.config.mcpAuthToken!,
        }),
      });
      assert.equal(authRes.status, 302);
      const location = new URL(authRes.headers.get('location')!);
      const code = location.searchParams.get('code')!;
      assert.ok(code.length > 10);

      // 4. Token Exchange
      const tokRes = await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: regJson.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_verifier: codeVerifier,
        }),
      });
      assert.equal(tokRes.status, 200);
      const tokJson = (await tokRes.json()) as { access_token: string };

      // 5. Call MCP voice_generate using the OAuth access token
      const genRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${tokJson.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'voice_generate',
            arguments: {
              text: 'Welcome to WonderVerse. Every story has a voice.',
              language: 'English',
              emotion: 'Calm',
              outputFormat: 'mp3',
            },
          },
        }),
      });
      assert.equal(genRes.status, 200);
      const genBody = await genRes.text();
      assert.ok(genBody.includes('downloadUrl'));

      // Extract filename and verify signed /audio/:filename download
      const match = /wv_[a-zA-Z0-9_-]+\.mp3/.exec(genBody);
      assert.ok(match);
      const filename = match[0];

      const token = createSignedAudioToken(filename, runtime.config.mcpAuthToken!, 60);
      const audioRes = await fetch(`${baseUrl}/audio/${filename}?token=${token}`);
      assert.equal(audioRes.status, 200);
      assert.equal(audioRes.headers.get('content-type'), 'audio/mpeg');
      const downloaded = Buffer.from(await audioRes.arrayBuffer());
      assert.deepEqual(downloaded, validMp3);

      // Tampered token rejected
      const badAudioRes = await fetch(`${baseUrl}/audio/${filename}?token=0.invalid`);
      assert.equal(badAudioRes.status, 401);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('supports multiple independent Claude accounts using the same MCP_AUTH_TOKEN', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({ tempDir });
    const httpServer = createHttpMcpServer(runtime);

    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const connectAccount = async (verifierSeed: string, passphraseInput: string) => {
        const regRes = await fetch(`${baseUrl}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
        });
        assert.equal(regRes.status, 201);
        const { client_id } = (await regRes.json()) as { client_id: string };

        const codeVerifier = `${verifierSeed}-verifier-0123456789abcdef`;
        const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

        const authRes = await fetch(`${baseUrl}/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            state: `state-${verifierSeed}`,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            passphrase: passphraseInput,
          }),
        });
        assert.equal(authRes.status, 302);
        const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

        const tokRes = await fetch(`${baseUrl}/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id,
            redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
            code_verifier: codeVerifier,
          }),
        });
        assert.equal(tokRes.status, 200);
        const { access_token } = (await tokRes.json()) as { access_token: string };
        return access_token;
      };

      const tokenA = await connectAccount('account-a', runtime.config.mcpAuthToken!);
      const tokenB = await connectAccount('account-b', `  Bearer "${runtime.config.mcpAuthToken!}"  `);
      assert.notEqual(tokenA, tokenB);

      // Both accounts can call /mcp independently
      for (const tok of [tokenA, tokenB]) {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${tok}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        assert.equal(res.status, 200);
      }

      // Wrong passphrase still returns 401
      const badAuth = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'wv_client_fake',
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: 'abc',
          code_challenge_method: 'S256',
          passphrase: 'definitely-wrong-token',
        }),
      });
      assert.equal(badAuth.status, 401);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('mixes procedural wind ambience and warm_deep pitch locally with FFmpeg', async () => {
    const { execFileSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { mixVoiceWithAmbience } = await import('../../src/audio/mix.js');

    const tempDir = createTempTestDir();
    const rawTonePath = path.join(tempDir, 'tone.mp3');
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1', '-c:a', 'libmp3lame', rawTonePath],
      { windowsHide: true },
    );
    const validMp3 = fs.readFileSync(rawTonePath);

    // Direct mixer verification
    const mixRes = await mixVoiceWithAmbience({
      voicePath: rawTonePath,
      ambienceDir: path.join(tempDir, 'ambience'),
      ambience: 'wind',
      ambienceLevel: 'low',
      pitch: 'warm_deep',
    });
    assert.equal(mixRes.applied, true);
    assert.equal(mixRes.usedProceduralAmbience, true);
    assert.ok(fs.existsSync(mixRes.outputPath));

    const runtime = createTestRuntime({
      tempDir,
      configOverrides: { ffprobePath: 'ffprobe' },
      fetchFn: async () =>
        new Response(new Uint8Array(validMp3), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        }),
    });

    try {
      const res = await runtime.controller.generateVoice({
        text: 'A cold wind blew through the quiet valley.',
        language: 'English',
        emotion: 'Suspenseful',
        outputFormat: 'mp3',
        ambience: 'wind',
        ambienceLevel: 'low',
        pitch: 'warm_deep',
      });
      assert.equal(res.job.status, 'COMPLETED');
      assert.ok(res.job.audioFileRef?.endsWith('.mp3'));
      const savedBytes = await runtime.storage.readAudio(res.job.audioFileRef!);
      assert.ok(savedBytes.length > 0);
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });
});
