import { lstat, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { DETAIL_CODES, failedPrecondition, forbidden, isVortexError, notSupported } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, inspectRelayCleanupGuard, inspectWorkspacePath, readGroup, readWorkspaceFile, removeResource, verifyWorkspacePath, workspaceLocationPaths,
  writeWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceReasonCode } from './contract.js';
import { git } from './git.js';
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

export async function cleanupActivity(service: Workspaces, { root, entry }: WorkspaceFileScope) {
  const [sessions, relay, group] = await Promise.all([
    service.active(entry.id, true), inspectRelayCleanupGuard(root), readGroup(root),
  ]);
  const groupActive = Boolean(group && group.lifecycle !== 'paused' && group.lifecycle !== 'completed');
  return { sessions, relay, group, groupActive };
}

type CleanupActivity = Awaited<ReturnType<typeof cleanupActivity>>;
export type TrashBlocker = { kind: 'protected' | 'in_use'; reasonCode: WorkspaceReasonCode; reason: string };

function activeUse(activity: CleanupActivity): TrashBlocker | undefined {
  if (activity.relay.blocked) return { kind: 'in_use', reasonCode: 'RELAY_ACTIVE', reason: '工作区仍有接力线程或子 Agent 工作树。' };
  if (activity.sessions.length) return { kind: 'in_use', reasonCode: 'ACTIVE_SESSION', reason: '工作区仍有活动或待启动的会话。' };
}

export function trashActivityBlocker(activity: CleanupActivity, path: string | undefined, repos: WorkspaceGitRepo[], clonePaths: string[] = []) {
  const temporary = ['worktrees', '.hikoo/worktrees', 'artifacts', '.hikoo/tmp', '.hikoo/runs', 'node_modules', 'dist'];
  if (path === undefined || temporary.some(directory => includesPath(directory, path) || includesPath(path, directory)) ||
      clonePaths.some(clone => includesPath(clone, path) || includesPath(path, clone)) ||
      repos.some(repo => includesPath(repo.summary.relativePath, path) || includesPath(path, repo.summary.relativePath))) {
    return activeUse(activity);
  }
}

export function archiveBlocker(activity: Awaited<ReturnType<typeof cleanupActivity>>, historianRunning: boolean) {
  const active = activeUse(activity);
  if (active) return { ...active, code: active.reasonCode === 'RELAY_ACTIVE' ? 'RELAY_ACTIVE' : 'WORKSPACE_ACTIVE_SESSIONS' } as const;
  if (historianRunning) return { code: 'HISTORIAN_BUSY', kind: 'in_use', reasonCode: 'HISTORIAN_BUSY', reason: '知识沉淀正在运行。' } as const;
  if (activity.groupActive) return { code: 'WORKSPACE_GROUP_BOUND', kind: 'protected', reasonCode: 'GROUP_ACTIVE', reason: '请先暂停或结项关联项目组。' } as const;
}

export const incompleteScanBlocker: TrashBlocker = {
  kind: 'protected', reasonCode: 'SCAN_INCOMPLETE', reason: '扫描未能确认该目录内的仓库状态。',
};

export function trashBlocker(scope: WorkspaceFileScope, relativePath: string, repos: WorkspaceGitRepo[], directory = false): TrashBlocker | undefined {
  const path = join(scope.root, relativePath);
  const registration = scope.registrations.find(other => workspaceLocationPaths(other).some(location => pathsOverlap(path, location)));
  if (registration || scope.protectedPaths.some(other => pathsOverlap(path, other)))
    return { kind: 'protected', reasonCode: 'PROTECTED_PATH',
      reason: registration ? '与已登记的工作区或仓库重叠（' + registration.workspaceId + '）。' : '与受保护的位置重叠。' };
  for (const repo of repos) {
    if (!includesPath(relativePath, repo.summary.relativePath)) continue;
    const registeredTrees = repo.worktrees?.filter(tree => !tree.prunable) ?? [];
    if (repo.linked && registeredTrees.some(tree => tree.path === repo.path && tree.locked))
      return { kind: 'protected', reasonCode: 'WORKTREE_LOCKED', reason: '该 Git 工作树已锁定。' };
    if (!repo.linked && registeredTrees.some(tree => !inside(path, tree.path)))
      return { kind: 'protected', reasonCode: 'HAS_OTHER_WORKTREES', reason: '该仓库还有其他 Git 工作树。' };
  }
  if (directory && repos.some(repo => repo.summary.gitStatusUnknown && !repo.revision && includesPath(relativePath, repo.summary.relativePath)))
    return incompleteScanBlocker;
}

export function blockedTrash({ kind, reason, reasonCode }: TrashBlocker) {
  return { kind, reason, reasonCode, code: kind === 'in_use' ? 'IN_USE' : 'PROTECTED' } as const;
}

async function pruneMovedWorktrees(scope: WorkspaceFileScope, repos: WorkspaceGitRepo[], removedPath: string) {
  const warnings: string[] = [];
  const moved = repos.filter(repo => repo.linked && repo.commonDir && includesPath(removedPath, repo.summary.relativePath));
  if (!moved.length) return warnings;
  for (const commonDir of new Set(moved.map(repo => repo.commonDir!))) {
    if (inside(join(scope.root, removedPath), commonDir)) continue;
    try {
      const registered = await Promise.all(scope.document.repos.map(repo => realpath(repo.path).catch(error => {
        if (!ioMissing(error)) throw error;
      })));
      const knownRoots = [...registered, ...repos.filter(repo => !repo.linked).map(repo => repo.path)];
      const first = moved.find(repo => repo.commonDir === commonDir)!;
      const source = first.worktrees?.[0];
      if (source && !source.prunable && inside(scope.root, source.path) && join(source.path, '.git') === commonDir &&
          (await lstat(commonDir)).isDirectory()) knownRoots.push(source.path);
      if (!knownRoots.some(root => root && join(root, '.git') === commonDir) ||
          scope.protectedPaths.some(path => inside(path, commonDir)) || await realpath(commonDir) !== commonDir)
        throw forbidden('Git common directory is outside the approved repositories.');
      const missing = new Set(moved.filter(repo => repo.commonDir === commonDir).map(repo => repo.path));
      for (const tree of first.worktrees ?? []) {
        if (missing.has(tree.path) || tree.locked) continue;
        const valid = await lstat(join(tree.path, '.git')).then(info => info.isFile() || info.isDirectory(), error => {
          if (!ioMissing(error)) throw error;
          return false;
        });
        if (!valid) throw failedPrecondition('Other worktrees would also be pruned.');
      }
      const args = ['--git-dir', commonDir, 'worktree', 'prune', '--expire', 'now'];
      const options = { env: { ...process.env, LC_ALL: 'C' }, requireCompleteOutput: true };
      const administrativePaths = moved.filter(repo => repo.commonDir === commonDir && repo.gitDir)
        .map(repo => 'Removing ' + relative(commonDir, repo.gitDir!).split(sep).join('/') + ':');
      const preview = (await git(scope.root, [...args, '--dry-run', '--verbose'], { ...options, output: 'stderr' })).trim().split('\n').filter(Boolean);
      if (!preview.length || preview.some(line => !administrativePaths.some(path => line.startsWith(path))))
        throw failedPrecondition('Git prune targets could not be restricted to the moved worktrees.');
      await git(scope.root, args, options);
    } catch {
      warnings.push('已移入废纸篓，Git 工作树登记需在原仓库中手动清理。');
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
  if (current.root !== scope.root) throw forbidden('Workspace root changed.');
  await verifyWorkspacePath(scope.root, relativePath, target.identity);
  const receipt = await service.host.callCapability<{ trashed?: boolean }>('hikoo.core', 'locations.trashItem',
    { workspaceId: scope.entry.id, relativePath });
  if (receipt?.trashed !== true) throw notSupported('系统废纸篓不可用。', { code: DETAIL_CODES.TRASH_UNAVAILABLE });
  return pruneMovedWorktrees(scope, repos, relativePath);
}

export async function snapshotRepoPaths({ document }: Pick<WorkspaceFileScope, 'document'>) {
  return new Map(await Promise.all(document.repos.map(async ({ id, path }) =>
    [id, { path, canonical: await canonicalSandboxPath(path) }] as const)));
}

export async function pruneWorkspaceMetadata(scope: WorkspaceFileScope, moved: string[],
  previousPaths: Awaited<ReturnType<typeof snapshotRepoPaths>>) {
  if (!moved.length) return [];
  const document = await readWorkspaceFile(scope.root);
  if (!document || document.id !== scope.entry.id) throw failedPrecondition('Workspace metadata changed.');
  const removedPaths = moved.map(path => join(scope.root, path));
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
    if (inside(scope.root, path) && removedPaths.some(removed => inside(removed, path)) && await isGone(path)) prunedRepoIds.push(repo.id);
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

export function trashFailure(error: unknown): { code: 'PROTECTED' | 'NOT_FOUND' | 'TRASH_UNAVAILABLE' | 'FAILED';
  kind: 'protected' | 'failed'; reason: string; reasonCode: WorkspaceReasonCode } {
  if (isVortexError(error)) {
    if (error.code === 'FORBIDDEN') {
      const reasonCode = error.details?.reasonCode;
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

