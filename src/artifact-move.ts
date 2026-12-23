import { lstat, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { isPathWithin, renameWithRetry } from '@hikoo-core/ai-tide-core';

export type FileIdentity = { dev: bigint; ino: bigint };

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

export function sameFile(actual: FileIdentity | undefined, expected: FileIdentity) {
  return actual?.dev === expected.dev && actual.ino === expected.ino;
}

export async function localEntry(path: string) {
  const entry = await lstat(path, { bigint: true }).catch(missing);
  if (entry && !entry.isSymbolicLink() && await realpath(path).catch(missing) === path) return entry;
}

export async function moveArtifact(root: string,
  source: { path: string; parent: FileIdentity; entry: FileIdentity },
  target: { path: string; parent: FileIdentity }) {
  const validate = async () => {
    if (!isPathWithin(root, source.path) || !isPathWithin(root, target.path)) {
      throw failedPrecondition('回收路径超出工作区。');
    }
    const [from, to, entry, existing] = await Promise.all([
      localEntry(dirname(source.path)), localEntry(dirname(target.path)),
      localEntry(source.path), lstat(target.path).catch(missing),
    ]);
    if (!from?.isDirectory() || !to?.isDirectory() || !sameFile(from, source.parent) ||
        !sameFile(to, target.parent) || !sameFile(entry, source.entry) || existing) {
      throw failedPrecondition('回收目录或文件身份已变更。');
    }
  };
  await validate();
  await renameWithRetry(source.path, target.path, validate);
}
