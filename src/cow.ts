import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { failedPrecondition, invalidArgument, isVortexError } from '@hikoo-core/ai-law-contracts';
import { runProcess } from '@hikoo-core/ai-tide-core';
import { absent, inside } from './paths.js';
import type { CowMechanism, CowResult, CowStrategy } from './contract.js';

export type { CowMechanism, CowResult, CowStrategy };

export interface SymlinkRewrite {
  relLink: string;
  relTarget: string;
}

export interface SymlinkInspectOptions {
  allowedSymlinkRoot?: string;
  forbiddenRoots?: readonly string[];
  requireSelfContainedGit?: boolean;
}

export interface CowRuntime {
  platform?: NodeJS.Platform;
  run?: typeof runProcess;
  sameDevice?: boolean;
  symlinkRewrites?: readonly SymlinkRewrite[];
  forceCopy?: boolean;
  cp?: typeof cp;
  copyFile?: typeof copyFile;
}

export const FORCE_COPY_REASON = 'Workspace CoW policy is set to standard copy.';
const FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS', 'EPERM']);
const specialCopyMessages = new Map([
  ['ERR_FS_CP_FIFO_PIPE', '无法复制命名管道（FIFO）。'],
  ['ERR_FS_CP_SOCKET', '无法复制套接字文件。'],
  ['ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY', '无法将符号链接复制到它指向目录的子目录。'],
  ['ERR_FS_CP_EINVAL', '无法复制此文件或目录结构。'],
]);

function wrapCopyError(error: unknown, { srcReal, stage, targetPath, fallbackReason }: {
  srcReal: string; stage: string; targetPath: string; fallbackReason: string;
}) {
  if (isVortexError(error)) return error;
  const err = error as (NodeJS.ErrnoException & { dest?: string }) | undefined;
  const fsCode = err?.code;
  const rawPath = err?.path ?? err?.dest;
  const stagePath = rawPath && inside(stage, rawPath);
  const relativePath = stagePath ? relative(stage, rawPath) :
    rawPath && inside(srcReal, rawPath) ? relative(srcReal, rawPath) : undefined;
  const specialMessage = fsCode && specialCopyMessages.get(fsCode);
  const noSpace = fsCode === 'ENOSPC' || fsCode === 'EDQUOT';
  const copyRoot = noSpace || fsCode === 'EROFS' || (stagePath && !specialMessage) ? targetPath : srcReal;
  const details = {
    fsCode, path: relativePath === undefined ? (rawPath ?? copyRoot) : join(copyRoot, relativePath),
    ...(relativePath && { relativePath }), sourcePath: srcReal, targetPath, fallbackReason,
  };
  if (specialMessage) return failedPrecondition(specialMessage, { ...details, code: 'COW_COPY_SPECIAL_FILE' });
  if (fsCode === 'EACCES' || fsCode === 'EPERM' || fsCode === 'EROFS') {
    const message = fsCode === 'EROFS' ? '目标存放位置位于只读卷上。' : '无法访问复制所需的文件或目录，请检查读写权限。';
    return failedPrecondition(message, { ...details, code: 'COW_COPY_PERMISSION_DENIED' });
  }
  if (noSpace) return failedPrecondition('目标存放位置空间不足或已达到磁盘配额。', { ...details, code: 'COW_COPY_NO_SPACE' });
  return failedPrecondition('普通复制失败，请检查问题路径。', { ...details, code: 'COW_COPY_FAILED' });
}

export async function copyFileCowBestEffort(source: string, target: string): Promise<void> {
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (!code || !FALLBACK_CODES.has(code)) throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
}

function resolveRelativeWithin(root: string, dir: string, target: string): string | undefined {
  if (isAbsolute(target) || !inside(root, dir)) return;
  const rel = normalize(join(relative(root, dir), target));
  const path = resolve(root, rel);
  return rel !== '..' && !rel.startsWith('..' + sep) && inside(root, path) ? path : undefined;
}

function hasDotHikoo(path: string): boolean {
  return path.split(/[\\/]/).includes('.hikoo');
}

export async function inspectSourceSymlinks(rootReal: string, options: SymlinkInspectOptions = {}): Promise<SymlinkRewrite[]> {
  const candidate = options.allowedSymlinkRoot && await realpath(options.allowedSymlinkRoot).catch(() => undefined);
  const allowedRoot = candidate && dirname(candidate) !== candidate && candidate !== rootReal && inside(candidate, rootReal)
    ? candidate : undefined;
  const forbidden = await Promise.all((options.forbiddenRoots ?? []).map(path => realpath(path).catch(() => resolve(path))));
  const hitsForbidden = (path: string) => forbidden.some(root => inside(root, path) || inside(path, root));

  const rewrites: SymlinkRewrite[] = [];
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (options.requireSelfContainedGit && entry.name.toLowerCase() === '.git') {
        const validatePointer = async (from: string, pointer: string | undefined) => {
          const target = pointer && resolveRelativeWithin(rootReal, from, pointer);
          const actual = target ? await realpath(target).catch(() => undefined) : undefined;
          if (!actual || !inside(rootReal, actual)) {
            throw failedPrecondition('Git 元数据位于复制范围之外，请选择完整仓库或改为原地修改。',
              { code: 'TARGET_GIT_POINTER', path: dir });
          }
        };
        if (entry.isDirectory()) {
          const readPointer = (path: string) => readFile(path, 'utf8').catch(error => { if (!absent(error)) throw error; });
          const objects = join(full, 'objects');
          const [commondir, alternates] = await Promise.all([readPointer(join(full, 'commondir')), readPointer(join(objects, 'info', 'alternates'))]);
          if (commondir !== undefined) await validatePointer(full, commondir.trimEnd());
          for (const alternate of (alternates ?? '').split(/\r?\n/)) {
            if (alternate && !alternate.startsWith('#')) await validatePointer(objects, alternate);
          }
        } else {
          const pointer = entry.isFile() ? /^gitdir: (.+)$/.exec((await readFile(full, 'utf8')).trimEnd())?.[1] : undefined;
          await validatePointer(dir, pointer);
        }
      }
      if (entry.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = await realpath(full);
        } catch {
          throw invalidArgument('Source contains a broken symlink.', { path: full });
        }
        const rawTarget = await readlink(full);
        const linkParent = dirname(full);
        if (hitsForbidden(resolved)) {
          throw invalidArgument('Source contains a symlink escaping its directory.', { path: full });
        }
        if (!inside(rootReal, resolved)) {
          const lexical = allowedRoot && resolveRelativeWithin(allowedRoot, linkParent, rawTarget);
          if (!allowedRoot || !lexical || lexical === allowedRoot || resolved === allowedRoot || !inside(allowedRoot, resolved)
            || hasDotHikoo(rawTarget) || hasDotHikoo(relative(allowedRoot, lexical)) || hasDotHikoo(relative(allowedRoot, resolved))
            || hitsForbidden(lexical)) {
            throw invalidArgument('Source contains a symlink escaping its directory.', { path: full });
          }
          continue;
        }
        const relLink = relative(rootReal, full);
        const linkDir = dirname(relLink);
        if (!resolveRelativeWithin(rootReal, linkParent, rawTarget)) {
          const relResolved = relative(rootReal, resolved);
          rewrites.push({ relLink, relTarget: relative(linkDir, relResolved) || '.' });
        }
        continue;
      }
      if (entry.isDirectory()) {
        await visit(full);
      }
    }
  };
  await visit(rootReal);
  return rewrites;
}

async function applySymlinkRewrites(stage: string, rewrites?: readonly SymlinkRewrite[]): Promise<void> {
  if (!rewrites?.length) return;
  for (const { relLink, relTarget } of rewrites) {
    const linkPath = join(stage, relLink);
    await unlink(linkPath);
    await symlink(relTarget, linkPath);
  }
}

export function cowFallbackReason(message: string): string | undefined {
  if (/cross-device|different volumes|EXDEV/i.test(message)) return 'Source and target are on different volumes.';
  if (/not supported|ENOTSUP|EOPNOTSUPP|Invalid argument/i.test(message)) {
    return 'Filesystem does not support copy-on-write cloning.';
  }
}

function summarizeFailure(stderr: string, error?: string, code?: number | null): string {
  const raw = (error ?? stderr).trim();
  return (cowFallbackReason(raw) ?? raw) || `Native CoW command exited with code ${String(code ?? 'unknown')}.`;
}

export async function preflightCow(
  platform: 'darwin' | 'linux',
  sameDevice: boolean,
  parentReal: string,
  run: typeof runProcess,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!sameDevice) {
    return { ok: false, reason: 'Source and target are on different volumes.' };
  }
  if (platform === 'linux') return { ok: true };
  const res = await run('df', ['-T', 'apfs', '--', parentReal], {
    timeoutMs: 10_000,
    maxOutputBytes: 16 * 1024,
  });
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (res.code === 0 && !res.error && !res.timedOut && lines.length >= 2) {
    return { ok: true };
  }
  return { ok: false, reason: 'Filesystem does not support copy-on-write cloning.' };
}

async function tryNativeCow(
  args: string[],
  mechanism: CowMechanism,
  run: typeof runProcess,
): Promise<{ ok: true; mechanism: CowMechanism } | { ok: false; reason: string }> {
  const res = await run('cp', args, {
    timeoutMs: 120_000,
    maxOutputBytes: 128 * 1024,
  });
  if (res.code === 0 && !res.error && !res.timedOut) return { ok: true, mechanism };
  return { ok: false, reason: summarizeFailure(res.stderr, res.error, res.code) };
}

/**
 * Create a writable copy-on-write clone (APFS clonefile on macOS, reflink on Linux)
 * with atomic stage-then-rename and transparent fallback to standard copy.
 * Never overwrites an existing target.
 */
export async function cowClone(
  sourcePath: string,
  targetPath: string,
  runtime: CowRuntime = {},
): Promise<CowResult> {
  const srcReal = await realpath(sourcePath);
  const srcStat = await stat(srcReal);
  if (!srcStat.isDirectory() && !srcStat.isFile()) {
    throw invalidArgument('Only directories and regular files can be cloned.');
  }

  try {
    await lstat(targetPath);
    throw failedPrecondition('Target path already exists.', { path: targetPath });
  } catch (error) {
    if (!absent(error)) throw error;
  }

  const parentDir = dirname(targetPath);
  await mkdir(parentDir, { recursive: true });
  const parentReal = await realpath(parentDir);
  if (srcStat.isDirectory() && (srcReal === parentReal || inside(srcReal, parentReal))) {
    throw invalidArgument('Target cannot be inside the source directory.');
  }

  const parentStat = await stat(parentReal);
  const sameDevice = runtime.sameDevice ?? (srcStat.dev === parentStat.dev);
  const platform = runtime.platform ?? process.platform;
  const run = runtime.run ?? runProcess;
  const stage = join(parentReal, `.hikoo-clone-${randomUUID()}`);
  const copyPaths = { srcReal, stage, targetPath };

  try {
    if (srcStat.isFile()) {
      const cloneFile = runtime.copyFile ?? copyFile;
      let fallbackReason: string | undefined;
      if (runtime.forceCopy) {
        fallbackReason = FORCE_COPY_REASON;
      } else if (platform === 'darwin') {
        const check = await preflightCow(platform, sameDevice, parentReal, run);
        const attempt = check.ok
          ? await tryNativeCow(['-c', '-p', '--', srcReal, stage], 'apfs-clonefile', run)
          : check;
        if (!attempt.ok) fallbackReason = attempt.reason;
      } else if (platform === 'linux') {
        try {
          await cloneFile(srcReal, stage, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
        } catch (error) {
          fallbackReason = summarizeFailure(error instanceof Error ? error.message : String(error));
        }
      } else {
        fallbackReason = `Native CoW is unavailable on platform "${platform}"; used standard copy.`;
      }
      if (fallbackReason) {
        try {
          await rm(stage, { force: true });
          await cloneFile(srcReal, stage, constants.COPYFILE_EXCL);
        } catch (error) {
          throw wrapCopyError(error, { ...copyPaths, fallbackReason });
        }
      }
      await rename(stage, targetPath);
      if (fallbackReason) return { path: targetPath, strategy: 'copy', mechanism: 'standard-copy', fallbackReason };
      return { path: targetPath, strategy: 'cow', mechanism: platform === 'darwin' ? 'apfs-clonefile' : 'linux-reflink' };
    }

    let attempt: { ok: true; mechanism: CowMechanism } | { ok: false; reason: string };
    if (runtime.forceCopy) {
      attempt = { ok: false, reason: FORCE_COPY_REASON };
    } else if (platform === 'darwin') {
      const check = await preflightCow(platform, sameDevice, parentReal, run);
      attempt = check.ok
        ? await tryNativeCow(['-c', '-R', '-P', '-p', '--', srcReal, stage], 'apfs-clonefile', run)
        : check;
    } else if (platform === 'linux') {
      attempt = await tryNativeCow(['-R', '-P', '-p', '--reflink=always', '--', srcReal, stage], 'linux-reflink', run);
    } else {
      attempt = {
        ok: false,
        reason: `Native directory CoW is unavailable on platform "${platform}"; used standard copy.`,
      };
    }

    if (attempt.ok) {
      await applySymlinkRewrites(stage, runtime.symlinkRewrites);
      await rename(stage, targetPath);
      return { path: targetPath, strategy: 'cow', mechanism: attempt.mechanism };
    }

    try {
      await rm(stage, { recursive: true, force: true });
      await (runtime.cp ?? cp)(srcReal, stage, {
        recursive: true,
        force: false,
        errorOnExist: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    } catch (error) {
      throw wrapCopyError(error, { ...copyPaths, fallbackReason: attempt.reason });
    }
    await applySymlinkRewrites(stage, runtime.symlinkRewrites);
    await rename(stage, targetPath);
    return {
      path: targetPath,
      strategy: 'copy',
      mechanism: 'standard-copy',
      fallbackReason: attempt.reason,
    };
  } catch (error) {
    // A cleanup failure must not hide the original copy error.
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
