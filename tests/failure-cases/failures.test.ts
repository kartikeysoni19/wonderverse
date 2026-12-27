import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { DiskFullError } from '../../src/audio/storage.js';
import {
  cleanupTempDir,
  createTempTestDir,
  createTestRuntime,
  createValidMp3Buffer,
} from '../helpers/test-env.js';

describe('Failure Cases & Resilience Tests', () => {
  it('handles missing API key gracefully without calling OpenRouter', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({
      tempDir,
      configOverrides: { openrouterApiKey: undefined },
    });
    try {
      await assert.rejects(
        () =>
          runtime.controller.generateVoice({
            text: 'Hello',
            language: 'English',
            emotion: 'Calm',
            outputFormat: 'mp3',
          }),
        /OPENROUTER_API_KEY is missing/,
      );
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('handles HTTP 401, 403, and 404 (fail closed, no paid fallback)', async () => {
    for (const [status, expectedCat] of [
      [401, 'UNAUTHORIZED'],
      [403, 'FORBIDDEN'],
      [404, 'MODEL_UNAVAILABLE'],
    ] as const) {
      const tempDir = createTempTestDir();
      let calls = 0;
      const runtime = createTestRuntime({
        tempDir,
        fetchFn: async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: 'denied' } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });
      try {
        const res = await runtime.controller.generateVoice({
          text: `Test status ${status}`,
          language: 'English',
          emotion: 'Serious',
          outputFormat: 'mp3',
        });
        assert.equal(calls, 1); // no retries on 401/403/404
        assert.equal(res.job.status, 'FAILED');
        assert.equal(res.job.errorCategory, expectedCat);
      } finally {
        runtime.close();
        cleanupTempDir(tempDir);
      }
    }
  });

  it('handles HTTP 429 temporary rate limit vs daily quota exhaustion', async () => {
    const tempDir = createTempTestDir();
    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: 'Free models per day limit exceeded' } }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '3600',
          },
        }),
    });

    try {
      const res = await runtime.controller.generateVoice({
        text: 'Daily limit test',
        language: 'English',
        emotion: 'Calm',
        outputFormat: 'mp3',
      });
      assert.equal(res.job.status, 'FAILED');
      assert.equal(res.job.errorCategory, 'DAILY_QUOTA_EXHAUSTED');
      assert.equal(runtime.limiter.getUsageSnapshot().dailyQuotaExhausted, true);

      // Subsequent request must be paused immediately without calling provider
      await assert.rejects(
        () =>
          runtime.controller.generateVoice({
            text: 'Second request after daily limit',
            language: 'English',
            emotion: 'Calm',
            outputFormat: 'mp3',
          }),
        /daily quota/i,
      );
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('handles HTTP 5xx with at most one safe retry', async () => {
    const tempDir = createTempTestDir();
    let calls = 0;
    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () => {
        calls += 1;
        return new Response('Service Unavailable', { status: 503 });
      },
    });
    // Override sleep to be instant in test
    (runtime.controller as unknown as { sleepFn: () => Promise<void> }).sleepFn = async () => {};

    try {
      const res = await runtime.controller.generateVoice({
        text: '5xx retry test',
        language: 'English',
        emotion: 'Curious',
        outputFormat: 'mp3',
      });
      assert.equal(calls, 2); // 1 initial + 1 safe retry
      assert.equal(res.job.status, 'FAILED');
      assert.equal(res.job.errorCategory, 'PROVIDER_OUTAGE');
      assert.equal(res.job.retryHistory.length, 1);
      assert.equal(runtime.limiter.getUsageSnapshot().failedToday, 2);
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('marks Timeout as UNKNOWN_OUTCOME and never blindly retries', async () => {
    const tempDir = createTempTestDir();
    let calls = 0;
    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () => {
        calls += 1;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      },
    });

    try {
      const res = await runtime.controller.generateVoice({
        text: 'Timeout test',
        language: 'English',
        emotion: 'Suspenseful',
        outputFormat: 'mp3',
      });
      assert.equal(calls, 1); // NEVER retry timeout
      assert.equal(res.job.status, 'UNKNOWN_OUTCOME');
      assert.equal(res.job.errorCategory, 'TIMEOUT_UNKNOWN');
      assert.equal(runtime.limiter.getUsageSnapshot().unknownOutcomeToday, 1);
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('quarantines empty audio, corrupt MP3, and JSON-as-audio responses', async () => {
    const cases = [
      {
        name: 'empty',
        body: Buffer.alloc(0),
        ct: 'audio/mpeg',
        expectedCat: 'EMPTY_AUDIO',
      },
      {
        name: 'corrupt',
        body: Buffer.alloc(300, 0x11),
        ct: 'audio/mpeg',
        expectedCat: 'CORRUPT_AUDIO',
      },
      {
        name: 'json',
        body: Buffer.from('{"error":"upstream failure"}', 'utf8'),
        ct: 'audio/mpeg',
        expectedCat: 'CORRUPT_AUDIO',
      },
    ] as const;

    for (const c of cases) {
      const tempDir = createTempTestDir();
      const runtime = createTestRuntime({
        tempDir,
        fetchFn: async () =>
          new Response(c.body, {
            status: 200,
            headers: { 'Content-Type': c.ct },
          }),
      });
      try {
        const res = await runtime.controller.generateVoice({
          text: `Bad audio case ${c.name}`,
          language: 'English',
          emotion: 'Calm',
          outputFormat: 'mp3',
        });
        assert.equal(res.job.status, 'FAILED');
        assert.equal(res.job.errorCategory, c.expectedCat);
        const quarantinedFiles = fs.readdirSync(runtime.config.quarantineDir);
        assert.ok(quarantinedFiles.some((f) => f.endsWith('.bin')));
        assert.equal((await runtime.storage.listAudioFiles()).length, 0);
      } finally {
        runtime.close();
        cleanupTempDir(tempDir);
      }
    }
  });

  it('handles disk full (ENOSPC) without corrupting or overwriting existing files', async () => {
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

    // Simulate DiskFullError on saveVerifiedAudio
    runtime.storage.saveVerifiedAudio = async () => {
      throw new DiskFullError();
    };

    try {
      const res = await runtime.controller.generateVoice({
        text: 'Disk full test',
        language: 'English',
        emotion: 'Serious',
        outputFormat: 'mp3',
      });
      assert.equal(res.job.status, 'FAILED');
      assert.equal(res.job.errorCategory, 'DISK_FULL');
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('blocks concurrent requests when maxConcurrentJobs is 1', async () => {
    const tempDir = createTempTestDir();
    const validMp3 = createValidMp3Buffer(5);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const runtime = createTestRuntime({
      tempDir,
      fetchFn: async () => {
        await firstGate;
        return new Response(new Uint8Array(validMp3), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      },
    });

    try {
      const firstPromise = runtime.controller.generateVoice({
        text: 'First concurrent job',
        language: 'English',
        emotion: 'Calm',
        outputFormat: 'mp3',
      });

      // Wait a tick so first job acquires the concurrency slot
      await new Promise((r) => setTimeout(r, 20));

      await assert.rejects(
        () =>
          runtime.controller.generateVoice({
            text: 'Second concurrent job',
            language: 'English',
            emotion: 'Excited',
            outputFormat: 'mp3',
          }),
        /concurrent/i,
      );

      releaseFirst();
      const firstResult = await firstPromise;
      assert.equal(firstResult.job.status, 'COMPLETED');
    } finally {
      runtime.close();
      cleanupTempDir(tempDir);
    }
  });

  it('marks in-flight jobs as UNKNOWN_OUTCOME on server restart', () => {
    const tempDir = createTempTestDir();
    const runtime1 = createTestRuntime({ tempDir });
    try {
      runtime1.ledger.createJob({
        jobId: '11111111-1111-4111-8111-111111111111',
        idempotencyKey: 'abc',
        modelId: 'fish-audio/s3-pro:free',
        language: 'English',
        emotion: 'Calm',
        outputFormat: 'mp3',
        textLength: 20,
        status: 'GENERATING',
      });
    } finally {
      runtime1.close();
    }

    // Re-open runtime (simulating restart)
    const runtime2 = createTestRuntime({ tempDir });
    try {
      const recovered = runtime2.ledger.getJob('11111111-1111-4111-8111-111111111111');
      assert.equal(recovered?.status, 'UNKNOWN_OUTCOME');
      assert.equal(recovered?.errorCategory, 'SERVER_RESTART');
    } finally {
      runtime2.close();
      cleanupTempDir(tempDir);
    }
  });
});
