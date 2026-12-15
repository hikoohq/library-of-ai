import { invalidArgument } from '@hikoo-core/ai-law-contracts';
import { checkId } from '@hikoo-core/ai-scroll-spec';
import { isPathWithin } from '@hikoo-core/ai-tide-core';

export const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
export const inside = (root: string, path: string): boolean => isPathWithin(root, path);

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
