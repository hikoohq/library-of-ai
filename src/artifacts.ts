import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { invalidArgument, isVortexError, type HarnessAdapter } from '@hikoo-core/ai-law-contracts';
import { acquireWorkspaceArtifactLock, canonicalSandboxPath, inspectRelayCleanupGuard, inspectWorkspaceTmpLink, isWorkspaceVolumeRoot, legacyPermissionIdentity, otherWorkspaceLocations,
  probeWorkspaceSandbox, readCatalog, readGroup, resolveEffectivePermissionMode, resolveSandboxPolicy,
  removeStaleWorkspaceTmpLink, workspacePaths, workspaceQuarantineName, workspaceSandboxWriteRoots,
  type WorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { ArtifactCategory, ArtifactCategoryId, ArtifactItem, WorkspaceArtifactsCleanResult, WorkspaceArtifactsInspect, WorkspaceSandboxInspect } from './contract.js';
import { localEntry, moveArtifact, sameFile } from './artifact-move.js';
import { cleanupBlockers, git, inspectLinkedWorktree, removeWorktree } from './git.js';
import { inside, isId } from './paths.js';
import { isWorkspaceWorktree, readWorktreeRegistrations } from './workspace-git.js';
import { snapshotRepoPaths } from './workspace-trash.js';
import { hasManagedArtifactRoot } from './workspace-tree.js';
import type { Workspaces } from './workspaces.js';

type CategoryId = ArtifactCategoryId;
type Selection = { workspaceId: string; categories?: CategoryId[]; itemIds?: string[] };
type Location = Awaited<ReturnType<Workspaces['location']>>;
type ArtifactLocation = Location & { registrations?: Awaited<ReturnType<typeof otherWorkspaceLocations>> };
type Totals = { bytes: number; fileCount: number; dirCount: number; mtime: number };
type Scan = Totals & { reclaimable: boolean; kept: boolean };
type Candidate = { category: CategoryId; item: ArtifactItem; totals: Totals;
  worktreeBase?: string; worktreeEntry?: Awaited<ReturnType<typeof localEntry>> };

const categoryIds: CategoryId[] = ['worktrees', 'sandboxTmp', 'buildArtifacts'];
const emptyTotals = (): Totals => ({ bytes: 0, fileCount: 0, dirCount: 0, mtime: 0 });
const activityReason = '工作区有活动会话或多身份接力，请先停止会话并处理子 Agent 工作树。';
const protectedReason = '包含受保护的路径、Git 仓库或运行锁。';
const unsafeReason = '路径已变更或不是工作区内的普通目录。';
const emptyReason = '暂无可回收内容。';
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

function contains(root: string, path: string) {
  return process.platform === 'darwin'
    ? inside(root.normalize('NFC').toLowerCase(), path.normalize('NFC').toLowerCase()) : inside(root, path);
}

function overlaps(left: string, right: string) { return contains(left, right) || contains(right, left); }

function artifactGuard(root: string, protectedPaths: string[]) {
  const eventsLock = join(workspacePaths(root).tmp, 'events.lock');
  return (path: string) => contains(eventsLock, path) || protectedPaths.some(other => contains(other, path));
}

function addTotals(target: Totals, value: Totals) {
  target.bytes += value.bytes;
  target.fileCount += value.fileCount;
  target.dirCount += value.dirCount;
  target.mtime = Math.max(target.mtime, value.mtime);
}

async function localDirectories(path: string): Promise<string[]> {
  if (!(await localEntry(path))?.isDirectory()) return [];
  return (await readdir(path, { withFileTypes: true }).catch(missing) ?? [])
    .filter(entry => entry.isDirectory() && isId(entry.name)).map(entry => entry.name);
}

function summarize(category: CategoryId, candidates: Candidate[]): ArtifactCategory {
  const items = candidates.filter(candidate => candidate.category === category);
  const totals = emptyTotals();
  for (const { totals: value } of items) addTotals(totals, value);
  const reclaimable = items.some(({ item }) => item.reclaimable);
  return { id: category, bytes: totals.bytes, fileCount: totals.fileCount, dirCount: totals.dirCount, reclaimable,
    ...(totals.mtime > 0 && { lastModified: new Date(totals.mtime).toISOString() }),
    ...(!reclaimable && { blockedReason: items[0]?.item.blockedReason ?? emptyReason }),
    items: items.map(({ item }) => item) };
}

async function groupCompleted(groupFile: string): Promise<boolean> {
  const entry = await localEntry(groupFile);
  if (!entry?.isFile()) return false;
  const file = await open(groupFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  if (!file) return false;
  try {
    const identity = await file.stat({ bigint: true });
    return identity.isFile() && sameFile(identity, entry) && JSON.parse(await file.readFile('utf8'))?.lifecycle === 'completed';
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally { await file.close(); }
}

async function scan(path: string, keep?: (path: string) => boolean, rootEntry = true): Promise<Scan> {
  const result: Scan = { ...emptyTotals(), reclaimable: false, kept: false };
  const entry = await localEntry(path);
  if (!entry) {
    result.kept = Boolean(await lstat(path).catch(missing));
    return result;
  }

  result.mtime = Number(entry.mtimeMs);
  if (entry.isFile()) { result.fileCount = 1; result.bytes = Number(entry.size); }
  if (entry.isDirectory()) result.dirCount = 1;
  if (keep && (keep(path) || (entry.isDirectory() && await lstat(join(path, '.git')).catch(missing)))) {
    result.kept = true;
    return result;
  }

  if (entry.isDirectory()) {
    for (const name of await readdir(path).catch(missing) ?? []) {
      const child = await scan(join(path, name), keep, false);
      addTotals(result, child);
      result.reclaimable ||= child.reclaimable;
      result.kept ||= child.kept;
    }
  }
  if (!rootEntry && !result.kept) result.reclaimable = true;
  return result;
}

async function quarantineDirectory(root: string) {
  const { hikoo } = workspacePaths(root);
  if (!(await localEntry(hikoo))?.isDirectory()) throw invalidArgument(unsafeReason);
  const base = join(hikoo, workspaceQuarantineName);
  await mkdir(base, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
  const entry = await localEntry(base);
  if (!entry?.isDirectory() || (process.platform !== 'win32' && (entry.mode & 0o077n) !== 0n) ||
      (process.getuid && entry.uid !== BigInt(process.getuid())))
    throw invalidArgument(unsafeReason);
  return mkdtemp(join(base, 'clean-'));
}

async function reclaimContents(root: string, directory: string, keep: (path: string) => boolean) {
  const initial = await localEntry(directory);
  const result = {
    changed: false,
    freedBytes: 0,
    skipped: new Set<string>(),
    skippedKinds: new Set<'protected' | 'in_use' | 'permission' | 'failed'>(),
    warnings: [] as string[],
  };
  if (!initial?.isDirectory() || keep(directory)) {
    result.skipped.add(unsafeReason);
    result.skippedKinds.add('protected');
    return result;
  }
  const staging = await quarantineDirectory(root);
  const identity = await localEntry(staging);
  if (!identity?.isDirectory()) throw invalidArgument(unsafeReason);
  const stagingIdentity = identity;

  async function erase(staged: string) {
    const entry = await localEntry(staged);
    if (!entry || !sameFile(await localEntry(staging), stagingIdentity)) throw invalidArgument(unsafeReason);
    if (entry.isDirectory()) {
      for (const child of await readdir(staged)) await erase(join(staged, child));
      await rmdir(staged);
    } else {
      await unlink(staged);
      if (entry.isFile() && entry.nlink === 1n) result.freedBytes += Number(entry.size);
    }
    result.changed = true;
  }

  async function reclaim(path: string) {
    try {
      const entry = await localEntry(path);
      if (!entry || keep(path) || path === directory) { result.skipped.add(protectedReason); result.skippedKinds.add('protected'); return; }
      if (entry.isDirectory()) {
        if (await lstat(join(path, '.git')).catch(missing)) { result.skipped.add(protectedReason); result.skippedKinds.add('protected'); return; }
        if ((await scan(path, keep)).kept) {
          for (const name of await readdir(path)) await reclaim(join(path, name));
          return;
        }
      }
      const parent = dirname(path), parentEntry = await localEntry(parent);
      if (!parentEntry?.isDirectory() || !sameFile(await localEntry(path), entry) ||
          !sameFile(await localEntry(directory), initial!) || !sameFile(await localEntry(staging), stagingIdentity)) {
        result.skipped.add(unsafeReason);
        result.skippedKinds.add('protected');
        return;
      }

      const staged = join(staging, randomUUID());
      await moveArtifact(root, { path, parent: parentEntry, entry }, { path: staged, parent: stagingIdentity });
      try {
        if (!sameFile(await localEntry(staging), stagingIdentity) || !sameFile(await localEntry(staged), entry)) {
          throw invalidArgument(unsafeReason);
        }
        await erase(staged);
      } catch (error) {
        if (!sameFile(await localEntry(staging), stagingIdentity)) {
          result.warnings.push('隔离目录位置已变更，未继续删除。');
        } else if (await lstat(staged).catch(missing)) {
          await moveArtifact(root, { path: staged, parent: stagingIdentity, entry }, { path, parent: parentEntry })
            .catch(() => result.warnings.push('未完成回收的内容保留在 ' + staging));
        }
        throw error;
      }
    } catch (error) {
      if (!isVortexError(error) && !(error as NodeJS.ErrnoException).code) throw error;
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode === 'EACCES' || errCode === 'EPERM') {
        result.skippedKinds.add('permission');
        result.skipped.add('没有操作权限，请检查该目录权限后重新扫描并清理这一项。');
      } else {
        result.skippedKinds.add('failed');
        result.skipped.add('未能完成清理，请检查目录状态后重试。');
      }
    }
  }
  try {
    for (const name of await readdir(directory).catch(missing) ?? []) await reclaim(join(directory, name));
  } finally {
    if (sameFile(await localEntry(staging), stagingIdentity)) {
      await rmdir(staging).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY') result.warnings.push('未能移除临时隔离目录 ' + staging);
      });
    }
  }
  return result;
}

async function externalWorktrees(root: string, document: WorkspaceFile, workspaceRoots: string[], repoPaths: string[]) {
  const knownRoots = [root, ...workspaceRoots];
  const result = new Map<string, WorkspaceArtifactsInspect['externWorktrees'][number]>();
  for (const repo of document.repos) {
    if (!await realpath(repo.path).catch(missing)) continue;
    const output = await git(repo.path, ['worktree', 'list', '--porcelain', '-z']);
    // Git lists the primary worktree first. NUL separators preserve names containing whitespace.
    for (const record of output.split('\0\0').slice(1)) {
      const [head, ...fields] = record.split('\0');
      if (!head.startsWith('worktree ') || fields.some(field => field.startsWith('prunable'))) continue;
      const path = await realpath(head.slice('worktree '.length)).catch(missing);
      if (!path || result.has(path) || [...repoPaths, ...knownRoots].some(registered => contains(registered, path))) continue;
      const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
      result.set(path, { repoId: repo.id, path, ...(branch && { branch }) });
    }
  }
  return [...result.values()];
}

export class WorkspaceArtifacts {
  constructor(private readonly service: Workspaces) {}

  private async location(workspaceId: string) {
    const location = await this.service.location(workspaceId);
    if (isWorkspaceVolumeRoot(location.root)) throw invalidArgument('A volume root cannot be managed as a workspace artifact directory.');
    return location;
  }

  private async activity({ entry, root }: Location) {
    const [sessions, relay] = await Promise.all([
      this.service.active(entry.id, true), inspectRelayCleanupGuard(root),
    ]);
    return { sessions, protected: sessions.length > 0 || relay.blocked };
  }

  private async registeredPaths({ entry, document, registrations }: ArtifactLocation) {
    const others = (registrations ?? await otherWorkspaceLocations(this.service.home, entry.id))
      .filter(other => !isWorkspaceVolumeRoot(other.root));
    const repositoryRoots = await Promise.all([
      ...document.repos.map(repo => realpath(repo.path).catch(missing)),
      ...(document.mountedPaths ?? []).map(canonicalSandboxPath),
      realpath(this.service.home),
    ]);
    return {
      workspaces: others.map(other => other.root),
      repositories: [...repositoryRoots.filter(path => path !== undefined), ...others.flatMap(other => [...other.repositories, ...other.mountedPaths])],
    };
  }

  private async buildRootAllowed({ root, document }: Location, path: string, protectedPaths: string[]) {
    return !protectedPaths.some(other => overlaps(path, other)) &&
      !(document.clonedPaths ?? []).some(clone => overlaps(path, join(root, clone.path))) &&
      await hasManagedArtifactRoot(root, document);
  }

  private async candidates(location: Location, protectedPaths: string[], active: boolean, selected = categoryIds, ids: string[] = [],
    tmpLink?: Awaited<ReturnType<typeof inspectWorkspaceTmpLink>>) {
    const { root, document } = location;
    const chosen = (category: CategoryId, id: string) => selected.includes(category) || ids.includes(id);
    const paths = workspacePaths(root);
    const protectedPath = (path: string) => protectedPaths.some(other => overlaps(path, other));
    const candidates: Candidate[] = [];
    if (selected.includes('worktrees') || ids.some(id => id.includes(':'))) {
      const sources = await snapshotRepoPaths(location);
      for (const [prefix, base] of [['worktrees', paths.worktrees], ['dot-hikoo', join(paths.hikoo, 'worktrees')]]) {
        const locations = selected.includes('worktrees')
          ? (await Promise.all((await localDirectories(base)).map(async memberId =>
            (await localDirectories(join(base, memberId))).map(repoId => [memberId, repoId])))).flat()
          : ids.flatMap(id => id.startsWith(prefix + ':') ? [id.slice(prefix.length + 1).split('/')] : []);
        for (const [memberId, repoId] of locations) {
          if (!isId(memberId) || !isId(repoId)) continue;
          const path = join(base, memberId, repoId);
          const worktreeEntry = await localEntry(path);
          if (!worktreeEntry?.isDirectory()) continue;
          const label = memberId + '/' + repoId;
          const id = prefix + ':' + label;
          const tree = await inspectLinkedWorktree(path, memberId, repoId).catch(error => {
            if (!isVortexError(error) || error.code !== 'FAILED_PRECONDITION') throw error;
          });
          const blockers = cleanupBlockers([], tree ? [tree] : []);
          const locked = tree && await lstat((await git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'locked'])).trim()).catch(missing);
          const owned = tree && document.ownership === 'managed' &&
            isWorkspaceWorktree(location, path, await readWorktreeRegistrations(path), sources);
          const reason = protectedPath(path) ? protectedReason
            : !tree ? '目录未登记为 Git linked worktree。'
            : !owned ? '无法确认 Git 工作树由本工作区托管。'
            : active ? activityReason
            : blockers.dirtyWorktrees.length ? '工作树有未提交的改动。'
            : locked ? 'Git 工作树已锁定。' : undefined;
          const totals = await scan(path);
          candidates.push({ category: 'worktrees', totals, worktreeBase: base, worktreeEntry, item: {
            id, label, path, bytes: totals.bytes, reclaimable: reason === undefined,
            ...(reason && { blockedReason: reason }),
            ...(tree && { worktree: { memberId, repoId, branch: tree.branch, dirtyCount: tree.changes.length } }),
          } });
        }
      }
    }
    for (const { category, id, path } of [
      { category: 'sandboxTmp', id: 'tmp', path: paths.tmp },
      { category: 'sandboxTmp', id: 'runs', path: paths.runs },
      { category: 'buildArtifacts', id: 'artifacts', path: join(root, 'artifacts') },
    ] as const) {
      if (!chosen(category, id) || !await lstat(path).catch(missing)) continue;
      const keep = artifactGuard(root, protectedPaths);
      const buildProtected = category === 'buildArtifacts' && !await this.buildRootAllowed(location, path, protectedPaths);
      const totals = buildProtected ? { ...emptyTotals(), reclaimable: false, kept: true } : await scan(path, keep);
      const reason = buildProtected ? protectedReason
        : active && category === 'sandboxTmp' ? activityReason
        : !(await localEntry(path))?.isDirectory() ? unsafeReason
        : !totals.reclaimable ? totals.kept ? protectedReason : emptyReason : undefined;
      candidates.push({ category, totals, item: { id, label: id, path, bytes: totals.bytes,
        reclaimable: reason === undefined, ...(reason && { blockedReason: reason }) } });
    }
    if (chosen('sandboxTmp', 'shortLink') && tmpLink?.exists) {
      const reason = active ? activityReason : tmpLink.valid ? '短链仍指向当前临时目录。'
        : !tmpLink.stale ? '短链归属或指向不符合安全回收条件。' : undefined;
      candidates.push({ category: 'sandboxTmp', totals: emptyTotals(), item: {
        id: 'shortLink', label: '临时目录短链', path: tmpLink.path, bytes: 0, reclaimable: reason === undefined,
        ...(reason && { blockedReason: reason }),
      } });
    }
    return candidates;
  }

  async inspect(workspaceId: string): Promise<WorkspaceArtifactsInspect> {
    const location = await this.location(workspaceId);
    const { root } = location;
    const [activity, registered, completed] = await Promise.all([
      this.activity(location), this.registeredPaths(location), groupCompleted(workspacePaths(root).group),
    ]);
    const { tmpLink, ...environment } = await this.environment(location, registered);
    const items = await this.candidates(location, this.protectedPaths(root, registered), activity.protected, categoryIds, [], tmpLink);
    const categories = categoryIds.map(category => summarize(category, items));
    const { stale: _stale, ...link } = tmpLink;
    return { workspaceId, categories, totalBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
      activeSessionCount: activity.sessions.length, groupCompleted: completed, ...environment, tmpLink: link };
  }

  async environment(location: ArtifactLocation, supplied?: Awaited<ReturnType<WorkspaceArtifacts['registeredPaths']>>) {
    const { root, document } = location;
    const registered = supplied ?? await this.registeredPaths(location);
    const [tmpLink, externWorktrees, platform, writeRoots] = await Promise.all([
      inspectWorkspaceTmpLink(root), externalWorktrees(root, document, registered.workspaces, registered.repositories),
      probeWorkspaceSandbox(), workspaceSandboxWriteRoots(root, document.repos),
    ]);
    const enabled = resolveSandboxPolicy(document.sandbox).fileScope !== 'full-machine';
    const seatCoverage = await this.seatCoverage(root, enabled, platform.supported);
    return { tmpLink, externWorktrees,
      sandbox: { ...document.sandbox, ...platform, enabled, cacheWritePaths: [],
        defaultWritePaths: [...new Set([...writeRoots, workspacePaths(root).tmp])],
        extraWritePaths: document.sandbox?.extraWritePaths ?? [], ...(seatCoverage && { seatCoverage }) } };
  }

  private async seatCoverage(root: string, enabled: boolean, supported: boolean): Promise<WorkspaceSandboxInspect['seatCoverage']> {
    const group = await readGroup(root).catch(() => undefined);
    if (!group?.members.length) return;
    type Adapter = Pick<HarnessAdapter, 'targetId' | 'kind' | 'displayName' | 'capabilities'>;
    type HarnessRow = { id: string; name: string; targetId: string; available: boolean; granted: boolean };
    const [{ resources }, list] = await Promise.all([
      readCatalog(this.service.home, ['identity', 'harness']),
      this.service.host.callCapability<{ harnesses: HarnessRow[]; adapters: Adapter[] }>(
        'hikoo.core', 'harnesses.list', {}, { pluginId: 'vortex.core' }).catch(() => undefined),
    ]);
    const harnesses = new Map(list?.harnesses?.map(row => [row.id, row]));
    const adapters = new Map(list?.adapters?.map(adapter => [adapter.targetId, adapter]));
    const identities = new Map(resources.filter(row => row.kind === 'identity').map(row => [row.id, row]));
    const installed = new Map(resources.filter(row => row.kind === 'harness').map(row => [row.id, row]));
    return group.members.map(member => {
      const identity = member.identity ? identities.get(member.identity) : undefined;
      const harnessId = identity?.harness ?? member.harness;
      const registered = harnessId ? harnesses.get(harnessId) : undefined;
      const saved = harnessId ? installed.get(harnessId) : undefined;
      const targetId = registered?.targetId ?? saved?.targetId;
      const adapter = targetId ? adapters.get(targetId) : undefined;
      const kind = adapter?.kind ?? 'unknown';
      const readOnly = resolveEffectivePermissionMode(member.permissionMode,
        legacyPermissionIdentity(member, resources)?.permissionMode) === 'read-only';
      const reasonCode = kind === 'desktop' ? 'desktop_app'
        : !registered?.available || !registered.granted || !adapter ? 'unresolved'
        : !adapter.capabilities.workspaceSandboxLaunch ? 'adapter_unadapted'
        : !supported ? 'platform_unsupported'
        : !enabled && !readOnly ? 'full_machine' : 'enforced';
      const registeredName = registered?.name;
      const engineLabel = registeredName && registeredName !== harnessId ? registeredName
        : adapter?.displayName ?? saved?.name ?? harnessId ?? member.identity ?? '未知引擎';
      return {
        memberId: member.id, memberName: member.overrideName ?? member.name,
        engineLabel,
        ...(targetId && { targetId }), kind, ...(readOnly && { readOnly }),
        writeBoundaryProtected: reasonCode === 'enforced', reasonCode,
      };
    });
  }

  private protectedPaths(root: string, registered: Awaited<ReturnType<WorkspaceArtifacts['registeredPaths']>>) {
    return [...registered.repositories, ...registered.workspaces.filter(path => contains(root, path))];
  }

  async clean({ workspaceId, categories = [], itemIds = [] }: Selection): Promise<WorkspaceArtifactsCleanResult> {
    if (!categories.length && !itemIds.length) throw invalidArgument('Select at least one artifact.');
    const location = await this.location(workspaceId);
    const { root } = location;
    const unlock = await acquireWorkspaceArtifactLock(root);
    try {
      const [activity, registered, tmpLink] = await Promise.all([
        this.activity(location), this.registeredPaths(location), inspectWorkspaceTmpLink(root),
      ]);
      const protectedPaths = this.protectedPaths(root, registered);
      const candidates = await this.candidates(location, protectedPaths, activity.protected, categories, itemIds, tmpLink);
      const result: WorkspaceArtifactsCleanResult = { freedBytes: 0, removed: [], skipped: [], warnings: [], tmpLinkRemoved: false };
      const skip = (id: string, reason: string, kind: 'protected' | 'in_use' | 'permission' | 'failed') =>
        result.skipped.push({ id, reason, kind });
      if (activity.protected && candidates.some(({ category }) => category === 'buildArtifacts'))
        result.warnings.push('工作区有活动会话或多身份接力，测试与构建产物可能正在使用。');
      for (const { category, item, worktreeBase, worktreeEntry } of candidates) {
        // Valid short links are shown for inspection, but a category clean does not select them.
        if (item.id === 'shortLink' && !item.reclaimable && !itemIds.includes(item.id)) continue;
        if (!item.reclaimable) {
          const blocked = item.blockedReason!;
          const kind = /会话|接力|运行中/.test(blocked) ? 'in_use' : 'protected';
          skip(item.id, blocked, kind);
          continue;
        }
        if (category !== 'buildArtifacts' && (await this.activity(location)).protected) {
          skip(item.id, '正在被运行中的会话使用，已跳过。请先停止对应会话，再来清理。', 'in_use');
          continue;
        }
        try {
          if (category === 'worktrees' && item.worktree) {
            const latest = await this.location(workspaceId);
            const paths = this.protectedPaths(root, await this.registeredPaths(latest));
            if (latest.root !== root || !worktreeEntry || !sameFile(await localEntry(item.path), worktreeEntry) ||
                paths.some(path => overlaps(path, item.path)) ||
                !isWorkspaceWorktree(latest, item.path, await readWorktreeRegistrations(item.path), await snapshotRepoPaths(latest))) {
              skip(item.id, protectedReason, 'protected');
              continue;
            }
            await removeWorktree(root, item.worktree.memberId, item.worktree.repoId, worktreeBase);
            result.removed.push(item.id);
            result.freedBytes += item.bytes;
          } else if (item.id === 'shortLink') {
            result.tmpLinkRemoved = await removeStaleWorkspaceTmpLink(root);
            if (result.tmpLinkRemoved) result.removed.push(item.id);
            else skip(item.id, unsafeReason, 'protected');
          } else {
            let paths = protectedPaths;
            if (category === 'buildArtifacts') {
              const latest = await this.location(workspaceId);
              paths = this.protectedPaths(root, await this.registeredPaths(latest));
              if (latest.root !== root || !await this.buildRootAllowed(latest, item.path, paths)) {
                skip(item.id, protectedReason, 'protected');
                continue;
              }
            }
            const cleaned = await reclaimContents(root, item.path, artifactGuard(root, paths));
            if (cleaned.changed) result.removed.push(item.id);
            if (cleaned.skipped.size) {
              const kind = cleaned.skippedKinds.has('permission')
                ? 'permission'
                : cleaned.skippedKinds.has('failed')
                  ? 'failed'
                  : 'protected';
              skip(item.id, [...cleaned.skipped].join(' '), kind);
            }
            result.warnings.push(...cleaned.warnings);
            result.freedBytes += cleaned.freedBytes;
          }
        } catch (error) {
          if (!isVortexError(error) && !(error as NodeJS.ErrnoException).code) throw error;
          const errCode = (error as NodeJS.ErrnoException).code;
          if (errCode === 'EACCES' || errCode === 'EPERM') {
            skip(item.id, '没有操作权限，请检查该目录权限后重新扫描并清理这一项。', 'permission');
          } else {
            skip(item.id, isVortexError(error) && /[\u4e00-\u9fff]/.test(error.message) ? error.message : '未能完成清理，请检查目录状态后重试。', 'failed');
          }
        }
      }
      for (const id of new Set(itemIds)) {
        if (!candidates.some(({ item }) => item.id === id)) skip(id, '未找到此中间产物。', 'failed');
      }
      return result;
    } finally { await unlock(); }
  }
}
