import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SafeAudioFilenameSchema } from '../validation/schemas.js';
import type { ErrorCategory } from '../jobs/types.js';

export class DiskFullError extends Error {
  readonly code = 'ENOSPC';
  constructor(message = 'Disk is full; unable to write audio file safely.') {
    super(message);
    this.name = 'DiskFullError';
  }
}

export interface StoredAudioMetadata {
  filename: string;
  byteLength: number;
  createdAt: string;
  modifiedAt: string;
}

export class AudioStorage {
  constructor(
    private readonly audioDir: string,
    private readonly quarantineDir: string,
  ) {}

  ensureDirectories(): void {
    fs.mkdirSync(this.audioDir, { recursive: true });
    fs.mkdirSync(this.quarantineDir, { recursive: true });
  }

  /**
   * Generates an internal, collision-resistant filename. Never accepts user paths.
   */
  generateSafeFilename(): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const id = crypto.randomUUID();
    return `wv_${stamp}_${id}.mp3`;
  }

  /**
   * Resolves a validated audio filename inside audioDir, preventing path traversal.
   */
  resolveAudioPath(filename: string): string {
    const safeName = SafeAudioFilenameSchema.parse(filename);
    const resolvedDir = path.resolve(this.audioDir);
    const resolvedFile = path.resolve(resolvedDir, safeName);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
      throw new Error('Path traversal attempt blocked.');
    }
    return resolvedFile;
  }

  /**
   * Atomically writes a temporary file for ffprobe inspection before promoting to audioDir.
   */
  async writeStagingFile(buffer: Buffer): Promise<string> {
    this.ensureDirectories();
    const tempName = `.staging_${crypto.randomUUID()}.mp3.tmp`;
    const tempPath = path.join(this.quarantineDir, tempName);
    await this.writeAtomicRaw(tempPath, buffer);
    return tempPath;
  }

  /**
   * Atomically saves verified audio to data/audio without ever overwriting an existing file.
   */
  async saveVerifiedAudio(buffer: Buffer, stagedPath?: string): Promise<string> {
    this.ensureDirectories();
    const filename = this.generateSafeFilename();
    const destPath = this.resolveAudioPath(filename);

    if (fs.existsSync(destPath)) {
      throw new Error('Filename collision detected; refusing to overwrite existing audio.');
    }

    if (stagedPath && fs.existsSync(stagedPath)) {
      try {
        await fs.promises.rename(stagedPath, destPath);
        return filename;
      } catch (err) {
        if (isDiskFullError(err)) {
          await safeUnlink(stagedPath);
          throw new DiskFullError();
        }
        // Cross-device rename fallback: atomic write then unlink staged
        await this.writeAtomicRaw(destPath, buffer);
        await safeUnlink(stagedPath);
        return filename;
      }
    }

    await this.writeAtomicRaw(destPath, buffer);
    return filename;
  }

  /**
   * Moves or writes suspicious/corrupt audio into data/quarantine with a reason sidecar.
   * Never throws on disk-full during quarantine cleanup; surfaces DiskFullError if appropriate.
   */
  async quarantineBuffer(
    buffer: Buffer,
    reason: string,
    errorCategory: ErrorCategory,
    stagedPath?: string,
  ): Promise<string | null> {
    try {
      this.ensureDirectories();
      const baseName = `quarantine_${Date.now()}_${crypto.randomUUID()}`;
      const binPath = path.join(this.quarantineDir, `${baseName}.bin`);
      const metaPath = path.join(this.quarantineDir, `${baseName}.reason.json`);

      if (stagedPath && fs.existsSync(stagedPath)) {
        try {
          await fs.promises.rename(stagedPath, binPath);
        } catch {
          await this.writeAtomicRaw(binPath, buffer);
          await safeUnlink(stagedPath);
        }
      } else {
        await this.writeAtomicRaw(binPath, buffer);
      }

      const meta = {
        quarantinedAt: new Date().toISOString(),
        errorCategory,
        reason,
        byteLength: buffer.length,
      };
      await this.writeAtomicRaw(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
      return path.basename(binPath);
    } catch (err) {
      if (stagedPath) await safeUnlink(stagedPath);
      if (isDiskFullError(err)) {
        return null;
      }
      return null;
    }
  }

  async readAudio(filename: string): Promise<Buffer> {
    const filePath = this.resolveAudioPath(filename);
    return fs.promises.readFile(filePath);
  }

  async getAudioMetadata(filename: string): Promise<StoredAudioMetadata | null> {
    const filePath = this.resolveAudioPath(filename);
    try {
      const stat = await fs.promises.stat(filePath);
      return {
        filename: path.basename(filePath),
        byteLength: stat.size,
        createdAt: stat.birthtime.toISOString(),
        modifiedAt: stat.mtime.toISOString(),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async listAudioFiles(): Promise<StoredAudioMetadata[]> {
    this.ensureDirectories();
    const entries = await fs.promises.readdir(this.audioDir, { withFileTypes: true });
    const results: StoredAudioMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.mp3')) continue;
      if (!SafeAudioFilenameSchema.safeParse(entry.name).success) continue;
      const meta = await this.getAudioMetadata(entry.name);
      if (meta) results.push(meta);
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async deleteAudioFile(filename: string): Promise<boolean> {
    const filePath = this.resolveAudioPath(filename);
    try {
      await fs.promises.unlink(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  /**
   * Deletes expired audio and quarantine files according to configured retention days.
   */
  async cleanupExpiredFiles(
    audioRetentionDays: number,
    quarantineRetentionDays: number,
    nowMs = Date.now(),
  ): Promise<{ audioDeleted: number; quarantineDeleted: number }> {
    this.ensureDirectories();
    const audioDeleted = await pruneDir(
      this.audioDir,
      audioRetentionDays * 86_400_000,
      nowMs,
      (name) => name.endsWith('.mp3'),
    );
    const quarantineDeleted = await pruneDir(
      this.quarantineDir,
      quarantineRetentionDays * 86_400_000,
      nowMs,
      (name) => name !== '.gitkeep',
    );
    return { audioDeleted, quarantineDeleted };
  }

  private async writeAtomicRaw(targetPath: string, data: Buffer): Promise<void> {
    const tmpPath = `${targetPath}.tmp.${crypto.randomUUID()}`;
    try {
      await fs.promises.writeFile(tmpPath, data, { flag: 'wx' });
      await fs.promises.rename(tmpPath, targetPath);
    } catch (err) {
      await safeUnlink(tmpPath);
      if (isDiskFullError(err)) {
        throw new DiskFullError();
      }
      throw err;
    }
  }
}

export function isDiskFullError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // ignore cleanup errors
  }
}

async function pruneDir(
  dir: string,
  maxAgeMs: number,
  nowMs: number,
  predicate: (name: string) => boolean,
): Promise<number> {
  let deleted = 0;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !predicate(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const stat = await fs.promises.stat(fullPath);
    if (nowMs - stat.mtimeMs > maxAgeMs) {
      await safeUnlink(fullPath);
      deleted += 1;
    }
  }
  return deleted;
}
