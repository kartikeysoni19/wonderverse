/**
 * Manual live smoke-test & accent/language evaluation script for WonderVerse.
 * Only runs when explicitly invoked via `npm run test-tts`.
 * Never called automatically during build or unit tests.
 */
import { createRuntime, type WonderVerseRuntime } from './runtime.js';
import type { ApprovedEmotion, SupportedLanguage } from './validation/schemas.js';

export const HINDI_TEST_SENTENCES = [
  'नमस्ते! आपका स्वागत है। आज हम WonderVerse के बारे में जानेंगे।',
  'आप कैसे हैं? उम्मीद है कि आपका दिन अच्छा जा रहा होगा।',
  'मुझे लगता है कि यह एक बहुत अच्छा विचार है।',
  'चलिए, अब हम अगले विषय पर बात करते हैं।',
  'अगर आपको कोई समस्या आती है, तो आप मुझसे पूछ सकते हैं।',
  'आज मौसम बहुत अच्छा है और बाहर घूमने का मन कर रहा है।',
  'मेहनत और लगातार सीखने से ही सफलता मिलती है।',
] as const;

export const HINGLISH_TEST_SENTENCES = [
  'नमस्ते दोस्तों! आज हम एक नया project शुरू करने वाले हैं।',
  'मुझे इस feature को थोड़ा और improve करना है।',
  'आप tension मत लीजिए, हम इसे step by step समझेंगे।',
  'आज मैंने कुछ नए AI tools explore किए हैं।',
  'अगर आपको कोई doubt है, तो please मुझे बताइए।',
  'यह काफी interesting है, लेकिन हमें इसकी testing भी करनी होगी।',
] as const;

interface TestCaseSpec {
  label: string;
  text: string;
  language: SupportedLanguage;
  emotion: ApprovedEmotion;
  indianEnglishAccentOverride?: boolean;
}

async function runPacedCases(runtime: WonderVerseRuntime, cases: TestCaseSpec[]): Promise<void> {
  for (const tc of cases) {
    const gate = runtime.limiter.checkCanDispatch();
    if (!gate.allowed) {
      if (gate.errorCategory === 'DAILY_QUOTA_EXHAUSTED') {
        console.error(`Stopping suite: ${gate.reason}`);
        return;
      }
      const waitSec = (gate.retryAfterSeconds ?? 15) + 2;
      console.log(`Per-minute rate limit reached. Waiting ${waitSec}s before "${tc.label}"...`);
      await new Promise((r) => setTimeout(r, waitSec * 1000));
    }

    const prevAccent = runtime.config.indianEnglishAccent;
    if (tc.indianEnglishAccentOverride !== undefined) {
      runtime.config.indianEnglishAccent = tc.indianEnglishAccentOverride;
    }

    try {
      console.log(`\nRunning ${tc.label}...`);
      const res = await runtime.controller.generateVoice({
        text: tc.text,
        language: tc.language,
        emotion: tc.emotion,
        outputFormat: 'mp3',
      });
      console.log(
        JSON.stringify(
          {
            label: tc.label,
            status: res.job.status,
            audioFileRef: res.job.audioFileRef,
            durationSeconds: res.job.durationSeconds,
            deduplicated: res.deduplicated,
            errorCategory: res.job.errorCategory,
            message: res.message,
          },
          null,
          2,
        ),
      );
    } finally {
      runtime.config.indianEnglishAccent = prevAccent;
    }
  }
}

async function runLiveTest(): Promise<void> {
  const runtime = createRuntime();
  try {
    console.log('1. Testing OpenRouter connection (no TTS quota spent)...');
    const conn = await runtime.provider.testConnection();
    console.log(JSON.stringify(conn, null, 2));

    if (!conn.connected) {
      console.error('Connection test failed. Aborting live generation.');
      process.exitCode = 1;
      return;
    }

    console.log('2. Checking current usage...');
    console.log(JSON.stringify(runtime.limiter.getUsageSnapshot(), null, 2));

    const args = process.argv.slice(2);

    if (args.includes('--compare-indian-english')) {
      const sampleText =
        'Good morning everyone! Welcome to WonderVerse. Let us walk through today’s project update step by step.';
      await runPacedCases(runtime, [
        {
          label: 'A/B Baseline (WITHOUT Indian English instruction)',
          text: sampleText,
          language: 'English',
          emotion: 'Neutral',
          indianEnglishAccentOverride: false,
        },
        {
          label: 'A/B Variant (WITH concise Indian English instruction)',
          text: sampleText,
          language: 'English',
          emotion: 'Neutral',
          indianEnglishAccentOverride: true,
        },
      ]);
      return;
    }

    if (args.includes('--hindi-suite')) {
      await runPacedCases(
        runtime,
        HINDI_TEST_SENTENCES.map((text, idx) => ({
          label: `Hindi #${idx + 1}`,
          text,
          language: 'Hindi',
          emotion: 'Neutral',
        })),
      );
      return;
    }

    if (args.includes('--hinglish-suite')) {
      await runPacedCases(
        runtime,
        HINGLISH_TEST_SENTENCES.map((text, idx) => ({
          label: `Hinglish #${idx + 1}`,
          text,
          language: 'Hinglish',
          emotion: 'Neutral',
        })),
      );
      return;
    }

    if (args.includes('--styles-suite')) {
      await runPacedCases(runtime, [
        {
          label: 'Style 1: Normal conversational Hindi',
          text: HINDI_TEST_SENTENCES[0],
          language: 'Hindi',
          emotion: 'Neutral',
        },
        {
          label: 'Style 2: Natural Indian English',
          text: 'Hello! Today we are reviewing the new WonderVerse voice pipeline together.',
          language: 'English',
          emotion: 'Neutral',
        },
        {
          label: 'Style 3: Hindi-English mixed conversation',
          text: HINGLISH_TEST_SENTENCES[0],
          language: 'Hinglish',
          emotion: 'Neutral',
        },
        {
          label: 'Style 4: Calm and friendly',
          text: '[calm] Welcome to WonderVerse! Take your time and let us know if you need anything.',
          language: 'English',
          emotion: 'Calm',
        },
        {
          label: 'Style 5: Excited and energetic',
          text: '[excited] We have something amazing to share with you today!',
          language: 'English',
          emotion: 'Excited',
        },
        {
          label: 'Style 6: Professional presentation style',
          text: 'Welcome to the quarterly product briefing. Here are the key milestones we achieved this week.',
          language: 'English',
          emotion: 'Professional',
        },
      ]);
      return;
    }

    if (args.includes('--verify-targeted')) {
      // Minimal quota-conscious verification across A/B Indian English, Hindi, Hinglish, and Professional style
      const sampleEnglish =
        'Good morning everyone! Welcome to WonderVerse. Let us walk through today’s project update step by step.';
      await runPacedCases(runtime, [
        {
          label: 'A/B Baseline (WITHOUT Indian English instruction)',
          text: sampleEnglish,
          language: 'English',
          emotion: 'Neutral',
          indianEnglishAccentOverride: false,
        },
        {
          label: 'A/B Variant (WITH concise Indian English instruction)',
          text: sampleEnglish,
          language: 'English',
          emotion: 'Neutral',
          indianEnglishAccentOverride: true,
        },
        {
          label: 'Hindi #1 (Devanagari, no English accent tag)',
          text: HINDI_TEST_SENTENCES[0],
          language: 'Hindi',
          emotion: 'Neutral',
        },
        {
          label: 'Hinglish #1 (Code-switching)',
          text: HINGLISH_TEST_SENTENCES[0],
          language: 'Hinglish',
          emotion: 'Neutral',
        },
        {
          label: 'Professional Indian English',
          text: 'Welcome to the quarterly product briefing. Here are the key milestones we achieved this week.',
          language: 'English',
          emotion: 'Professional',
        },
      ]);
      return;
    }

    if (!args.includes('--generate')) {
      console.log(
        'Flags: --generate | --compare-indian-english | --hindi-suite | --hinglish-suite | --styles-suite | --verify-targeted',
      );
      return;
    }

    console.log('3. Generating a short English test voiceover...');
    const res = await runtime.controller.generateVoice({
      text: 'Welcome to WonderVerse. Free-tier voice generation is online.',
      language: 'English',
      emotion: 'Calm',
      outputFormat: 'mp3',
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    runtime.close();
  }
}

runLiveTest().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
