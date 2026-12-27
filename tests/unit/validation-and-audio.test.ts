import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateMp3Buffer } from '../../src/audio/verify.js';
import {
  APPROVED_EMOTIONS,
  SUPPORTED_LANGUAGES,
  SafeAudioFilenameSchema,
  createVoiceGenerateSchema,
  formatScriptWithEmotion,
} from '../../src/validation/schemas.js';
import { createValidMp3Buffer } from '../helpers/test-env.js';

describe('Validation & Audio Verification Unit Tests', () => {
  const schema = createVoiceGenerateSchema(1000);

  it('accepts all supported languages (English, Hindi, Hinglish)', () => {
    for (const language of SUPPORTED_LANGUAGES) {
      const parsed = schema.parse({
        text: 'Hello world',
        language,
        emotion: 'Calm',
        outputFormat: 'mp3',
      });
      assert.equal(parsed.language, language);
    }
  });

  it('accepts all approved emotions including Whispering/Neutral and rejects unapproved emotions', () => {
    for (const emotion of APPROVED_EMOTIONS) {
      const parsed = schema.parse({
        text: 'Test narration',
        language: 'English',
        emotion,
        outputFormat: 'mp3',
      });
      assert.equal(parsed.emotion, emotion);
      const formatted = formatScriptWithEmotion('Test narration', parsed.emotion);
      if (emotion === 'Neutral') {
        assert.equal(formatted, 'Test narration');
      } else {
        assert.ok(formatted.startsWith(`[${emotion.toLowerCase()}] `));
      }
    }

    assert.throws(() =>
      schema.parse({
        text: 'Test narration',
        language: 'English',
        emotion: 'Angry',
        outputFormat: 'mp3',
      }),
    );
  });

  it('preserves approved inline emotion tags and embeds Indian English instruction only for English', () => {
    const withAccent = formatScriptWithEmotion('[whispering] Let me tell you a secret.', 'Whispering', {
      language: 'English',
      indianEnglishAccent: true,
      accentInstruction: 'in a natural Indian English accent',
    });
    assert.equal(
      withAccent,
      '[in a natural Indian English accent] [whispering] Let me tell you a secret.',
    );

    const hindiNoEnglishAccent = formatScriptWithEmotion('नमस्ते! आपका स्वागत है।', 'Neutral', {
      language: 'Hindi',
      indianEnglishAccent: true,
      accentInstruction: 'in a natural Indian English accent',
    });
    assert.equal(hindiNoEnglishAccent, 'नमस्ते! आपका स्वागत है।');
  });

  it('strips unauthorized inline control tags while preserving safe S3 Pro prosody tags', () => {
    const formatted = formatScriptWithEmotion(
      '[whisper] <whisper>Quiet</whisper> <fast>now</fast> <hack>bad</hack>',
      'Suspenseful',
    );
    assert.equal(formatted, '[suspenseful] <whisper>Quiet</whisper> <fast>now</fast> bad');
  });

  it('validates ambience, ambienceLevel, and pitch options', () => {
    const parsed = schema.parse({
      text: 'The wind howled across the mountain.',
      language: 'English',
      emotion: 'Suspenseful',
      ambience: 'wind',
      ambienceLevel: 'medium',
      pitch: 'warm_deep',
    });
    assert.equal(parsed.ambience, 'wind');
    assert.equal(parsed.ambienceLevel, 'medium');
    assert.equal(parsed.pitch, 'warm_deep');

    assert.throws(() =>
      schema.parse({
        text: 'Test',
        language: 'English',
        emotion: 'Calm',
        ambience: 'explosion',
      }),
    );
  });

  it('rejects empty and whitespace-only scripts', () => {
    assert.throws(() =>
      schema.parse({
        text: '   \n\t  ',
        language: 'English',
        emotion: 'Calm',
        outputFormat: 'mp3',
      }),
    );
  });

  it('rejects oversized input exceeding maxTextLength', () => {
    const oversized = 'a'.repeat(1001);
    assert.throws(() =>
      schema.parse({
        text: oversized,
        language: 'English',
        emotion: 'Serious',
        outputFormat: 'mp3',
      }),
    );
  });

  it('rejects unsupported output formats', () => {
    assert.throws(() =>
      schema.parse({
        text: 'Hello',
        language: 'English',
        emotion: 'Calm',
        outputFormat: 'wav',
      }),
    );
  });

  it('blocks path traversal in audio filenames', () => {
    assert.equal(SafeAudioFilenameSchema.safeParse('../../etc/passwd').success, false);
    assert.equal(SafeAudioFilenameSchema.safeParse('..\\secret.mp3').success, false);
    assert.equal(SafeAudioFilenameSchema.safeParse('wv_ok.mp3\0.txt').success, false);
    assert.equal(SafeAudioFilenameSchema.safeParse('wv_2026_abc-123.mp3').success, true);
  });

  it('validates real MP3 frame structure and rejects empty/corrupt/JSON buffers', () => {
    const validMp3 = createValidMp3Buffer(6);
    const ok = validateMp3Buffer(validMp3, 'audio/mpeg');
    assert.equal(ok.valid, true);
    assert.ok((ok.estimatedDurationSeconds ?? 0) > 0);

    const empty = validateMp3Buffer(Buffer.alloc(0), 'audio/mpeg');
    assert.equal(empty.valid, false);
    assert.equal(empty.errorCategory, 'EMPTY_AUDIO');

    const jsonBody = validateMp3Buffer(
      Buffer.from('{"error":{"message":"rate limited"}}', 'utf8'),
      'audio/mpeg',
    );
    assert.equal(jsonBody.valid, false);
    assert.equal(jsonBody.errorCategory, 'CORRUPT_AUDIO');

    const badCt = validateMp3Buffer(validMp3, 'application/json');
    assert.equal(badCt.valid, false);
    assert.equal(badCt.errorCategory, 'INVALID_CONTENT_TYPE');

    const randomGarbage = validateMp3Buffer(Buffer.alloc(512, 0x42), 'audio/mpeg');
    assert.equal(randomGarbage.valid, false);
    assert.equal(randomGarbage.errorCategory, 'CORRUPT_AUDIO');
  });
});
