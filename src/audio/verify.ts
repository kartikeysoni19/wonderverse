import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ErrorCategory } from '../jobs/types.js';

const execFileAsync = promisify(execFile);

export interface AudioVerificationResult {
  valid: boolean;
  errorCategory?: ErrorCategory;
  reason?: string;
  durationSeconds: number | null;
  byteLength: number;
  ffprobeUsed: boolean;
  codec?: string;
}

const REJECTED_CONTENT_TYPE_PATTERNS = [
  /application\/json/i,
  /text\/html/i,
  /text\/plain/i,
  /application\/xml/i,
  /text\/xml/i,
  /application\/problem\+json/i,
];

const ALLOWED_CONTENT_TYPE_PATTERNS = [
  /audio\/mpeg/i,
  /audio\/mp3/i,
  /audio\/x-mpeg/i,
  /application\/octet-stream/i,
];

// Bitrate table for MPEG1 Layer III (kbps)
const MPEG1_L3_BITRATES = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
// Bitrate table for MPEG2 / MPEG2.5 Layer III (kbps)
const MPEG2_L3_BITRATES = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];

const SAMPLE_RATES_MPEG1 = [44100, 48000, 32000, 0];
const SAMPLE_RATES_MPEG2 = [22050, 24000, 16000, 0];
const SAMPLE_RATES_MPEG25 = [11025, 12000, 8000, 0];

/**
 * Validates HTTP content-type and raw buffer structure before accepting an MP3.
 */
export function validateMp3Buffer(
  buffer: Buffer,
  contentTypeHeader?: string | null,
): {
  valid: boolean;
  errorCategory?: ErrorCategory;
  reason?: string;
  estimatedDurationSeconds?: number;
} {
  if (buffer.length === 0) {
    return {
      valid: false,
      errorCategory: 'EMPTY_AUDIO',
      reason: 'Provider returned an empty audio response (0 bytes).',
    };
  }

  if (contentTypeHeader) {
    const normalizedCt = contentTypeHeader.split(';')[0]?.trim() ?? '';
    if (REJECTED_CONTENT_TYPE_PATTERNS.some((re) => re.test(normalizedCt))) {
      return {
        valid: false,
        errorCategory: 'INVALID_CONTENT_TYPE',
        reason: `Provider returned disallowed Content-Type "${normalizedCt}" instead of MP3 audio.`,
      };
    }
    if (
      normalizedCt.length > 0 &&
      !ALLOWED_CONTENT_TYPE_PATTERNS.some((re) => re.test(normalizedCt))
    ) {
      return {
        valid: false,
        errorCategory: 'INVALID_CONTENT_TYPE',
        reason: `Unexpected Content-Type "${normalizedCt}" for MP3 audio.`,
      };
    }
  }

  // Sniff leading text for JSON or HTML error payloads disguised as audio
  const headText = buffer.subarray(0, Math.min(256, buffer.length)).toString('utf8').trimStart();
  if (headText.startsWith('{') || headText.startsWith('[')) {
    return {
      valid: false,
      errorCategory: 'CORRUPT_AUDIO',
      reason: 'Provider returned JSON text instead of binary MP3 audio.',
    };
  }
  if (/^<!doctype\s+html|^<html\b/i.test(headText)) {
    return {
      valid: false,
      errorCategory: 'CORRUPT_AUDIO',
      reason: 'Provider returned HTML instead of binary MP3 audio.',
    };
  }

  if (buffer.length < 64) {
    return {
      valid: false,
      errorCategory: 'CORRUPT_AUDIO',
      reason: `Audio payload too small (${buffer.length} bytes) to be a valid MP3.`,
    };
  }

  let offset = 0;
  // Skip ID3v2 tag if present
  if (
    buffer.length >= 10 &&
    buffer[0] === 0x49 && // 'I'
    buffer[1] === 0x44 && // 'D'
    buffer[2] === 0x33 // '3'
  ) {
    const b6 = buffer[6] ?? 0;
    const b7 = buffer[7] ?? 0;
    const b8 = buffer[8] ?? 0;
    const b9 = buffer[9] ?? 0;
    const tagSize = ((b6 & 0x7f) << 21) | ((b7 & 0x7f) << 14) | ((b8 & 0x7f) << 7) | (b9 & 0x7f);
    offset = 10 + tagSize;
    if (offset >= buffer.length) {
      return {
        valid: false,
        errorCategory: 'CORRUPT_AUDIO',
        reason: 'MP3 contains an ID3v2 header with no audio frames.',
      };
    }
  }

  // Find first valid MPEG Layer III frame
  let firstFrame: Mp3FrameInfo | null = null;
  const searchLimit = Math.min(buffer.length - 4, offset + 8192);
  for (let i = offset; i <= searchLimit; i++) {
    const frame = parseMp3FrameHeader(buffer, i);
    if (frame && i + frame.frameLength <= buffer.length) {
      firstFrame = frame;
      offset = i;
      break;
    }
  }

  if (!firstFrame) {
    return {
      valid: false,
      errorCategory: 'CORRUPT_AUDIO',
      reason: 'No valid MPEG Layer III (MP3) audio frame found in payload.',
    };
  }

  // Walk frames to estimate duration and verify structural continuity
  let frameCount = 0;
  let totalDuration = 0;
  let cursor = offset;
  while (cursor + 4 <= buffer.length) {
    const frame = parseMp3FrameHeader(buffer, cursor);
    if (!frame || cursor + frame.frameLength > buffer.length) {
      break;
    }
    frameCount += 1;
    totalDuration += frame.samplesPerFrame / frame.sampleRate;
    cursor += frame.frameLength;
    if (frameCount >= 20000) break;
  }

  if (frameCount < 1) {
    return {
      valid: false,
      errorCategory: 'CORRUPT_AUDIO',
      reason: 'MP3 frame sequence is truncated or invalid.',
    };
  }

  return {
    valid: true,
    estimatedDurationSeconds: Number(totalDuration.toFixed(3)),
  };
}

interface Mp3FrameInfo {
  sampleRate: number;
  bitrateKbps: number;
  frameLength: number;
  samplesPerFrame: number;
}

function parseMp3FrameHeader(buf: Buffer, pos: number): Mp3FrameInfo | null {
  const b0 = buf[pos];
  const b1 = buf[pos + 1];
  const b2 = buf[pos + 2];
  if (b0 === undefined || b1 === undefined || b2 === undefined) return null;

  // 11-bit frame sync
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03; // 00=2.5, 01=reserved, 10=2, 11=1
  const layerBits = (b1 >> 1) & 0x03; // 01=Layer III
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const paddingBit = (b2 >> 1) & 0x01;

  if (versionBits === 0x01) return null; // reserved
  if (layerBits !== 0x01) return null; // require Layer III (MP3)
  if (bitrateIdx === 0 || bitrateIdx === 15) return null;
  if (sampleRateIdx === 3) return null;

  let sampleRate = 0;
  let bitrateKbps = 0;
  let samplesPerFrame = 1152;

  if (versionBits === 0x03) {
    // MPEG 1
    sampleRate = SAMPLE_RATES_MPEG1[sampleRateIdx] ?? 0;
    bitrateKbps = MPEG1_L3_BITRATES[bitrateIdx] ?? 0;
    samplesPerFrame = 1152;
  } else if (versionBits === 0x02) {
    // MPEG 2
    sampleRate = SAMPLE_RATES_MPEG2[sampleRateIdx] ?? 0;
    bitrateKbps = MPEG2_L3_BITRATES[bitrateIdx] ?? 0;
    samplesPerFrame = 576;
  } else {
    // MPEG 2.5
    sampleRate = SAMPLE_RATES_MPEG25[sampleRateIdx] ?? 0;
    bitrateKbps = MPEG2_L3_BITRATES[bitrateIdx] ?? 0;
    samplesPerFrame = 576;
  }

  if (sampleRate <= 0 || bitrateKbps <= 0) return null;

  const frameLength = Math.floor(((samplesPerFrame / 8) * (bitrateKbps * 1000)) / sampleRate) + paddingBit;
  if (frameLength < 16) return null;

  return {
    sampleRate,
    bitrateKbps,
    frameLength,
    samplesPerFrame,
  };
}

/**
 * Runs ffprobe (without a shell) on a staged MP3 file if ffprobe is available.
 * Returns null if ffprobe is not installed (ENOENT).
 */
export async function probeMp3WithFfprobe(
  filePath: string,
  ffprobePath = 'ffprobe',
): Promise<{
  available: boolean;
  valid?: boolean;
  durationSeconds?: number | null;
  codec?: string;
  reason?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'format=format_name,duration:stream=codec_name,codec_type',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 10_000, windowsHide: true },
    );

    const parsed = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string };
      streams?: Array<{ codec_name?: string; codec_type?: string }>;
    };

    const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    if (!audioStream || audioStream.codec_name !== 'mp3') {
      return {
        available: true,
        valid: false,
        reason: `ffprobe detected codec "${audioStream?.codec_name ?? 'none'}" instead of mp3.`,
      };
    }

    const duration = parsed.format?.duration ? Number(parsed.format.duration) : null;
    return {
      available: true,
      valid: true,
      durationSeconds: duration !== null && Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
      codec: audioStream.codec_name,
    };
  } catch (err: unknown) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr?.code === 'ENOENT') {
      return { available: false };
    }
    return {
      available: true,
      valid: false,
      reason: `ffprobe failed to verify audio: ${nodeErr?.message ?? 'unknown error'}`,
    };
  }
}
