import { z } from 'zod';

export const SUPPORTED_LANGUAGES = ['English', 'Hindi', 'Hinglish'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const APPROVED_EMOTIONS = [
  'Curious',
  'Suspenseful',
  'Inspiring',
  'Serious',
  'Emotional',
  'Calm',
  'Excited',
  'Whispering',
  'Professional',
  'Neutral',
] as const;
export type ApprovedEmotion = (typeof APPROVED_EMOTIONS)[number];

export const SUPPORTED_OUTPUT_FORMATS = ['mp3'] as const;
export type SupportedOutputFormat = (typeof SUPPORTED_OUTPUT_FORMATS)[number];

export const SUPPORTED_AMBIENCE = [
  'none',
  'wind',
  'rain',
  'forest',
  'fireplace',
  'suspense',
] as const;
export type SupportedAmbience = (typeof SUPPORTED_AMBIENCE)[number];

export const AMBIENCE_LEVELS = ['low', 'medium'] as const;
export type AmbienceLevel = (typeof AMBIENCE_LEVELS)[number];

export const VOICE_PITCH_PRESETS = ['normal', 'warm_deep', 'bright'] as const;
export type VoicePitchPreset = (typeof VOICE_PITCH_PRESETS)[number];

const PATH_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)|[\0]/;

export const SafeAudioFilenameSchema = z
  .string()
  .trim()
  .min(5)
  .max(128)
  .regex(/^wv_[a-zA-Z0-9_-]+\.mp3$/, 'Invalid internal audio filename.')
  .refine((val) => !PATH_TRAVERSAL_PATTERN.test(val), 'Path traversal detected.');

export const JobIdSchema = z.string().uuid('Invalid job ID format. Expected UUID.');

/**
 * Normalizes case-insensitive language or emotion strings to canonical values,
 * while strictly rejecting any unapproved values.
 */
function canonicalizeEnum<T extends readonly string[]>(
  allowed: T,
  label: string,
) {
  return z.string().trim().transform((val, ctx): T[number] => {
    const match = allowed.find((item) => item.toLowerCase() === val.toLowerCase());
    if (!match) {
      ctx.addIssue({
        code: 'custom',
        message: `Unsupported ${label}: "${val}". Allowed values: ${allowed.join(', ')}.`,
      });
      return z.NEVER;
    }
    return match;
  });
}

export function createVoiceGenerateSchema(maxTextLength: number) {
  return z
    .object({
      text: z
        .string()
        .transform((s) => s.trim())
        .refine((s) => s.length > 0, 'Script text must not be empty.')
        .refine(
          (s) => s.length <= maxTextLength,
          `Script text exceeds maximum allowed length of ${maxTextLength} characters.`,
        ),
      language: canonicalizeEnum(SUPPORTED_LANGUAGES, 'language'),
      emotion: canonicalizeEnum(APPROVED_EMOTIONS, 'emotion'),
      outputFormat: canonicalizeEnum(SUPPORTED_OUTPUT_FORMATS, 'outputFormat').default('mp3'),
      ambience: canonicalizeEnum(SUPPORTED_AMBIENCE, 'ambience').default('none'),
      ambienceLevel: canonicalizeEnum(AMBIENCE_LEVELS, 'ambienceLevel').default('low'),
      pitch: canonicalizeEnum(VOICE_PITCH_PRESETS, 'pitch').default('normal'),
    })
    .strict();
}

export type VoiceGenerateInput = {
  text: string;
  language: SupportedLanguage;
  emotion: ApprovedEmotion;
  outputFormat: SupportedOutputFormat;
  ambience: SupportedAmbience;
  ambienceLevel: AmbienceLevel;
  pitch: VoicePitchPreset;
};

const APPROVED_EMOTION_SET = new Set(APPROVED_EMOTIONS.map((e) => e.toLowerCase()));
const APPROVED_PROSODY_TAGS = new Set(['whisper', 'soft', 'fast', 'slow', 'emphasis']);

/**
 * Formats user script with optional Indian English natural-language instruction,
 * approved Fish Audio S3 Pro square-bracket emotion cues, and safe scoped prosody tags.
 *
 * - Preserves approved inline emotion tags (e.g., [calm], [excited], [whispering]).
 * - Preserves safe S3 Pro prosody tags (<whisper>, <soft>, <fast>, <slow>, <emphasis>).
 * - Strips unapproved arbitrary square-bracket or XML-style tags for safety.
 * - Never invents unsupported API parameters; embeds directions directly in `input`.
 */
export function formatScriptWithEmotion(
  text: string,
  emotion: ApprovedEmotion,
  options?: {
    language?: SupportedLanguage;
    indianEnglishAccent?: boolean;
    accentInstruction?: string;
  },
): string {
  const sanitizedText = text
    .replace(/\[([^\]]{1,64})\]/g, (_full, inner: string) => {
      const normalized = inner.trim().toLowerCase();
      return APPROVED_EMOTION_SET.has(normalized) ? `[${normalized}]` : '';
    })
    .replace(/<(\/?)([a-zA-Z0-9_-]{1,32})>/g, (_full, slash: string, tagName: string) => {
      const normalized = tagName.trim().toLowerCase();
      return APPROVED_PROSODY_TAGS.has(normalized) ? `<${slash}${normalized}>` : '';
    })
    .replace(/\s+/g, ' ')
    .trim();

  // Ensure there is actual spoken content beyond emotion/prosody tags
  const spokenOnly = sanitizedText
    .replace(/\[[^\]]+\]/g, '')
    .replace(/<\/?[a-z]+>/g, '')
    .trim();
  if (!spokenOnly) {
    throw new Error('Script text must contain spoken content after tag sanitization.');
  }

  const parts: string[] = [];

  const shouldApplyIndianEnglish =
    Boolean(options?.indianEnglishAccent) &&
    Boolean(options?.accentInstruction?.trim()) &&
    (options?.language === undefined || options.language === 'English');

  if (shouldApplyIndianEnglish && options?.accentInstruction) {
    const cleanInstruction = options.accentInstruction.replace(/[\[\]]/g, '').trim();
    parts.push(`[${cleanInstruction}]`);
  }

  const startsWithApprovedTag = /^\[[a-z]+\]/i.test(sanitizedText);
  if (!startsWithApprovedTag && emotion !== 'Neutral') {
    parts.push(`[${emotion.toLowerCase()}]`);
  }

  parts.push(sanitizedText);
  return parts.join(' ');
}
