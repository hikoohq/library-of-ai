import { lstat, mkdir, readdir, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { failedPrecondition, invalidArgument, isVortexError, notFound } from '@hikoo-core/ai-law-contracts';
import { isExecutableFile, isPathWithin, runProcess, type RunProcessOptions } from '@hikoo-core/ai-tide-core';
import { SUBAGENT_WORKTREE_PREFIX, worktreePath, workspacePaths, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { cowClone, FORCE_COPY_REASON, inspectSourceSymlinks, preflightCow, type CowMechanism, type CowRuntime, type CowStrategy } from './cow.js';
import { absent, checkCloneTargetPath, id, inside, invalidClonePath, isId, localEntry, sameFile, text } from './paths.js';
import { cloneWorktreeFiles, completeGitPaths, GIT_PATH_LIMIT, planWorktreeFiles, type WorktreeSourceCloneSummary } from './worktree-cow.js';
import type { Worktree, WorktreeCloneSummary } from './contract.js';
export type { Worktree, WorktreeCloneSummary };
type GitOptions = Pick<RunProcessOptions, 'stdin' | 'maxOutputBytes' | 'env' | 'timeoutMs'> & {
  run?: typeof runProcess;
  allowMissing?: boolean;
  requireCompleteOutput?: boolean;
  output?: 'stdout' | 'stderr';
  platform?: NodeJS.Platform;
  cltDir?: string;
};
const MACOS_CLT_DIR = '/Library/Developer/CommandLineTools';
const SAFE_GIT_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;
const MISSING_CLT_RE =
  /^\s*(?:xcrun:\s*error:\s*(?:(?:invalid\s+)?active developer path|missing\s+DEVELOPER_DIR\s+path)|xcode-select:\s*note:\s*no developer tools were found|xcode-select\s+--install\s*$)/im;

export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const { run = runProcess, allowMissing, requireCompleteOutput, output = 'stdout',
    platform = process.platform, cltDir = MACOS_CLT_DIR, ...processOptions } = options;
  const runOptions = { cwd, timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, ...processOptions };
  const safeArgs = [...SAFE_GIT_ARGS, ...args];
  let r = await run('git', safeArgs, runOptions);
  let missingClt = r.code !== 0 && MISSING_CLT_RE.test(r.stderr);
  if (platform === 'darwin' && !r.error && !r.timedOut && !r.signal && missingClt) {
    const baseEnv = processOptions.env ?? process.env;
    const explicitDevDir = baseEnv.DEVELOPER_DIR?.trim();
    const explicitValid = explicitDevDir && isAbsolute(explicitDevDir)
      && await isExecutableFile(join(explicitDevDir, 'usr', 'bin', 'git'));
    const cltGit = join(cltDir, 'usr', 'bin', 'git');
    if (!explicitValid && await isExecutableFile(cltGit)) {
      r = await run(cltGit, safeArgs, { ...runOptions, env: { ...baseEnv, DEVELOPER_DIR: cltDir } });
      missingClt = r.code !== 0 && MISSING_CLT_RE.test(r.stderr);
    }
  }
  if (r.error || r.timedOut || missingClt || (r.code !== 0 && !(allowMissing && r.code === 1))) {
    const reason = r.error || r.stderr.trim() || r.stdout.trim();
    const missingGitBin = /\bENOENT\b/i.test(r.error ?? '') && await stat(cwd).then(s => s.isDirectory(), () => false);
    if (missingClt || missingGitBin) {
      throw failedPrecondition(
        '未检测到可用的 Git。macOS 请在终端运行 xcode-select --install（或安装 Git），Windows 请安装 Git for Windows，Linux 请通过系统包管理器安装 git 后重试。',
        { args, reason, code: 'GIT_NOT_INSTALLED' },
      );
    }
    if (/not a git repository/i.test(reason)) {
      throw failedPrecondition('所选目录不是 Git 仓库，请确认仓库路径后再试。', { args, reason, code: 'GIT_NOT_REPO' });
    }
    if (args[0] === 'worktree' && /already exists|already checked out|is already used by worktree/i.test(reason)) {
      throw failedPrecondition('没能创建工作区副本，目标目录或分支已存在冲突。请换一个空目录或新分支后再试。', { args, reason, code: 'GIT_BRANCH_OR_DIR_CONFLICT' });
    }
    throw failedPrecondition('Git 操作未能完成，请检查仓库状态后再试。', { args, reason });
  }
  const truncated = output === 'stderr' ? Buffer.byteLength(r.stderr) >= runOptions.maxOutputBytes : r.stdoutTruncated;
  if (requireCompleteOutput && truncated) throw failedPrecondition('Git output exceeded the scan limit.');
  return r[output];
}
export function changedFiles(porcelain: string): string[] {
  const fields = porcelain.split('\0'), result: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    result.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && fields[i + 1]) result.push(fields[++i]);
  }
  return [...new Set(result)];
}
async function folders(dir: string): Promise<string[]> {
  try { return (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && isId(e.name)).map(e => e.name); }
  catch (e) { if (absent(e) || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return []; throw e; }
}
async function hasGitMarker(path: string): Promise<boolean> {
  try { await lstat(join(path, '.git')); return true; }
  catch (error) { if (absent(error)) return false; throw error; }
}
export async function scanWorktreePaths(root: string) {
  const base = workspacePaths(root).worktrees;
  const paths: Pick<Worktree, 'memberId' | 'repoId' | 'path'>[] = [];
  for (const member of await folders(base)) {
    for (const repo of await folders(join(base, member))) {
      const path = worktreePath(root, member, repo);
      if (await hasGitMarker(path)) paths.push({ memberId: member, repoId: repo, path });
    }
  }
  return paths;
}

export async function resolveRepoCommonDir(repoPath: string): Promise<string> {
  const common = await git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return realpath(resolve(repoPath, common.trimEnd()));
}

export function parseWorktreeRegistrations(output: string, platform: NodeJS.Platform = process.platform) {
  return output.split('\0\0').filter(Boolean).flatMap(record => {
    const [line, ...fields] = record.split('\0');
    if (!line.startsWith('worktree ')) return [];
    let path = line.slice(9);
    if (platform === 'win32') {
      path = win32.resolve(path);
      if (/^[a-z]:\\/u.test(path)) path = path[0].toUpperCase() + path.slice(1);
    }
    return [{ path, locked: fields.some(field => field.startsWith('locked')), prunable: fields.some(field => field.startsWith('prunable')) }];
  });
}

export async function canonicalWorktreeRegistrations(output: string) {
  return Promise.all(parseWorktreeRegistrations(output).map(async row => ({
    ...row, path: row.prunable ? row.path : await realpath(row.path).catch(error => {
      if (!absent(error)) throw error;
      return row.path;
    }),
  })));
}

export function worktreeKind(commonDir: string, gitDir: string, path: string, gitfile: boolean,
  registrations: ReturnType<typeof parseWorktreeRegistrations>) {
  if (commonDir === gitDir) return 'main';
  if (gitfile && registrations.some(tree => tree.path === path && !tree.prunable)) return 'linked';
  return 'detached';
}

export async function linkedWorktreeInfo(path: string, includeBranch = false) {
  const actual = await realpath(path);
  if (actual !== path || !(await lstat(join(path, '.git'))).isFile()) return;
  const flags = ['--show-toplevel', '--git-common-dir', '--git-dir'];
  if (includeBranch) flags.push('--abbrev-ref', 'HEAD');
  const rows = (await git(path, ['rev-parse', '--path-format=absolute', ...flags])).trimEnd().split(/\r?\n/);
  // Individual reads preserve paths containing newlines and older Git output formats.
  const [top, common, own, branch] = rows.length === (includeBranch ? 4 : 3) ? rows.map(row => row.trim()) : await Promise.all([
    ...flags.slice(0, 3).map(flag => git(path, ['rev-parse', flag]).then(output => output.trim())),
    ...(includeBranch ? [git(path, ['rev-parse', '--abbrev-ref', 'HEAD']).then(output => output.trim())] : []),
  ]);
  if (await realpath(top) !== actual)
    throw failedPrecondition('Expected a worktree root.', { path });
  const [commonDir, gitDir] = await Promise.all([realpath(resolve(path, common)), realpath(resolve(path, own))]);
  if (commonDir === gitDir) return;
  const registrations = await canonicalWorktreeRegistrations(await git(path,
    ['--git-dir', commonDir, 'worktree', 'list', '--porcelain', '-z'], { requireCompleteOutput: true }));
  if (worktreeKind(commonDir, gitDir, path, true, registrations) === 'linked') return { commonDir, branch };
}

export async function hasLinkedWorktree(root: string, memberId: string, repoId: string): Promise<boolean> {
  const path = worktreePath(root, memberId, repoId);
  return await hasGitMarker(path) && (await linkedWorktreeInfo(path)) !== undefined;
}

type WorktreeScanOptions = { includeUntracked?: boolean };

export async function inspectLinkedWorktree(path: string, memberId: string, repoId: string,
  { includeUntracked = true }: WorktreeScanOptions = {}): Promise<Worktree | undefined> {
  if (!await hasGitMarker(path)) return;
  const info = await linkedWorktreeInfo(path, true);
  if (!info) return;
  return { memberId, repoId, path, ...info,
    ...(memberId.startsWith(SUBAGENT_WORKTREE_PREFIX) && { origin: 'subagent' }),
    changes: changedFiles(await git(path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', includeUntracked ? '--untracked-files=all' : '-uno'])) };
}

export async function listWorktrees(root: string, { includeUntracked = false }: WorktreeScanOptions = {}): Promise<Worktree[]> {
  // Finder's .DS_Store, notes and plain clones can sit here: only linked worktrees are listed and removed.
  const paths = await scanWorktreePaths(root);
  const result = new Array<Worktree | undefined>(paths.length);
  let next = 0;
  const inspect = async () => {
    while (next < paths.length) {
      const index = next++;
      const { path, memberId, repoId } = paths[index];
      try {
        result[index] = await inspectLinkedWorktree(path, memberId, repoId, { includeUntracked });
      } catch (error) {
        // Cleanup and unregister require a definitive result from the full scan.
        if (includeUntracked || (isVortexError(error) && error.details?.code === 'GIT_NOT_INSTALLED')) {
          next = paths.length;
          throw error;
        }
      }
    }
  };
  const workers = Array.from({ length: Math.min(4, paths.length) }, inspect);
  try {
    await Promise.all(workers);
  } catch (error) {
    await Promise.allSettled(workers);
    throw error;
  }
  return result.filter(tree => tree !== undefined);
}
export function cleanupBlockers(activeSessions: unknown[], worktrees: Worktree[]) {
  return { activeSessions, dirtyWorktrees: worktrees.filter(w => w.changes.length > 0).map(w => ({ memberId: w.memberId, repoId: w.repoId, path: w.path, files: w.changes })) };
}
export async function listBranches(repo: WorkspaceRepo) {
  const [refs, head, worktrees] = await Promise.all([
    git(repo.path, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']),
    git(repo.path, ['branch', '--show-current']),
    git(repo.path, ['worktree', 'list', '--porcelain']),
  ]);
  const branchPrefix = 'branch refs/heads/';
  const checkedOutBranches = [...new Set(worktrees.split('\n')
    .filter(line => line.startsWith(branchPrefix)).map(line => line.slice(branchPrefix.length)))];
  return { branches: refs.trim().split('\n').filter(Boolean), defaultBranch: repo.defaultBranch, currentBranch: head.trim() || undefined, checkedOutBranches };
}
export async function createBranch(repo: WorkspaceRepo, name: unknown, fromValue?: unknown) {
  const invalidName = () => invalidArgument('Invalid Git branch name.', { code: 'INVALID_BRANCH_NAME', name });
  if (typeof name !== 'string' || !name.trim() || name.includes('\0')) throw invalidName();
  try {
    await git(repo.path, ['check-ref-format', '--branch', name]);
  } catch (error) {
    if (!isVortexError(error) || error.details?.code) throw error;
    throw invalidName();
  }
  const from = text(fromValue ?? repo.defaultBranch ?? 'HEAD', 'from');
  const commit = (await git(repo.path, ['rev-parse', '--verify', '--end-of-options', from + '^{commit}'])).trim();
  try {
    await git(repo.path, ['branch', '--', name, commit]);
  } catch (error) {
    const reason = isVortexError(error) ? error.details?.reason : undefined;
    if (typeof reason === 'string' && /already exists/i.test(reason)) {
      throw failedPrecondition('Git 分支已存在，请换一个分支名后再试。', { code: 'GIT_BRANCH_EXISTS', name });
    }
    throw error;
  }
  return { name };
}

export function normalizeClonePaths(values: unknown): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw invalidClonePath(values, 'type');
  const clean = [...new Set(values.map(path => checkCloneTargetPath(path)))];
  return clean.filter((p) => !clean.some((parent) => p !== parent && inside(parent, p)));
}

type SourceCheckout =
  | { source: string; mechanism: 'apfs-clonefile' | 'linux-reflink'; cowFiles: string[]; checkoutFiles: string[] }
  | { checkedOutCount?: number; fallbackReason?: string };

async function planSourceCheckout(repo: string, parent: string, branch: string, runtime: CowRuntime): Promise<SourceCheckout> {
  if (runtime.forceCopy) return { fallbackReason: FORCE_COPY_REASON };
  const platform = runtime.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    return { fallbackReason: 'Native CoW is unavailable on platform "' + platform + '"; used standard Git checkout.' };
  }

  const run = runtime.run ?? runProcess;
  const [bare, head, sparse] = await Promise.all([
    git(repo, ['rev-parse', '--is-bare-repository'], { run }),
    git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], { run, allowMissing: true }),
    git(repo, ['config', '--bool', '--get', 'core.sparseCheckout'], { run, allowMissing: true }),
  ]);
  if (bare.trim() === 'true') return { fallbackReason: 'Source repository is bare.' };
  if (!head.trim()) return { fallbackReason: 'Source repository has no valid HEAD.' };
  if (sparse.trim() === 'true') return { fallbackReason: 'Source repository uses sparse checkout.' };

  const source = (await git(repo, ['rev-parse', '--show-toplevel'], { run })).replace(/\n$/, '');
  const parentReal = await realpath(parent);
  const sameDevice = runtime.sameDevice ?? ((await stat(source)).dev === (await stat(parentReal)).dev);
  const filesystem = await preflightCow(platform, sameDevice, parentReal, run);
  if (!filesystem.ok) return { fallbackReason: filesystem.reason };

  const pathOptions = { run, maxOutputBytes: GIT_PATH_LIMIT };
  const [sourceTree, targetTree, status, flags] = await Promise.all([
    git(source, ['ls-tree', '-r', '-z', 'HEAD'], pathOptions),
    git(source, ['ls-tree', '-r', '-z', 'refs/heads/' + branch], pathOptions),
    git(source, ['--no-optional-locks', '-c', 'core.fileMode=true', 'status', '--porcelain=v1', '-z', '--untracked-files=no'], pathOptions),
    git(source, ['ls-files', '-v', '--eol', '-z'], pathOptions),
  ]);
  if (![sourceTree, targetTree, status, flags].every(completeGitPaths)) {
    return { fallbackReason: 'Git path data exceeded the scan limit or was incomplete.' };
  }
  if ([sourceTree, targetTree, status, flags].some(paths => paths.includes('\ufffd'))) {
    return { fallbackReason: 'Git path data could not be decoded reliably.' };
  }
  const dirty = new Set(changedFiles(status));
  // Git can report a file clean even when its on-disk line endings differ from checkout.
  for (const entry of flags.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const meta = entry.slice(0, tab);
    const [, indexEol, worktreeEol] = meta.match(/ i\/(\S*)\s+w\/(\S*)/) ?? [];
    const expectedEol = meta.match(/\beol=(lf|crlf)\b/)?.[1];
    if (/^[a-zS] /.test(meta) || indexEol !== worktreeEol
      || (expectedEol && worktreeEol !== expectedEol && worktreeEol !== 'none')) {
      dirty.add(entry.slice(tab + 1));
    }
  }
  const files = planWorktreeFiles(sourceTree, targetTree, dirty);
  if (!('cowFiles' in files) || !files.cowFiles) return files;
  if (!files.cowFiles.length) return { checkedOutCount: files.checkoutFiles.length };
  return { ...files, source, mechanism: platform === 'darwin' ? 'apfs-clonefile' : 'linux-reflink' };
}

async function materializeSources(path: string, plan: SourceCheckout, run: typeof runProcess): Promise<WorktreeSourceCloneSummary> {
  if (!('cowFiles' in plan)) {
    return { ...plan, clonedCount: 0, strategy: 'copy', mechanism: 'standard-copy' };
  }

  const treeReal = await realpath(path);
  const { clonedCount, remaining, fallbackReason } = await cloneWorktreeFiles(plan.source, treeReal, plan.cowFiles, plan.mechanism, run);
  const checkoutFiles = [...plan.checkoutFiles, ...remaining];
  await git(treeReal, ['read-tree', 'HEAD'], { run });
  if (checkoutFiles.length) {
    await git(treeReal, ['checkout-index', '--stdin', '-z'], { run, stdin: checkoutFiles.join('\0') + '\0' });
  }
  // Quiet refresh accepts dirty files. A new checkout must fail on index mismatch.
  await git(treeReal, ['update-index', '--refresh'], { run });
  return {
    clonedCount,
    checkedOutCount: checkoutFiles.length,
    strategy: fallbackReason ? 'copy' : 'cow',
    mechanism: fallbackReason ? 'standard-copy' : plan.mechanism,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export async function createWorktree(
  root: string,
  repo: WorkspaceRepo,
  memberId: unknown,
  branchValue: unknown,
  clonePathsValue?: unknown,
  cowRuntime: CowRuntime & { forbiddenSymlinkRoots?: readonly string[]; worktreeTimeoutMs?: number } = {},
): Promise<{ path: string; sourceCloned?: WorktreeSourceCloneSummary; cloned?: WorktreeCloneSummary }> {
  const rootReal = await realpath(root);
  const path = worktreePath(rootReal, id(memberId), repo.id), branch = text(branchValue, 'branch');
  const clonePaths = normalizeClonePaths(clonePathsValue);
  await git(repo.path, ['check-ref-format', '--branch', branch]);
  await git(repo.path, ['show-ref', '--verify', '--', 'refs/heads/' + branch]);
  for (const rel of clonePaths) {
    const tracked = (await git(repo.path, ['ls-files', '--', ':(literal)' + rel])).trim();
    if (tracked) {
      throw failedPrecondition(
        `clonePath "${rel}" contains Git-tracked files; choose an untracked cache directory instead.`,
        { clonePath: rel },
      );
    }
  }
  const parent = dirname(path);
  for (const directory of [dirname(parent), parent]) {
    await mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await localEntry(directory))?.isDirectory()) throw failedPrecondition('工作树父目录已变更。');
  }
  const parentIdentity = await localEntry(parent);
  if (!parentIdentity?.isDirectory() || !isPathWithin(rootReal, parent)) {
    throw failedPrecondition('工作树父目录已变更或位于工作区之外。');
  }
  const existing = () => invalidArgument('没能创建工作区副本，目标目录已存在。请换一个空目录或清理后再试。',
    { code: 'WORKTREE_DIR_EXISTS' });
  if (await lstat(path).catch(error => { if (!absent(error)) throw error; })) throw existing();
  const sourcePlan = await planSourceCheckout(repo.path, dirname(path), branch, cowRuntime);
  const checkoutArgs = 'cowFiles' in sourcePlan ? ['--no-checkout'] : [];
  if (!sameFile(await localEntry(parent), parentIdentity)) throw failedPrecondition('工作树父目录已变更。');
  await mkdir(path).catch(error => { throw error.code === 'EEXIST' ? existing() : error; });
  const claimed = await localEntry(path);
  if (!claimed?.isDirectory()) throw failedPrecondition('工作树目录已变更。');
  const stillOwned = async () => sameFile(await localEntry(parent), parentIdentity) && sameFile(await localEntry(path), claimed);

  try {
    await git(repo.path, ['worktree', 'add', ...checkoutArgs, '--', path, branch], {
      run: cowRuntime.run, timeoutMs: cowRuntime.worktreeTimeoutMs ?? 600_000,
    });
    if (!await stillOwned()) throw failedPrecondition('工作树目录已变更。');
    const sourceCloned = await materializeSources(path, sourcePlan, cowRuntime.run ?? runProcess);
    if (!clonePaths.length) return { path, sourceCloned };

    const repoReal = await realpath(repo.path);
    const treeReal = await realpath(path);
    const memberReal = dirname(treeReal);
    const allowedSymlinkRoot = inside(rootReal, memberReal) ? dirname(repoReal) : undefined;
    const forbiddenRoots = [workspacePaths(rootReal).hikoo, ...(cowRuntime.forbiddenSymlinkRoots ?? [])];
    const copied: string[] = [], skipped: string[] = [];
    let strategy: CowStrategy = 'cow';
    let mechanism: CowMechanism = 'standard-copy';
    let fallbackReason: string | undefined;

    for (const rel of clonePaths) {
      const srcCandidate = join(repoReal, rel);
      let srcReal: string;
      try { srcReal = await realpath(srcCandidate); } catch (e) { if (absent(e)) { skipped.push(rel); continue; } throw e; }
      if (!inside(repoReal, srcReal)) throw invalidArgument('clonePath escapes the repository root: ' + rel);
      const dst = join(treeReal, rel);
      if (!inside(treeReal, dst)) throw invalidArgument('clonePath escapes the worktree root: ' + rel);
      try { await lstat(dst); skipped.push(rel); continue; } catch (e) { if (!absent(e)) throw e; }
      const symlinkRewrites = (await stat(srcReal)).isDirectory()
        ? await inspectSourceSymlinks(srcReal, {
          allowedSymlinkRoot: srcReal === srcCandidate ? allowedSymlinkRoot : undefined,
          forbiddenRoots,
        })
        : undefined;
      const res = await cowClone(srcReal, dst, { symlinkRewrites, forceCopy: cowRuntime.forceCopy });
      copied.push(rel);
      if (res.strategy === 'copy') {
        strategy = 'copy';
        mechanism = 'standard-copy';
        fallbackReason ??= res.fallbackReason;
      } else if (strategy === 'cow') {
        mechanism = res.mechanism;
      }
    }
    if (!copied.length) strategy = 'copy';
    return {
      path,
      sourceCloned,
      cloned: { copied, skipped, strategy, mechanism, ...(fallbackReason ? { fallbackReason } : {}) },
    };
  } catch (error) {
    try {
      if (await stillOwned()) {
        await git(repo.path, ['worktree', 'remove', '--force', '--', path]).catch(() => undefined);
        if (await stillOwned()) await rm(path, { recursive: true, force: true });
      }
    } catch { /* Preserve the checkout failure. */ }
    await git(repo.path, ['worktree', 'prune']).catch(() => undefined);
    throw error;
  }
}
export async function removeWorktree(root: string, memberId: unknown, repoId: unknown, base = workspacePaths(root).worktrees) {
  const member = id(memberId), repo = id(repoId);
  const path = join(base, member, repo);
  const tree = await inspectLinkedWorktree(path, member, repo);
  if (!tree) throw notFound('Worktree not found.');
  if (tree.changes.length) throw failedPrecondition('Worktree contains uncommitted files.', { dirtyWorktrees: [{ ...tree, files: tree.changes }] });
  await git(root, ['--git-dir', tree.commonDir, 'worktree', 'remove', '--', path]);
  for (const directory of [dirname(path), base]) {
    await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (!absent(error) && error.code !== 'ENOTEMPTY') throw error;
    });
  }
  return { removed: true };
}
