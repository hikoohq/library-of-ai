import { lstat, realpath } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { DETAIL_CODES, failedPrecondition, forbidden, invalidArgument, isVortexError, notSupported } from '@hikoo-core/ai-law-contracts';
import { acquireWorkspaceArtifactLock, inspectWorkspacePath, removeStaleWorkspaceTmpLink, resolveWorkspaceArchived, workspacePaths } from '@hikoo-core/ai-scroll-spec';
import { archiveBlocker, blockedTrash, cleanupActivity, collapsePaths, incompleteScanBlocker, moveWorkspaceItem, pruneWorkspaceMetadata,
  removeWorkspaceRegistration, snapshotRepoPaths, trashActivityBlocker, trashBlocker, trashFailure, type TrashBlocker } from './workspace-trash.js';
import type { WorkspaceArtifacts } from './artifacts.js';
import type { CleanupCategoryId, CleanupItem, WorkspaceCleanupExecuteInput,
  WorkspaceCleanupExecuteResponse, WorkspaceCleanupInspectResponse } from './contract.js';
import { cleanupBlockers, listWorktrees } from './git.js';
import { dirtyRepoDetail, gitRisks, isWorkspaceWorktree, readWorktreeRegistrations, scanWorkspaceGit, workspaceRevision, type WorkspaceGitRepo } from './workspace-git.js';
import { hasManagedArtifactRoot, includesPath, ioMissing, relativeTo, scanWorkspaceTree, workspaceFileScope, workspaceLocation,
  type TreeNode, type WorkspaceFileScope } from './workspace-tree.js';
import { inside } from './paths.js';
import type { Historian } from './historian.js';
import type { Workspaces } from './workspaces.js';

const categories: readonly CleanupCategoryId[] = ['clonedRepos', 'clonedMaterials', 'tempAndBuild', 'docs', 'mountedRepos', 'otherFiles', 'chatArchive'];
const chatArchive = '.hikoo';
const shortLink = '/short-link';
const archiveChanged = () => failedPrecondition('清理计划已变化，请重新检查。', { code: 'CLEANUP_PLAN_CHANGED' });
type ArchiveBlockerCode = 'RELAY_ACTIVE' | 'WORKSPACE_ACTIVE_SESSIONS' | 'HISTORIAN_BUSY' | 'WORKSPACE_GROUP_BOUND';
const archiveBlockedError = (code: ArchiveBlockerCode, reason: string, trashed?: string[]) =>
  failedPrecondition(reason, { code, ...(trashed && { trashed }) });

type Candidate = { item: CleanupItem; node?: TreeNode; blocker?: TrashBlocker; affectedRepos?: Set<WorkspaceGitRepo> };

const unsafeShortLink: TrashBlocker = {
  kind: 'protected', reasonCode: 'TMP_LINK_UNSAFE', reason: '短链仍有效或归属无法确认。',
};
const mountedSource: TrashBlocker = {
  kind: 'protected', reasonCode: 'PROTECTED_PATH', reason: '原始仓库及其文件由原位置管理。',
};

function rollUpProtection(candidates: Map<string, Candidate>) {
  const byDepth = [...candidates.values()].sort((a, b) =>
    (b.item.relativePath?.length ?? 0) - (a.item.relativePath?.length ?? 0));
  for (const child of byDepth) {
    const { relativePath, selectable, defaultChecked, requiresConfirm, risk } = child.item;
    if (!relativePath || (selectable && defaultChecked && !requiresConfirm)) continue;
    for (let path = posix.dirname(relativePath); path !== '.'; path = posix.dirname(path)) {
      const parent = candidates.get(path);
      if (!parent) continue;
      parent.item.defaultChecked = false;
      if (child.blocker && (!parent.blocker || child.blocker.kind === 'in_use' && parent.blocker.kind !== 'in_use')) {
        parent.blocker = child.blocker;
        parent.item.selectable = false;
        parent.item.blockedReason = child.blocker.reason;
        parent.item.reasonCode = child.blocker.reasonCode;
      }
      if (selectable || requiresConfirm) parent.item.requiresConfirm = true;
      if (risk) {
        parent.item.risk = { ...(parent.item.risk ?? { kind: risk.kind }), warningText: '该目录包含需要单独确认的条目。' };
      }
      if (child.affectedRepos) {
        parent.affectedRepos ??= new Set();
        for (const repo of child.affectedRepos) parent.affectedRepos.add(repo);
      }
      break;
    }
  }
  for (const { item, affectedRepos } of byDepth) {
    if (affectedRepos?.size) item.affectedRepos = [...affectedRepos]
      .map(dirtyRepoDetail).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }
}

function selectedBytes(candidates: Candidate[]) {
  return collapsePaths(candidates, candidate => candidate.item.relativePath ?? candidate.item.id)
    .reduce((sum, { item }) => sum + item.bytes, 0);
}

function classifyTemp(relativePath: string, insideClone: boolean, managedRoot: boolean) {
  if (relativePath === '.hikoo/runs' || (managedRoot && relativePath === 'artifacts')) return true;
  if (relativePath.startsWith('.hikoo/tmp/'))
    return relativePath.slice('.hikoo/tmp/'.length).split('/').length === 1 && relativePath !== '.hikoo/tmp/events.lock';
  return insideClone && ['node_modules', 'dist'].includes(posix.basename(relativePath));
}

export class WorkspaceCleanup {
  constructor(private readonly service: Workspaces, private readonly artifacts: WorkspaceArtifacts,
    private readonly historian: Pick<Historian, 'isRunning' | 'suspend' | 'release' | 'forget'>) {}

  private async plan(scope: WorkspaceFileScope) {
    const { entry, root, document } = scope;
    const [tree, activity, environment, managedRoot, sourcePaths] = await Promise.all([
      scanWorkspaceTree(scope, '', 2_500, 100_000), cleanupActivity(this.service, scope), this.artifacts.environment(scope),
      hasManagedArtifactRoot(root, document), snapshotRepoPaths(scope),
    ]);
    const repos = await scanWorkspaceGit(scope, tree.nodes);
    const historianRunning = this.historian.isRunning(entry.id);
    const archiveGuard = archiveBlocker(activity, historianRunning);
    const groupCompleted = activity.group?.lifecycle === 'completed';
    const archive = resolveWorkspaceArchived(document, activity.group?.lifecycle as string | undefined);
    const clonePaths = document.clonedPaths?.map(row => row.path) ?? [];
    const gitByPath = new Map(repos.map(repo => [repo.summary.relativePath, repo]));
    const ownedWorktrees = new Set(repos.filter(repo => repo.linked && isWorkspaceWorktree(scope, repo.path, repo.worktrees, sourcePaths)));
    const originalRepos = repos.filter(repo => !repo.summary.isCloned && !ownedWorktrees.has(repo));
    const protectedNodes = [...tree.nodes.values()].filter(node => node.protected);
    const candidates = new Map<string, Candidate>();

    for (const node of tree.nodes.values()) {
      const path = node.relativePath;
      if (!path || !(node.info.isDirectory() || node.info.isFile())) continue;
      const repo = gitByPath.get(path), worktree = repo !== undefined && ownedWorktrees.has(repo);
      const clone = clonePaths.find(clone => includesPath(clone, path));
      const isTemp = worktree || classifyTemp(path, clone !== undefined && clone !== path, managedRoot);
      const category: CleanupCategoryId | undefined = path === chatArchive ? 'chatArchive'
        : clonePaths.includes(path) ? repo ? 'clonedRepos' : 'clonedMaterials'
        : worktree ? 'tempAndBuild'
        : repo ? repo.summary.isCloned ? 'clonedRepos' : 'mountedRepos'
        : isTemp ? 'tempAndBuild' : undefined;
      if (!category || path.split('/').some(part => part.toLowerCase() === '.git')) continue;
      const risky = gitRisks(repos, [path]);
      const insideOriginal = originalRepos.some(({ summary: original }) => includesPath(path, original.relativePath) ||
        (!includesPath(chatArchive, path) && !worktree && includesPath(original.relativePath, path) &&
          (clone === undefined || includesPath(clone, original.relativePath))));
      const blocker = (insideOriginal || protectedNodes.some(child => includesPath(path, child.relativePath)) ? mountedSource : undefined) ??
        (category === 'chatArchive' ? archiveGuard : trashActivityBlocker(activity, path, repos, clonePaths)) ??
        trashBlocker(scope, path, repos, node.info.isDirectory()) ??
        (node.incomplete ? incompleteScanBlocker : undefined);
      const riskRepo = risky[0];
      const risk = category === 'chatArchive' ? { kind: 'chat_archive' as const }
        : riskRepo ? { kind: 'dirty_git' as const, ...dirtyRepoDetail(riskRepo) }
        : category === 'mountedRepos' ? { kind: 'mounted_repo' as const } : undefined;
      const recommend = !blocker && !risky.length &&
        (category === 'clonedRepos' || category === 'clonedMaterials' || category === 'tempAndBuild');
      const item: CleanupItem = { id: path, categoryId: category, label: basename(node.path), relativePath: path,
        bytes: node.bytes, bytesPartial: node.bytesPartial || undefined, mtime: node.info.mtime.toISOString(),
        defaultChecked: Boolean(recommend), selectable: !blocker, blockedReason: blocker?.reason, reasonCode: blocker?.reasonCode,
        requiresConfirm: Boolean(risk) || undefined, risk };
      const affectedRepos = new Set(risky);
      if (repo && (!item.defaultChecked || item.requiresConfirm || !item.selectable)) affectedRepos.add(repo);
      candidates.set(item.id, { item, node, blocker, affectedRepos: affectedRepos.size ? affectedRepos : undefined });
    }
    for (const repo of document.repos) {
      const path = await realpath(repo.path).catch(error => { if (!ioMissing(error)) throw error; return repo.path; });
      if (inside(root, path)) continue;
      const id = '/external:' + repo.id;
      const blocker = { kind: 'protected', reasonCode: 'EXTERNAL_MOUNT', reason: '外部挂载仓由原位置管理。' } as const;
      candidates.set(id, { item: { id, categoryId: 'mountedRepos', label: basename(path), externalPath: path,
        bytes: 0, defaultChecked: false, selectable: false, blockedReason: blocker.reason, reasonCode: blocker.reasonCode }, blocker });
    }
    const { stale, ...tmpLink } = environment.tmpLink;
    if (tmpLink.exists) {
      const blocker = trashActivityBlocker(activity, undefined, repos) ?? (stale ? undefined : unsafeShortLink);
      const selectable = !blocker;
      candidates.set(shortLink, { item: { id: shortLink, categoryId: 'tempAndBuild', label: '临时目录短链', bytes: 0,
        defaultChecked: selectable, selectable, blockedReason: blocker?.reason, reasonCode: blocker?.reasonCode }, blocker });
    }
    rollUpProtection(candidates);
    for (const { item } of candidates.values()) {
      if (!item.relativePath) continue;
      const segments = item.relativePath.split('/');
      for (let end = segments.length - 1; end > 0; end--) {
        const parent = candidates.get(segments.slice(0, end).join('/'))?.item;
        if (parent?.selectable) { item.parentItemId = parent.id; break; }
      }
    }
    const rows = [...candidates.values()].sort((a, b) => a.item.id.localeCompare(b.item.id));
    const ownership = document.ownership ?? 'unknown';
    const hikooManagedReclaimBytes = selectedBytes(rows.filter(({ item }) => item.defaultChecked));
    const planRevision = workspaceRevision([
      entry.id, root, ownership, tree.rootNode.info.dev, tree.rootNode.info.ino, activity.group?.lifecycle, activity.sessions, activity.relay.blocked, historianRunning,
      tmpLink.target, stale, rows.map(({ item, node }) => [item.id, item.categoryId, item.selectable, item.defaultChecked, item.requiresConfirm, item.reasonCode,
        item.affectedRepos,
        node?.info.dev, node?.info.ino, node?.incomplete, node?.info.isFile() ? node.info.mtimeMs : undefined]),
      repos.map(repo => [repo.summary.relativePath, repo.summary.gitStatusUnknown, repo.revision]),
    ]);
    const response: WorkspaceCleanupInspectResponse = {
      workspaceId: entry.id, rootPath: root, planRevision, totalBytes: tree.rootNode.bytes, totalBytesPartial: tree.rootNode.bytesPartial,
      recommendedReclaimBytes: hikooManagedReclaimBytes, ownership, hikooManagedReclaimBytes, archived: archive,
      groupCompleted, hasBoundGroup: Boolean(activity.group), activeSessionCount: activity.sessions.length, activeSessions: activity.sessions,
      relayActive: activity.relay.blocked, historianRunning,
      categories: categories.map(id => {
        const members = rows.filter(({ item }) => item.categoryId === id);
        return { id, bytes: selectedBytes(members), bytesPartial: members.some(({ item }) => item.bytesPartial) || undefined,
          itemCount: members.length, items: members.map(({ item }) => item) };
      }),
      tmpLink, externWorktrees: environment.externWorktrees, sandbox: environment.sandbox,
    };
    return { response, candidates, repos };
  }

  async inspect(workspaceId: string) {
    return (await this.plan(await workspaceFileScope(this.service, workspaceId))).response;
  }

  async execute(input: WorkspaceCleanupExecuteInput): Promise<WorkspaceCleanupExecuteResponse> {
    const { workspaceId } = input;
    const root = (await workspaceLocation(this.service, workspaceId)).root;
    const unlock = await acquireWorkspaceArtifactLock(root);
    try {
      const scope = await workspaceFileScope(this.service, workspaceId);
      if (scope.root !== root) throw archiveChanged();
      const { response, candidates, repos } = await this.plan(scope);
      if (input.planRevision !== response.planRevision) throw archiveChanged();
      const result: WorkspaceCleanupExecuteResponse = { trashed: [], skipped: [], warnings: [], freedBytes: 0, prunedRepoIds: [],
        unregistered: false, tmpLinkRemoved: false };
      const selected: Candidate[] = [];
      const skip = (item: Pick<CleanupItem, 'id' | 'label'>, failure: Omit<WorkspaceCleanupExecuteResponse['skipped'][number], 'id' | 'label'>) =>
        result.skipped.push({ id: item.id, label: item.label, ...failure });
      for (const id of new Set(input.itemIds)) {
        const candidate = candidates.get(id), item = candidate?.item;
        if (!candidate || !item) {
          skip({ id, label: id }, { kind: 'failed', code: 'NOT_FOUND', reasonCode: 'NOT_FOUND', reason: '未找到该清理条目。' });
          continue;
        }
        if (candidate.blocker) {
          skip(item, blockedTrash(candidate.blocker));
          continue;
        }
        if (item.requiresConfirm && (id === chatArchive ? !input.confirmChatArchive : !input.confirmRiskyIds?.includes(id))) {
          skip(item, { kind: 'risk_unconfirmed', code: 'RISK_UNCONFIRMED', reasonCode: 'RISK_UNCONFIRMED', reason: '尚未确认此条目的清理风险。' });
          continue;
        }
        selected.push(candidate);
      }
      const targets = collapsePaths(selected, candidate => candidate.item.relativePath ?? candidate.item.id);
      if (!targets.length) return result;
      const previousPaths = await snapshotRepoPaths(scope);
      const activity = await cleanupActivity(this.service, scope);
      const clonePaths = scope.document.clonedPaths?.map(row => row.path);
      let stopping: Promise<void> | undefined;
      const reclaim = () => stopping ??= this.service.reclaimServices(workspaceId);
      const moved: string[] = [];
      function recordTrash(item: CleanupItem, warnings: string[]) {
        const { id, label, relativePath, bytes } = item;
        result.trashed.push({ id, label, relativePath, bytes });
        result.warnings.push(...warnings);
        result.freedBytes += bytes;
      }
      for (const { item, node } of targets) {
        if (item.id === chatArchive) continue;
        try {
          const busy = trashActivityBlocker(activity, item.relativePath, repos, clonePaths);
          if (busy) { skip(item, blockedTrash(busy)); continue; }
          if (item.id === shortLink) {
            await reclaim();
            if (await removeStaleWorkspaceTmpLink(root)) result.tmpLinkRemoved = true;
            else skip(item, blockedTrash(unsafeShortLink));
            continue;
          }
          const path = item.relativePath!;
          await reclaim();
          if (node && !await lstat(node.path).then(info => info.dev === node.info.dev && info.ino === node.info.ino, () => false))
            throw archiveChanged();
          const warnings = await moveWorkspaceItem(this.service, scope, path, repos);
          moved.push(path);
          recordTrash(item, warnings);
        } catch (error) { skip(item, trashFailure(error)); }
      }
      try { result.prunedRepoIds = await pruneWorkspaceMetadata(scope, moved, previousPaths); }
      catch { result.warnings.push('已移走所选条目，工作区来源或仓库登记尚未同步。'); }

      const archive = targets.find(({ item }) => item.id === chatArchive)?.item;
      if (archive) {
        const blocker = archiveBlocker(await cleanupActivity(this.service, scope), this.historian.isRunning(workspaceId));
        if (blocker) skip(archive, blockedTrash(blocker));
        else {
          await reclaim();
          this.historian.suspend(workspaceId);
          try {
            const warnings = await moveWorkspaceItem(this.service, scope, chatArchive, repos);
            recordTrash(archive, warnings);
            try {
              await removeWorkspaceRegistration(this.service, workspaceId);
              result.unregistered = true;
              this.historian.forget(workspaceId);
            } catch { result.warnings.push('聊天归档已移入废纸篓，工作区登记需单独移除。'); }
          } catch (error) { skip(archive, trashFailure(error)); }
          finally { this.historian.release(workspaceId); }
        }
      }
      if (!result.trashed.length && !result.tmpLinkRemoved && result.skipped.some(row => row.code === 'TRASH_UNAVAILABLE'))
        throw notSupported('系统废纸篓不可用。', { code: DETAIL_CODES.TRASH_UNAVAILABLE });
      return result;
    } finally { await unlock(); }
  }
}

export async function legacyWorkspaceCleanup(service: Workspaces, workspaceId: string) {
  const { root } = await service.location(workspaceId);
  if (inside(workspacePaths(root).hikoo, await realpath(service.home)))
    throw failedPrecondition('This workspace folder holds the Hikoo home; cleanup would delete it.');
  const unlock = await acquireWorkspaceArtifactLock(root);
  try {
    const current = await workspaceFileScope(service, workspaceId);
    if (current.root !== root) throw archiveChanged();
    const activity = await cleanupActivity(service, current);
    const blocked = archiveBlocker(activity, false);
    if (blocked) throw archiveBlockedError(blocked.code, blocked.reason);
    const registered = new Set(await Promise.all(current.document.repos.map(repo => realpath(repo.path).catch(() => repo.path))));
    const trees = (await listWorktrees(root, { includeUntracked: true })).filter(tree => !registered.has(tree.path));
    const blockers = cleanupBlockers(activity.sessions, trees);
    if (blockers.activeSessions.length || blockers.dirtyWorktrees.length) throw failedPrecondition('Workspace cleanup is blocked.', blockers);
    const scan = await scanWorkspaceTree(current, '', 2_500, 100_000);
    if (scan.nodes.get(chatArchive)?.incomplete) throw archiveChanged();
    const repos = await scanWorkspaceGit(current, scan.nodes, Infinity);
    const previousPaths = await snapshotRepoPaths(current);
    const ownershipError = () => forbidden('无法确认 Git 工作树由本工作区托管，已保留原目录。', { reasonCode: 'PROTECTED_PATH' });
    const owned = (repo?: WorkspaceGitRepo) =>
      repo?.linked && isWorkspaceWorktree(current, repo.path, repo.worktrees, previousPaths);
    for (const repo of repos) {
      if (repo.summary.relativePath.startsWith('.hikoo/worktrees/') &&
          (repo.summary.dirtyCount || !repo.revision || !owned(repo)))
        throw failedPrecondition('Workspace cleanup is blocked by a Git worktree.');
    }
    const selected = await Promise.all(trees.map(async tree => {
      if (!owned(repos.find(repo => repo.path === tree.path))) throw ownershipError();
      return inspectWorkspacePath(root, relativeTo(root, tree.path));
    }));
    const moved: string[] = [];
    await service.reclaimServices(workspaceId);
    try {
      const latest = await workspaceFileScope(service, workspaceId);
      if (latest.root !== root) throw archiveChanged();
      const sources = await snapshotRepoPaths(latest);
      for (const target of selected) {
        if (!isWorkspaceWorktree(latest, target.path, await readWorktreeRegistrations(target.path), sources)) throw ownershipError();
        await moveWorkspaceItem(service, latest, target.relativePath, repos, target.identity);
        moved.push(target.relativePath);
      }
    } catch (error) {
      if (moved.length) throw failedPrecondition('Workspace cleanup moved some worktrees before stopping.', {
        trashed: moved, reason: isVortexError(error) ? error.message : String(error),
      });
      throw error;
    }
    await pruneWorkspaceMetadata(current, moved, previousPaths);
    const finalBlocker = archiveBlocker(await cleanupActivity(service, current), false);
    if (finalBlocker) throw archiveBlockedError(finalBlocker.code, finalBlocker.reason, moved);
    await moveWorkspaceItem(service, current, chatArchive, repos);
    await removeWorkspaceRegistration(service, workspaceId);
    return { removed: true as const };
  } finally { await unlock(); }
}
