import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, rename, type FileHandle } from 'node:fs/promises';
import { failedPrecondition, notSupported } from '@hikoo-core/ai-law-contracts';

export type FileIdentity = { dev: bigint; ino: bigint };

export function sameFile(actual: FileIdentity | undefined, expected: FileIdentity) {
  return actual?.dev === expected.dev && actual.ino === expected.ino;
}

export async function openArtifactDirectory(path: string, expected: FileIdentity) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const actual = await directory.stat({ bigint: true });
    if (!actual.isDirectory() || !sameFile(actual, expected))
      throw failedPrecondition('回收目录身份已变更。');
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

const renameAt = [
  'ObjC.bindFunction("renameat", ["int", ["int", "char *", "int", "char *"]]);',
  'function run(args) { if ($.renameat(3, args[0], 4, args[1]) !== 0) throw Error("renameat failed"); }',
].join('\n');

export async function moveArtifact(source: FileHandle, name: string, target: FileHandle, targetName: string) {
  if (process.platform === 'linux') {
    await rename(`/proc/self/fd/${source.fd}/${name}`, `/proc/self/fd/${target.fd}/${targetName}`);
    return;
  }
  if (process.platform !== 'darwin') throw notSupported('当前平台无法安全移动回收项。');
  // Darwin's /.vol lookup translates back to a path. Pass the opened directories to renameat instead.
  await new Promise<void>((resolve, reject) => {
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renameAt, './' + name, './' + targetName], {
      stdio: ['ignore', 'ignore', 'ignore', source.fd, target.fd],
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(failedPrecondition('无法在已核验的目录之间移动回收项。'));
    });
  });
}
