import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AmbienceLevel,
  SupportedAmbience,
  VoicePitchPreset,
} from '../validation/schemas.js';

const execFileAsync = promisify(execFile);

export interface AudioMixOptions {
  voicePath: string;
  ambienceDir: string;
  ambience: SupportedAmbience;
  ambienceLevel: AmbienceLevel;
  pitch: VoicePitchPreset;
  ffmpegPath?: string;
}

export interface AudioMixResult {
  applied: boolean;
  outputPath: string;
  usedProceduralAmbience: boolean;
  skippedReason?: string;
}

/**
 * Post-processes verified TTS audio with optional voice pitch/EQ shaping
 * and background ambience (from data/ambience/ or procedural FFmpeg synthesis)
 * using auto-ducking (sidechaincompress) so speech remains clear.
 */
export async function mixVoiceWithAmbience(options: AudioMixOptions): Promise<AudioMixResult> {
  if (options.ambience === 'none' && options.pitch === 'normal') {
    return {
      applied: false,
      outputPath: options.voicePath,
      usedProceduralAmbience: false,
    };
  }

  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const outPath = `${options.voicePath}.mixed.${crypto.randomUUID()}.mp3`;

  const voiceFilter = buildVoiceFilter(options.pitch);
  const customAmbienceFile =
    options.ambience !== 'none'
      ? findCustomAmbienceFile(options.ambienceDir, options.ambience)
      : null;

  const args: string[] = ['-y', '-i', options.voicePath];
  let usedProceduralAmbience = false;

  if (options.ambience !== 'none') {
    if (customAmbienceFile) {
      args.push('-stream_loop', '-1', '-i', customAmbienceFile);
    } else {
      usedProceduralAmbience = true;
      args.push('-f', 'lavfi', '-i', buildProceduralAmbienceSource(options.ambience));
    }

    const bgGain = options.ambienceLevel === 'medium' ? '0.24' : '0.12';
    // Voice normalized + split for sidechain ducking; ambience ducked under voice and faded in
    const filterComplex = [
      `[0:a]${voiceFilter},loudnorm=I=-16:TP=-1.5:LRA=11,asplit=2[vmain][vsc]`,
      `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${bgGain},afade=t=in:st=0:d=0.4[bg]`,
      `[bg][vsc]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=350[bgduck]`,
      `[vmain]aformat=sample_rates=44100:channel_layouts=stereo[vout]`,
      `[vout][bgduck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[out]`,
    ].join(';');

    args.push('-filter_complex', filterComplex, '-map', '[out]');
  } else {
    // Pitch/EQ shaping only
    args.push('-af', `${voiceFilter},loudnorm=I=-16:TP=-1.5:LRA=11`);
  }

  args.push('-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', outPath);

  try {
    await execFileAsync(ffmpeg, args, { timeout: 25_000, windowsHide: true });
    return {
      applied: true,
      outputPath: outPath,
      usedProceduralAmbience,
    };
  } catch (err: unknown) {
    try {
      await fs.promises.unlink(outPath);
    } catch {
      // ignore cleanup error
    }
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr?.code === 'ENOENT') {
      return {
        applied: false,
        outputPath: options.voicePath,
        usedProceduralAmbience: false,
        skippedReason: 'ffmpeg binary not found; returning unmixed TTS audio.',
      };
    }
    throw new Error(`FFmpeg audio mixing failed: ${nodeErr?.message ?? 'unknown error'}`);
  }
}

function buildVoiceFilter(pitch: VoicePitchPreset): string {
  if (pitch === 'warm_deep') {
    // Subtle -4% pitch shift (tempo-compensated) + gentle warmth EQ
    return 'aformat=sample_rates=44100,asetrate=44100*0.96,aresample=44100,atempo=1.0417,equalizer=f=180:width_type=o:width=1.2:g=2.5';
  }
  if (pitch === 'bright') {
    // Subtle +4% pitch shift (tempo-compensated) + crisp presence EQ
    return 'aformat=sample_rates=44100,asetrate=44100*1.04,aresample=44100,atempo=0.9615,equalizer=f=3200:width_type=o:width=1.2:g=2.0';
  }
  return 'aformat=sample_rates=44100,highpass=f=70';
}

function findCustomAmbienceFile(ambienceDir: string, ambience: SupportedAmbience): string | null {
  for (const ext of ['.mp3', '.wav', '.ogg']) {
    const candidate = path.join(ambienceDir, `${ambience}${ext}`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildProceduralAmbienceSource(ambience: Exclude<SupportedAmbience, 'none'>): string {
  switch (ambience) {
    case 'wind':
      return 'anoisesrc=color=pink:amplitude=0.45:sample_rate=44100,lowpass=f=520,highpass=f=90,tremolo=f=0.22:d=0.65';
    case 'rain':
      return 'anoisesrc=color=white:amplitude=0.35:sample_rate=44100,bandpass=f=1600:width_type=q:width=0.7,lowpass=f=4200';
    case 'forest':
      return 'anoisesrc=color=pink:amplitude=0.3:sample_rate=44100,bandpass=f=750:width_type=q:width=0.8,tremolo=f=0.15:d=0.45';
    case 'fireplace':
      return 'anoisesrc=color=brown:amplitude=0.5:sample_rate=44100,lowpass=f=380,tremolo=f=3.5:d=0.45';
    case 'suspense':
      return 'sine=frequency=58:sample_rate=44100,tremolo=f=0.35:d=0.5,lowpass=f=180';
  }
}
