import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DETAIL_CODES, failedPrecondition, forbidden, isVortexError, notSupported } from '@hikoo-core/ai-law-contracts';
import { runProcess } from '@hikoo-core/ai-tide-core';
import { canonicalSandboxPath, inspectRelayCleanupGuard, inspectWorkspacePath, readGroup, readWorkspaceFile, removeResource, verifyWorkspacePath, workspaceLocationPaths,
  writeWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { ActiveSession, WorkspaceReasonCode } from './contract.js';
import { git, parseWorktreeRegistrations } from './git.js';
import { inside } from './paths.js';
import { includesPath, ioMissing, pathsOverlap, type WorkspaceFileScope } from './workspace-tree.js';
import type { WorkspaceGitRepo } from './workspace-git.js';
import type { Workspaces } from './workspaces.js';

export function collapsePaths<T>(items: T[], pathOf: (item: T) => string) {
  const paths = new Set(items.map(pathOf)), emitted = new Set<string>();
  return items.filter(item => {
    const path = pathOf(item);
    if (emitted.has(path)) return false;
    emitted.add(path);
    const parts = path.split('/');
    return !parts.slice(0, -1).some((_, index) => paths.has(parts.slice(0, index + 1).join('/')));
  });
}

export async function cleanupActivity(service: Workspaces, { root, entry }: Pick<WorkspaceFileScope, 'root' | 'entry'>, targetRoot = root) {
  const [sessions, relay, group] = await Promise.all([
    service.active(entry.id, true), inspectRelayCleanupGuard(root), readGroup(root),
  ]);
  const groupActive = Boolean(group && group.lifecycle !== 'paused' && group.lifecycle !== 'completed');
  const workspaceCwds = async (value: string | undefined) => {
    if (!value) return [];
    const cwd = resolve(root, value);
    const configured = !inside(root, cwd) && inside(entry.rootPath, cwd) ? join(root, relative(entry.rootPath, cwd)) : cwd;
    return [...new Set([configured, await canonicalSandboxPath(cwd)].filter(path => inside(targetRoot, path)))];
  };
  const [sessionCwds, memberPaths] = await Promise.all([
    Promise.all(sessions.map(session => workspaceCwds(session.cwd))),
    Promise.all((group?.members ?? []).filter(member => member.disabled !== true && member.cwd !== '.')
      .map(member => workspaceCwds(member.cwd))),
  ]);
  return { root: targetRoot, sessions, sessionCwds, memberCwds: [...new Set(memberPaths.flat().filter(cwd => cwd !== targetRoot))].sort(),
    relay, group, groupActive };
}

type CleanupActivity = Awaited<ReturnType<typeof cleanupActivity>>;
export type TrashBlocker = { kind: 'protected' | 'in_use'; reasonCode: WorkspaceReasonCode; reason: string };

export function workdirBlocker(activity: CleanupActivity, target: string): (TrashBlocker & { activeSessions?: ActiveSession[] }) | undefined {
  const activeSessions = activity.sessions.filter((_, index) => activity.sessionCwds[index].some(cwd => inside(target, cwd)));
  if (activeSessions.length)
    return { kind: 'in_use', reasonCode: 'ACTIVE_SESSION', reason: '该目录正被运行或待启动的会话占用。', activeSessions };
  if (activity.memberCwds.some(cwd => inside(target, cwd)))
    return { kind: 'in_use', reasonCode: 'MEMBER_WORKDIR', reason: '该目录仍被项目组成员设为专属工作目录，请先切换成员工作目录后再清理。' };
}

function activeUse(activity: CleanupActivity): TrashBlocker | undefined {
  if (activity.relay.blocked) return { kind: 'in_use', reasonCode: 'RELAY_ACTIVE', reason: '工作区仍有接力线程或子 Agent 工作树。' };
  if (activity.sessions.length) return { kind: 'in_use', reasonCode: 'ACTIVE_SESSION', reason: '工作区仍有活动或待启动的会话。' };
}

export function trashActivityBlocker(activity: CleanupActivity, path: string | undefined, repos: WorkspaceGitRepo[], clonePaths: string[] = []) {
  if (path !== undefined && path !== '.hikoo') {
    const blocker = workdirBlocker(activity, join(activity.root, path));
    if (blocker) return blocker;
  }
  const temporary = ['worktrees', '.hikoo/worktrees', 'artifacts', '.hikoo/tmp', '.hikoo/runs', 'node_modules', 'dist'];
  if (path === undefined || temporary.some(directory => includesPath(directory, path) || includesPath(path, directory)) ||
      clonePaths.some(clone => includesPath(clone, path) || includesPath(path, clone)) ||
      repos.some(repo => includesPath(repo.summary.relativePath, path) || includesPath(path, repo.summary.relativePath))) {
    return activeUse(activity);
  }
}

export function archiveBlocker(activity: CleanupActivity, historianRunning: boolean): TrashBlocker | undefined {
  const active = activeUse(activity);
  if (active) return active;
  if (historianRunning) return { kind: 'in_use', reasonCode: 'HISTORIAN_BUSY', reason: '知识沉淀正在运行。' };
  if (activity.groupActive) return { kind: 'protected', reasonCode: 'GROUP_ACTIVE', reason: '请先暂停或结项关联项目组。' };
}

export const incompleteScanBlocker: TrashBlocker = {
  kind: 'protected', reasonCode: 'SCAN_INCOMPLETE', reason: '扫描未能确认该目录内的仓库状态。',
};

export function trashBlocker(scope: WorkspaceFileScope, relativePath: string, repos: WorkspaceGitRepo[], directory = false): TrashBlocker | undefined {
  const path = join(scope.root, relativePath);
  if (scope.prefix && (inside(path, scope.root) || scope.document.mountedPaths?.some(mount => inside(path, mount))))
    return { kind: 'protected', reasonCode: 'EXTERNAL_MOUNT', reason: '不能移除外部挂载根目录或其上级目录。' };
  const registration = scope.registrations.find(other => workspaceLocationPaths(other).some(location =>
    scope.prefix ? inside(path, location) : pathsOverlap(path, location)));
  if (registration || scope.protectedPaths.some(other => pathsOverlap(path, other)))
    return { kind: 'protected', reasonCode: 'PROTECTED_PATH',
      reason: registration ? '与已登记的工作区或仓库重叠（' + registration.workspaceId + '）。' : '与受保护的位置重叠。' };
  for (const repo of repos) {
    if (!includesPath(relativePath, repo.summary.relativePath)) continue;
    const registeredTrees = repo.worktrees?.filter(tree => !tree.prunable) ?? [];
    if (repo.kind === 'linked' && registeredTrees.some(tree => tree.path === repo.path && tree.locked))
      return { kind: 'protected', reasonCode: 'WORKTREE_LOCKED', reason: '该 Git 工作树已锁定。' };
    if (repo.kind === 'main' && registeredTrees.some(tree => !inside(path, tree.path)))
      return { kind: 'protected', reasonCode: 'HAS_OTHER_WORKTREES', reason: '该仓库还有其他 Git 工作树。' };
  }
  if (directory && repos.some(repo => repo.summary.gitStatusUnknown && !repo.revision && includesPath(relativePath, repo.summary.relativePath)))
    return incompleteScanBlocker;
}

export function blockedTrash({ kind, reason, reasonCode }: TrashBlocker) {
  return { kind, reason, reasonCode, code: kind === 'in_use' ? 'IN_USE' : 'PROTECTED' } as const;
}

type MovedWorktree = WorkspaceGitRepo & { commonDir: string; gitDir: string };
const pruneWarning = '已移入废纸篓，Git 工作树登记需在原仓库中手动清理。';

async function approvedWorktrees(scope: WorkspaceFileScope, repos: WorkspaceGitRepo[], removedPath: string) {
  const moved = repos.filter((repo): repo is MovedWorktree => Boolean(repo.kind === 'linked' && repo.commonDir && repo.gitDir &&
    includesPath(removedPath, repo.summary.relativePath) && !inside(join(scope.root, removedPath), repo.commonDir)));
  if (!moved.length) return { approved: moved, hasUnapproved: false };
  const actual = (path: string) => realpath(path).catch(() => undefined);
  const registered = await Promise.all(scope.document.repos.map(repo => actual(repo.path)));
  const knownRoots = [...registered, ...repos.filter(repo => repo.kind === 'main').map(repo => repo.path)];
  const approved: MovedWorktree[] = [];
  for (const tree of moved) {
    const { commonDir, gitDir, worktrees } = tree;
    if (dirname(gitDir) !== join(commonDir, 'worktrees') || scope.protectedPaths.some(parent => inside(parent, commonDir))) continue;
    const source = worktrees?.[0];
    const known = knownRoots.some(root => root && (root === commonDir || join(root, '.git') === commonDir));
    const localSource = source && !source.prunable && inside(scope.root, source.path) && join(source.path, '.git') === commonDir &&
      await lstat(commonDir).then(info => info.isDirectory(), () => false);
    if ((known || localSource) && await actual(commonDir) === commonDir && await actual(gitDir) === gitDir) approved.push(tree);
  }
  return { approved, hasUnapproved: approved.length !== moved.length };
}

async function preserveWorktreeObjects(path: string, stage: string, commonDir: string, headSha: string) {
  const [index, detached] = await Promise.all([
    git(path, ['ls-files', '-s', '-z'], { requireCompleteOutput: true }),
    headSha ? git(path, ['rev-list', '--objects', '--no-object-names', headSha, '--not', '--branches', '--tags', '--remotes'],
      { requireCompleteOutput: true }) : '',
  ]);
  const objects = new Set(detached.split(/\r?\n/).filter(Boolean));
  for (const row of index.split('\0')) {
    const [mode, sha] = row.split(' ', 2);
    // A gitlink names a commit in the submodule's repository.
    if (mode !== '160000' && sha && !/^0+$/.test(sha)) objects.add(sha);
  }
  const objectDir = join(stage, 'objects');
  const info = join(objectDir, 'info'), pack = join(objectDir, 'pack');
  await mkdir(objectDir);
  await mkdir(info);
  await writeFile(join(info, 'alternates'), join(commonDir, 'objects') + '\n', { flag: 'wx' });
  if (objects.size) {
    await mkdir(pack);
    await git(path, ['pack-objects', '-q', join(pack, 'pack')], { stdin: [...objects].join('\n') + '\n' });
  }
  await Promise.all(['heads', 'tags'].map(ref => mkdir(join(stage, 'refs', ref), { recursive: true })));
  const sourceConfig = join(commonDir, 'config');
  if (await lstat(sourceConfig).then(info => info.isFile(), error => { if (!ioMissing(error)) throw error; return false; })) {
    const config = join(stage, 'config');
    await rm(config, { force: true });
    await copyFile(sourceConfig, config);
    await git(path, ['config', '--file', config, '--replace-all', 'core.bare', 'false']);
    await git(path, ['config', '--file', config, '--replace-all', 'core.worktree', '..']);
  }
}

async function stageWorktree({ path, gitDir, commonDir }: MovedWorktree) {
  const marker = join(path, '.git');
  const pointer = (await lstat(marker)).isFile() && /^gitdir: (.+)$/s.exec((await readFile(marker, 'utf8')).trimEnd())?.[1];
  if (!pointer || await realpath(resolve(path, pointer)) !== gitDir) throw failedPrecondition('Git worktree pointer changed.');
  const headSha = (await git(path, ['rev-parse', '--quiet', '--verify', 'HEAD'], { allowMissing: true })).trim();
  const stage = await mkdtemp(join(path, '.git.hikoo-stage-'));
  const original = join(stage, '.hikoo-orig-gitfile');
  let originalSaved = false;
  const identity = await lstat(stage);
  try {
    await cp(gitDir, stage, { recursive: true, verbatimSymlinks: true });
    const head = join(stage, 'HEAD');
    await copyFile(head, join(stage, '.hikoo-orig-head'));
    if (headSha) {
      await rm(head);
      await writeFile(head, headSha + '\n', { flag: 'wx' });
    }
    await rm(join(stage, 'gitdir'), { force: true });
    await rm(join(stage, 'commondir'), { force: true });
    await preserveWorktreeObjects(path, stage, commonDir, headSha);
    await rename(marker, original);
    originalSaved = true;
    try { await rename(stage, marker); }
    catch (error) {
      await rename(original, marker);
      originalSaved = false;
      throw error;
    }
  } finally {
    if (!originalSaved) await rm(stage, { recursive: true, force: true });
  }
  return async () => {
    const current = await lstat(marker).catch(error => { if (!ioMissing(error)) throw error; });
    if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return;
    await rename(marker, stage);
    try { await rename(original, marker); }
    catch (error) {
      await rename(stage, marker);
      throw error;
    }
    await rm(stage, { recursive: true, force: true });
  };
}

async function pruneMovedWorktrees(root: string, moved: MovedWorktree[]) {
  const warnings: string[] = [];
  for (const commonDir of new Set(moved.map(repo => repo.commonDir))) {
    const worktrees = moved.filter(repo => repo.commonDir === commonDir);
    try {
      const missing = new Set(worktrees.map(repo => repo.path));
      const options = { env: { ...process.env, LC_ALL: 'C' }, requireCompleteOutput: true };
      const current = parseWorktreeRegistrations(await git(root, ['--git-dir', commonDir, 'worktree', 'list', '--porcelain', '-z'], options));
      for (const tree of current) {
        if (tree.locked) continue;
        const checkout = await canonicalSandboxPath(tree.path);
        if (missing.has(checkout) || checkout === commonDir) continue;
        const valid = await lstat(join(checkout, '.git')).then(info => info.isFile() || info.isDirectory(), error => {
          if (!ioMissing(error)) throw error;
          return false;
        });
        if (!valid) throw failedPrecondition('Other worktrees would also be pruned.');
      }
      const args = ['--git-dir', commonDir, 'worktree', 'prune', '--expire', 'now'];
      const administrativePaths = worktrees.map(repo => 'Removing ' + relative(commonDir, repo.gitDir).split(sep).join('/') + ':');
      const preview = (await git(root, [...args, '--dry-run', '--verbose'], { ...options, output: 'stderr' })).trim().split('\n').filter(Boolean);
      if (!preview.length || preview.some(line => !administrativePaths.some(path => line.startsWith(path))))
        throw failedPrecondition('Git prune targets could not be restricted to the moved worktrees.');
      await git(root, args, options);
    } catch {
      warnings.push(pruneWarning);
    }
  }
  return warnings;
}

export async function moveWorkspaceItem(service: Workspaces, scope: WorkspaceFileScope, relativePath: string,
  repos: WorkspaceGitRepo[], expectedIdentity?: string) {
  const target = await inspectWorkspacePath(scope.root, relativePath);
  if (expectedIdentity !== undefined && target.identity !== expectedIdentity)
    throw failedPrecondition('工作区条目已变化。', { code: 'CLEANUP_PLAN_CHANGED' });
  const blocker = trashBlocker(scope, relativePath, repos, target.info.isDirectory());
  if (blocker) throw forbidden(blocker.reason, { reasonCode: blocker.reasonCode });
  const current = await service.location(scope.entry.id);
  if (current.root !== scope.workspaceRoot) throw forbidden('Workspace root changed.');
  const { approved, hasUnapproved } = await approvedWorktrees({ ...scope, document: current.document }, repos, relativePath);
  const rollback: Array<() => Promise<void>> = [];
  try {
    if (relativePath !== '.hikoo') {
      const activity = await cleanupActivity(service, current, scope.root);
      const busy = trashActivityBlocker(activity, relativePath, repos, scope.prefix ? [] : current.document.clonedPaths?.map(row => row.path));
      if (busy) throw forbidden(busy.reason, { reasonCode: busy.reasonCode });
    }
    await verifyWorkspacePath(scope.root, relativePath, target.identity);
    for (const tree of approved) rollback.push(await stageWorktree(tree));
    if (approved.length) await verifyWorkspacePath(scope.root, relativePath, target.identity);
    const receipt = scope.prefix ? await trashExternal(target.path)
      : await service.host.callCapability<{ trashed?: boolean }>('hikoo.core', 'locations.trashItem',
        { workspaceId: scope.entry.id, relativePath });
    if (receipt?.trashed !== true) throw notSupported('系统废纸篓不可用。', { code: DETAIL_CODES.TRASH_UNAVAILABLE });
  } catch (error) {
    const reverted = await Promise.allSettled(rollback.reverse().map(restore => restore()));
    if (reverted.some(result => result.status === 'rejected'))
      throw failedPrecondition('废纸篓操作失败，Git 工作树未能还原原始指针，请检查当前目录后重试。');
    throw error;
  }
  const warnings = await pruneMovedWorktrees(scope.root, approved);
  if (hasUnapproved && !warnings.includes(pruneWarning)) warnings.push(pruneWarning);
  return warnings;
}

async function trashExternal(path: string) {
  // Core's workspace Trash RPC can only address files beneath the workspace root.
  const result = process.platform === 'darwin' ? await runProcess('/usr/bin/trash', [path], { timeoutMs: 25_000 })
    : process.platform === 'linux' ? await runProcess('/usr/bin/gio', ['trash', '--', path], { timeoutMs: 25_000 }) : undefined;
  return { trashed: result?.code === 0 };
}

export async function snapshotRepoPaths({ document }: Pick<WorkspaceFileScope, 'document'>) {
  return new Map(await Promise.all(document.repos.map(async ({ id, path }) =>
    [id, { path, canonical: await canonicalSandboxPath(path) }] as const)));
}

export async function pruneWorkspaceMetadata(scope: WorkspaceFileScope, moved: string[],
  previousPaths: Awaited<ReturnType<typeof snapshotRepoPaths>>, externalMoves: string[] = []) {
  if (!moved.length && !externalMoves.length) return [];
  const document = await readWorkspaceFile(scope.root);
  if (!document || document.id !== scope.entry.id) throw failedPrecondition('Workspace metadata changed.');
  const removedPaths = [...moved.map(path => join(scope.root, path)), ...externalMoves];
  const isGone = (path: string) => lstat(path).then(() => false, error => {
    if (!ioMissing(error)) throw error;
    return true;
  });
  const prunedRepoIds: string[] = [];
  const repos: typeof document.repos = [];
  for (const repo of document.repos) {
    const previous = previousPaths.get(repo.id);
    // Find the canonical parent of a missing path, including when the whole parent was moved.
    const path = previous?.path === repo.path ? previous.canonical : await canonicalSandboxPath(repo.path);
    if (removedPaths.some(removed => inside(removed, path)) && await isGone(path)) prunedRepoIds.push(repo.id);
    else repos.push(repo);
  }
  const clonedPaths = document.clonedPaths?.filter(entry => moved.every(path => !includesPath(path, entry.path)));
  if (prunedRepoIds.length || (clonedPaths?.length !== document.clonedPaths?.length))
    await writeWorkspaceFile(scope.root, { ...document, repos, ...(clonedPaths && { clonedPaths }) });
  return prunedRepoIds;
}

export async function removeWorkspaceRegistration(service: Workspaces, workspaceId: string) {
  await removeResource(service.home, 'workspace', workspaceId);
  await service.host.callCapability('hikoo.core', 'tags.remove', { kind: 'workspace', id: workspaceId }).catch(() => undefined);
}

export function trashFailure(error: unknown): { code: 'PROTECTED' | 'IN_USE' | 'NOT_FOUND' | 'TRASH_UNAVAILABLE' | 'FAILED';
  kind: 'protected' | 'in_use' | 'failed'; reason: string; reasonCode: WorkspaceReasonCode } {
  if (isVortexError(error)) {
    if (error.code === 'FORBIDDEN') {
      const reasonCode = error.details?.reasonCode;
      if (reasonCode === 'ACTIVE_SESSION' || reasonCode === 'MEMBER_WORKDIR' || reasonCode === 'RELAY_ACTIVE')
        return { kind: 'in_use', code: 'IN_USE', reason: error.message, reasonCode };
      return { kind: 'protected', code: 'PROTECTED', reason: error.message,
        reasonCode: reasonCode === 'WORKTREE_LOCKED' || reasonCode === 'HAS_OTHER_WORKTREES' || reasonCode === 'SCAN_INCOMPLETE'
          ? reasonCode : 'PROTECTED_PATH' };
    }
    if (error.code === 'NOT_FOUND') return { kind: 'failed', code: 'NOT_FOUND', reasonCode: 'NOT_FOUND', reason: error.message };
    if (error.details?.code === DETAIL_CODES.TRASH_UNAVAILABLE)
      return { kind: 'failed', code: 'TRASH_UNAVAILABLE', reasonCode: 'TRASH_UNAVAILABLE', reason: error.message };
  }
  return { kind: 'failed', code: 'FAILED', reasonCode: 'FAILED', reason: '系统未能移动此条目，请检查当前状态后重试。' };
}

