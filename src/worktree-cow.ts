import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { runProcess } from '@hikoo-core/ai-tide-core';
import { cowFallbackReason, type CowMechanism, type CowStrategy } from './cow.js';
import type { WorktreeSourceCloneSummary } from './contract.js';

export type { WorktreeSourceCloneSummary };

export const GIT_PATH_LIMIT = 32 * 1024 * 1024;

export function completeGitPaths(stdout: string): boolean {
  return Buffer.byteLength(stdout) < GIT_PATH_LIMIT && (!stdout || stdout.endsWith('\0'));
}

function readTree(stdout: string) {
  const entries = new Map<string, { mode: string; hash: string }>();
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, , hash] = entry.slice(0, tab).split(' ');
    entries.set(entry.slice(tab + 1), { mode, hash });
  }
  return entries;
}

const isAttributes = (file: string) => basename(file) === '.gitattributes';

export function planWorktreeFiles(sourceTree: string, targetTree: string, dirty: Set<string>) {
  const source = readTree(sourceTree);
  const target = readTree(targetTree);
  const attributesChanged = [...dirty].some(isAttributes)
    || [...source].some(([file, entry]) => isAttributes(file) && entry.hash !== target.get(file)?.hash)
    || [...target.keys()].some(file => isAttributes(file) && !source.has(file));
  if (attributesChanged) {
    return { checkedOutCount: target.size, fallbackReason: 'Git attributes differ or have local changes.' };
  }

  const cowFiles: string[] = [], checkoutFiles: string[] = [];
  for (const [file, entry] of target) {
    const from = source.get(file);
    const matches = (entry.mode === '100644' || entry.mode === '100755')
      && entry.mode === from?.mode && entry.hash === from.hash && !dirty.has(file);
    (matches ? cowFiles : checkoutFiles).push(file);
  }
  return { cowFiles, checkoutFiles };
}

type NativeMechanism = Exclude<CowMechanism, 'standard-copy'>;
type Batch = { directory: string; files: string[] };
const BATCH_FILES = 200;
const BATCH_BYTES = 64 * 1024;
const CONCURRENCY = 6;

function copyBatches(source: string, worktree: string, files: string[], flags: string[]): Batch[] {
  const byDirectory = new Map<string, string[]>();
  for (const file of files) {
    const parent = dirname(file);
    const group = byDirectory.get(parent);
    if (group) group.push(file);
    else byDirectory.set(parent, [file]);
  }

  const batches: Batch[] = [];
  for (const [parent, group] of byDirectory) {
    const directory = join(worktree, parent);
    const baseBytes = Buffer.byteLength(['cp', ...flags, '--', directory, ''].join('\0'));
    let bytes = baseBytes;
    let batch: string[] = [];
    for (const file of group) {
      const argBytes = Buffer.byteLength(join(source, file)) + 1;
      if (batch.length > 0 && (batch.length === BATCH_FILES || bytes + argBytes > BATCH_BYTES)) {
        batches.push({ directory, files: batch });
        batch = [];
        bytes = baseBytes;
      }
      batch.push(file);
      bytes += argBytes;
    }
    batches.push({ directory, files: batch });
  }
  return batches;
}

export async function cloneWorktreeFiles(
  source: string,
  worktree: string,
  files: string[],
  mechanism: NativeMechanism,
  run: typeof runProcess,
): Promise<{ clonedCount: number; remaining: string[]; fallbackReason?: string }> {
  const flags = [mechanism === 'apfs-clonefile' ? '-c' : '--reflink=always', '-P', '-p'];
  const batches = copyBatches(source, worktree, files, flags);
  const cloneBatch = async ({ directory, files }: Batch): Promise<string | undefined> => {
    await mkdir(directory, { recursive: true });
    const result = await run('cp', [...flags, '--', ...files.map(file => join(source, file)), directory], {
      env: { ...process.env, LC_ALL: 'C' },
      timeoutMs: 120_000,
      maxOutputBytes: 128 * 1024,
    });
    if (result.code === 0 && !result.error && !result.timedOut) {
      for (const file of files) {
        const dst = join(worktree, file);
        const { mode } = await lstat(dst);
        if ((mode & 0o200) === 0) await chmod(dst, mode | 0o200);
      }
      return;
    }
    if (mechanism === 'linux-reflink' && result.code !== null && !result.error && !result.timedOut) {
      const lines = result.stderr.trim().split('\n').filter(Boolean);
      const reasons = lines.map(line => cowFallbackReason(line.split(': ').at(-1) ?? ''));
      if (reasons.length > 0 && reasons.every(reason => reason !== undefined)) {
        // GNU cp can leave output files behind even when reflink fails.
        for (const file of files) await rm(join(worktree, file), { force: true });
        return reasons[0];
      }
    }
    throw failedPrecondition('Worktree source cloning failed.', {
      reason: result.error || result.stderr.trim() || `Native CoW command exited with code ${result.code}.`,
    });
  };

  let clonedCount = 0;
  let fallbackReason: string | undefined;
  const remaining: string[] = [];
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const wave = batches.slice(i, i + CONCURRENCY);
    // Wait for every active copy before falling back or letting the caller remove the worktree.
    const results = await Promise.allSettled(wave.map(cloneBatch));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) {
        fallbackReason ??= result.value;
        remaining.push(...wave[index].files);
      } else {
        clonedCount += wave[index].files.length;
      }
    }
    if (fallbackReason) {
      for (const batch of batches.slice(i + CONCURRENCY)) remaining.push(...batch.files);
      break;
    }
  }
  return { clonedCount, remaining, fallbackReason };
}
