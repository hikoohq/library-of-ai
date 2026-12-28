import { lstat, realpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { invalidArgument, isVortexError } from '@hikoo-core/ai-law-contracts';
import { checkId, workspaceRelativePath } from '@hikoo-core/ai-scroll-spec';
import { isPathWithin } from '@hikoo-core/ai-tide-core';

export const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
export const inside = (root: string, path: string): boolean => isPathWithin(root, path);

type FileIdentity = { dev: bigint; ino: bigint };

export function sameFile(actual: FileIdentity | undefined, expected: FileIdentity) {
  return actual?.dev === expected.dev && actual.ino === expected.ino;
}

export async function localEntry(path: string) {
  const missing = (error: NodeJS.ErrnoException) => { if (!absent(error)) throw error; };
  const entry = await lstat(path, { bigint: true }).catch(missing);
  if (entry && !entry.isSymbolicLink() && await realpath(path).catch(missing) === path) return entry;
}

export function invalidClonePath(path: unknown, reason: string) {
  return invalidArgument('Invalid or forbidden clone path.', { code: 'INVALID_CLONE_PATH', path, reason });
}

/** Validate a clone path while reporting the original input if its resolved location is invalid. */
export function checkCloneTargetPath(input: unknown, resolvedRelative?: string): string {
  if (typeof input !== 'string') throw invalidClonePath(input ?? null, 'type');
  const target = resolvedRelative ?? input.trim();
  if (!target) throw invalidClonePath(input, 'empty');
  if (win32.isAbsolute(target) || /^[a-z]:/i.test(target) || (resolvedRelative === undefined && target.startsWith('~'))) {
    throw invalidClonePath(input, 'absolute');
  }
  const parts = target.split(/[\\/]/);
  if (parts.includes('..')) throw invalidClonePath(input, 'escape');
  if (parts.some(part => /^\.(?:hikoo|git)$/i.test(part))) throw invalidClonePath(input, 'reserved');
  const path = resolvedRelative ?? posix.normalize(parts.join('/')).replace(/\/$/, '');
  if (path.split('/')[0].toLowerCase() === 'docs') throw invalidClonePath(input, 'reserved');
  if (path === '.') throw invalidClonePath(input, 'empty');
  try {
    return workspaceRelativePath(path);
  } catch (error) {
    if (isVortexError(error) && error.code === 'INVALID_ARGUMENT') throw invalidClonePath(input, 'invalid-character');
    throw error;
  }
}

export function id(value: unknown): string {
  try { return checkId(value); } catch { throw invalidArgument('Invalid resource ID.'); }
}

export function isId(value: string): boolean {
  try { checkId(value); return true; } catch { return false; }
}

export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw invalidArgument(field + ' must be a non-empty string.');
  }
  return value;
}
