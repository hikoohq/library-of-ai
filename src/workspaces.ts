import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { failedPrecondition, hasAsciiWorkspaceSlug, invalidArgument, isVortexError, notFound, type CoreIdentityItem, type GlobalHistorianConfig,
  type IdentitiesListResult, type PluginHostBridge, type PluginLogger, type WorkspaceServicesRpc } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, createWorkspaceInDefaultDir, findAvailableWorkspaceId, inspectRelayCleanupGuard, MAX_WORKSPACE_CLONED_PATHS, normalizeUserTags, readCatalog, readGlobalHistorianConfig, readGroup, readResource, readUserTagsFile, readWorkspaceFile,
  removeResource, resolveEffectiveHistorianConfig, resolveResourceUserTags, resolveSessionRoute, resolveWorkspaceArchived, resolveWorkspaceExtraWritePaths,
  validateWorkspaceFile, validateWorkspaceSandboxPolicy, workspacePaths, workspaceRelativePath, worktreePath, writeGroup, writeResource, writeWorkspaceFile,
  type Document, type WorkspaceEntry, type WorkspaceFile, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { cowClone, inspectSourceSymlinks, type SymlinkRewrite } from './cow.js';
import { absent, id, inside, text } from './paths.js';
import { cleanupBlockers, createBranch, createWorktree, git, hasLinkedWorktree, listBranches, listWorktrees,
  normalizeClonePaths, removeWorktree, scanWorktreePaths, type Worktree } from './git.js';
import { exportWorkspace, normalizeExportExcludes } from './export.js';
import { legacyWorkspaceCleanup } from './workspace-cleanup.js';
import { cloneProvenance, relativeTo } from './workspace-tree.js';
import type { ActiveSession, LaunchIdentitiesResponse, LaunchIdentityRouteMode, WorkspaceAdapterCapabilities, WorkspaceDetailData as WorkspaceDetail,
  WorkspaceGroupSummary, WorkspaceIdentitySummary } from './contract.js';

export type { WorkspaceGroupSummary };

async function requireRelayCleanup(root: string) {
  const guard = await inspectRelayCleanupGuard(root);
  if (guard.blocked) throw failedPrecondition('工作区存在活跃的多身份接力线程或未清理的子 Agent 工作树，请先停止或清理后再操作。',
    { code: 'RELAY_ACTIVE', ...guard });
}

interface WorkspaceUpdate {
  workspaceId: string;
  name?: string;
  repos?: WorkspaceRepo[];
  description?: string;
  archived?: boolean;
  rootPath?: string;
  cowPolicy?: WorkspaceFile['cowPolicy'];
  sandbox?: WorkspaceFile['sandbox'];
  defaultClonePaths?: string[];
  exportExcludes?: string[];
}

interface WorktreeLaunch {
  workspaceId: string;
  memberId: string;
  repoId: string;
  identity?: string;
  harness?: string;
}

function launchCapabilities(item: CoreIdentityItem, routeMode: 'harness' | 'identity' | 'gateway', desktop?: WorkspaceAdapterCapabilities) {
  const issue = item.issues.find(issue => issue.severity === 'error');
  if (issue) {
    const reason = `身份配置有误（${issue.code}），请修正后再启动。`;
    return { canOpenTerminal: false, canOpenDesktop: false, terminalReason: reason, desktopReason: reason };
  }
  if (routeMode === 'gateway') return { canOpenTerminal: false, canOpenDesktop: false,
    terminalReason: '网关身份暂不支持直接拉起终端。', desktopReason: '网关身份暂不支持在原生桌面端打开。' };
  if (routeMode === 'identity') return { canOpenTerminal: true, canOpenDesktop: false,
    desktopReason: '多开隔离身份仅支持在终端中拉起' };
  const desktopReason = !desktop?.openDesktop ? '当前引擎未提供桌面端启动能力。'
    : desktop.openDesktopDirectory === false ? '当前桌面端暂不支持直接打开指定 Worktree 目录，请使用终端拉起。' : undefined;
  return { canOpenTerminal: true, canOpenDesktop: desktopReason === undefined, ...(desktopReason ? { desktopReason } : {}) };
}

function groupLifecycleOf(group: Document): WorkspaceGroupSummary['lifecycle'] {
  return group.lifecycle === 'active' || group.lifecycle === 'paused' || group.lifecycle === 'completed'
    ? group.lifecycle
    : undefined;
}

function summarizeGroup(group: Awaited<ReturnType<typeof readGroup>>): WorkspaceGroupSummary | undefined {
  if (!group) return undefined;
  const lifecycle = groupLifecycleOf(group);
  return {
    name: group.name,
    leadMemberId: group.leadMemberId,
    memberCount: group.members.length,
    ...(lifecycle ? { lifecycle } : {}),
  };
}

async function readGroupSummary(root: string): Promise<WorkspaceGroupSummary | undefined> {
  return summarizeGroup(await readGroup(root).catch(() => undefined));
}

async function groupDetail(home: string, root: string, workspace: WorkspaceFile) {
  const group = await readGroup(root).catch(() => undefined);
  const groupSummary = summarizeGroup(group);
  const refs = [...(group?.members ?? []), { identity: workspace.historian?.identityId, harness: workspace.historian?.harnessId }];
  const associatedIdentities: WorkspaceIdentitySummary[] = [];
  if (!refs.some(({ identity, harness }) => identity || harness)) return { group: groupSummary, identityIds: [], associatedIdentities };
  const { resources } = await readCatalog(home, ['identity', 'harness']);
  const byRef = new Map(resources.map(item => [item.kind + ':' + item.id, item]));
  const seen = new Set<string>();
  for (const { identity, harness } of refs) {
    const key = identity ? 'identity:' + identity : 'harness:' + harness;
    const item = byRef.get(key);
    if (!item || seen.has(key)) continue;
    seen.add(key);
    associatedIdentities.push({ id: item.id, name: item.name, ref: identity ? { identity } : { harness: item.id } });
  }
  return { group: groupSummary,
    identityIds: associatedIdentities.filter(({ ref }) => 'identity' in ref).map(({ id }) => id), associatedIdentities };
}

async function matchingWorkspace(root: string, workspaceId: string): Promise<WorkspaceFile> {
  const document = await readWorkspaceFile(root);
  if (!document || document.id !== workspaceId) throw failedPrecondition('Workspace registration does not match its document.');
  return document;
}

function withoutSource(repo: WorkspaceRepo): WorkspaceRepo {
  const { origin: _origin, clonedFrom: _source, clonedAt: _time, isCloned: _cloned, ...rest } = repo;
  return rest;
}

function effectiveHistorian(global: GlobalHistorianConfig, workspace?: WorkspaceFile) {
  try { return resolveEffectiveHistorianConfig(global, workspace?.historian); }
  catch (error) {
    if (!isVortexError(error) || error.code !== 'INVALID_ARGUMENT') throw error;
    return resolveEffectiveHistorianConfig(global);
  }
}

export class Workspaces {
  constructor(readonly home: string, readonly host: PluginHostBridge, private readonly logger: Pick<PluginLogger, 'warn'> = console) {}
  private readUserTagsStore() {
    return readUserTagsFile(this.home).catch(() => ({ specVersion: '1' as const, items: {} }));
  }
  async list() {
    const [catalog, global, tagStore] = await Promise.all([
      readCatalog(this.home, ['workspace']), readGlobalHistorianConfig(this.home), this.readUserTagsStore(),
    ]);
    const entries = catalog.resources.filter(entry => entry.kind === 'workspace');
    const workspaces = await Promise.all(entries.map(async entry => {
      const [location, activeSessions] = await Promise.all([
        this.registeredLocation(entry).catch(() => undefined),
        this.active(entry.id).catch(() => []),
      ]);
      const { mode, config: historian } = effectiveHistorian(global, location?.document);
      const userTags = resolveResourceUserTags(tagStore, 'workspace', entry.id);
      const summary = {
        ...entry,
        userTags,
        cowPolicy: location?.document.cowPolicy ?? 'auto',
        repoCount: location?.document.repos.length ?? 0,
        activeSessionCount: activeSessions.length,
        historianMode: mode,
        historianEnabled: historian.enabled,
        ...(historian.identityId ? { historianIdentityId: historian.identityId } : {}),
        ...(historian.harnessId ? { historianHarnessId: historian.harnessId } : {}),
      };
      if (!location) return { ...summary, archived: false, worktreeCount: 0, rootMissing: true };

      const [worktrees, group] = await Promise.all([
        scanWorktreePaths(location.root),
        readGroupSummary(location.root),
      ]);
      const archived = resolveWorkspaceArchived(location.document, group?.lifecycle);
      return { ...summary, archived, description: location.document.description, worktreeCount: worktrees.length, group };
    }));
    return { workspaces, issues: catalog.errors };
  }
  private async workspaceEntry(value: unknown): Promise<WorkspaceEntry> {
    return await readResource(this.home, 'workspace', id(value)) as WorkspaceEntry;
  }
  private async registeredLocation(entry: WorkspaceEntry) {
    const root = await realpath(entry.rootPath);
    return { root, document: await matchingWorkspace(root, entry.id) };
  }
  async location(value: unknown): Promise<{ entry: WorkspaceEntry; root: string; document: WorkspaceFile }> {
    const entry = await this.workspaceEntry(value);
    return { entry, ...await this.registeredLocation(entry) };
  }
  private async detail(entry: WorkspaceEntry, root: string, workspace: WorkspaceFile): Promise<WorkspaceDetail> {
    const [entries, worktrees, activeSessions, group, global, tagStore] = await Promise.all([
      readdir(root), listWorktrees(root), this.active(entry.id), groupDetail(this.home, root, workspace),
      readGlobalHistorianConfig(this.home), this.readUserTagsStore(),
    ]);
    const userTags = resolveResourceUserTags(tagStore, 'workspace', entry.id);
    const archived = resolveWorkspaceArchived(workspace, group.group?.lifecycle);
    const repos = await Promise.all(workspace.repos.map(async repo => {
      const path = await realpath(repo.path).catch(error => {
        if (!absent(error)) throw error;
      });
      return { ...withoutSource(repo), ...(path ? cloneProvenance(root, workspace, path) : { origin: 'mounted' as const }) };
    }));
    return { ...entry, workspace: { ...workspace, repos }, archived, userTags, entries, worktrees, activeSessions, ...group,
      historianEffective: effectiveHistorian(global, workspace) };
  }

  async get(p: Document): Promise<WorkspaceDetail> {
    const entry = await this.workspaceEntry(p.workspaceId);
    let location;
    try { location = await this.registeredLocation(entry); }
    catch (error) {
      const [activeSessions, global, tagStore] = await Promise.all([
        this.active(entry.id), readGlobalHistorianConfig(this.home), this.readUserTagsStore(),
      ]);
      return {
        ...entry,
        workspace: { specVersion: '1', id: entry.id, name: entry.name, repos: [] },
        archived: false,
        userTags: resolveResourceUserTags(tagStore, 'workspace', entry.id),
        entries: [],
        worktrees: [],
        activeSessions,
        identityIds: [],
        associatedIdentities: [],
        rootMissing: true,
        rootError: error instanceof Error ? error.message : String(error),
        historianEffective: resolveEffectiveHistorianConfig(global),
      };
    }
    return this.detail(entry, location.root, location.document);
  }
  async create(p: Document) {
    const name = text(p.name, 'name');
    if (p.rootPath !== undefined && typeof p.rootPath !== 'string') throw invalidArgument('rootPath must be a string.');
    const rootPath = p.rootPath?.trim() ? text(p.rootPath, 'rootPath') : undefined;
    if (rootPath && !isAbsolute(rootPath)) throw invalidArgument('rootPath must be absolute.');
    const tags = p.tags === undefined ? undefined : normalizeUserTags(p.tags);
    const root = rootPath ? await realpath(rootPath) : undefined;
    const repos = this.repos(p.repos ?? []);
    for (const repo of repos) await git(repo.path, ['rev-parse', '--git-dir']);
    const suppliedId = p.id === undefined ? undefined : id(p.id);
    const resolvedId = root && suppliedId === undefined && !hasAsciiWorkspaceSlug(name)
      ? await findAvailableWorkspaceId(this.home, name) : suppliedId;
    const input = { id: resolvedId, name, repos };
    let created: { id: string; rootPath: string };
    try {
      created = root
        ? { ...await createWorkspace(this.home, { ...input, rootPath: root }), rootPath: root }
        : await createWorkspaceInDefaultDir(this.home, input);
    }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw failedPrecondition('Workspace ID or document already exists.'); throw e; }
    if (tags && tags.length > 0) {
      await this.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'workspace', id: created.id, tags });
    }
    return created;
  }
  async setUserTags(p: { workspaceId: string; tags: string[] }) {
    const entry = await this.workspaceEntry(p.workspaceId);
    const tags = normalizeUserTags(p.tags);
    const saved = await this.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'workspace', id: entry.id, tags });
    return { workspaceId: entry.id, userTags: Array.isArray(saved) ? saved : tags };
  }
  repos(value: unknown): WorkspaceRepo[] {
    try { return validateWorkspaceFile({ specVersion: '1', id: 'validation', name: 'Validation', repos: value }).repos.map(withoutSource); }
    catch (e) { throw invalidArgument(String(e)); }
  }
  private async updateLocation(entry: WorkspaceEntry, value?: string) {
    if (value === undefined) return { ...await this.registeredLocation(entry), rebound: false };
    const requested = text(value, 'rootPath');
    if (!isAbsolute(requested)) throw invalidArgument('rootPath must be absolute.');
    const root = await realpath(requested).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw failedPrecondition('工作区打不开，Hikoo 无法访问该文件夹。请检查目录权限后再试。', { sysCode: error.code });
      }
      if (absent(error) || error.code === 'ENOTDIR') {
        throw failedPrecondition('工作区打不开，找不到该文件夹（可能已被移动）。请在工作区详情里重新选择目录。', { sysCode: 'ENOENT' });
      }
      throw error;
    });
    const rebound = root !== await realpath(entry.rootPath).catch(() => resolve(entry.rootPath));
    if (!rebound) return { root, document: await matchingWorkspace(root, entry.id), rebound };

    if (!(await stat(root)).isDirectory()) throw failedPrecondition('rootPath must be an existing directory.');
    if ((await this.active(entry.id)).length) throw failedPrecondition('Workspace has active sessions.');
    if (inside(workspacePaths(root).hikoo, await realpath(this.home)))
      throw failedPrecondition('This workspace folder holds the Hikoo home.');
    const document = await matchingWorkspace(root, entry.id).catch(() => {
      throw failedPrecondition('Target directory must contain a valid workspace document with the registered ID.');
    });
    if ((await scanWorktreePaths(root)).length > 0) {
      throw failedPrecondition('Workspace contains member worktrees; remove or recreate them at the original location before rebinding rootPath.');
    }
    return { root, document, rebound };
  }
  async update(p: WorkspaceUpdate) {
    const entry = await this.workspaceEntry(p.workspaceId);
    const { root, rebound } = await this.updateLocation(entry, p.rootPath);
    const name = p.name === undefined ? undefined : text(p.name, 'name');
    const repos = p.repos === undefined ? undefined : this.repos(p.repos);
    if (repos) await Promise.all(repos.map(repo => git(repo.path, ['rev-parse', '--git-dir'])));
    if (p.archived === true) {
      if ((await this.active(entry.id)).length > 0) {
        throw failedPrecondition('工作区存在运行中的成员会话，请先停止后再归档。', { code: 'WORKSPACE_ACTIVE_SESSIONS' });
      }
      const guard = await inspectRelayCleanupGuard(root);
      const hasActiveRelay =
        guard.activeThreads.length > 0 ||
        guard.activeSubagents.some(run => run.status === 'queued' || run.status === 'running');
      if (hasActiveRelay) {
        throw failedPrecondition('工作区存在活跃的多身份接力线程或运行中的子 Agent，请先停止后再归档。',
          { code: 'RELAY_ACTIVE', ...guard });
      }
    }
    const sandbox = p.sandbox === undefined ? undefined : validateWorkspaceSandboxPolicy(p.sandbox);
    if (sandbox?.extraWritePaths !== undefined)
      sandbox.extraWritePaths = await resolveWorkspaceExtraWritePaths(sandbox.extraWritePaths, this.home);

    const next = await matchingWorkspace(root, entry.id);
    if (name !== undefined) next.name = name;
    if (repos) {
      next.repos = repos.map(repo => {
        const previous = next.repos.find(r => r.id === repo.id);
        const { defaultBranch: _cleared, ...prev } = previous ? withoutSource(previous) : {};
        return { ...prev, ...repo };
      });
    }
    if (p.description !== undefined) {
      const description = p.description.trim();
      if (description) next.description = description;
      else delete next.description;
    }
    if (p.archived !== undefined) next.archived = p.archived;
    if (p.cowPolicy !== undefined) next.cowPolicy = p.cowPolicy;
    if (sandbox) next.sandbox = { ...next.sandbox, ...sandbox };
    if (p.defaultClonePaths !== undefined) {
      const paths = normalizeClonePaths(p.defaultClonePaths);
      if (paths.length) next.defaultClonePaths = paths;
      else delete next.defaultClonePaths;
    }
    if (p.exportExcludes !== undefined) {
      const paths = normalizeExportExcludes(p.exportExcludes);
      if (paths.length) next.exportExcludes = paths;
      else delete next.exportExcludes;
    }
    await writeWorkspaceFile(root, next);
    if (p.archived === true) await this.reclaimServices(entry.id);
    if (p.archived !== undefined) {
      const syncGroupLifecycle = p.archived ? 'completed' : 'active';
      const boundGroup = await readGroup(root).catch(() => undefined);
      if (boundGroup && boundGroup.lifecycle !== syncGroupLifecycle) {
        await writeGroup(root, { ...boundGroup, lifecycle: syncGroupLifecycle });
      }
    }
    const registration = { name: next.name, ...(rebound ? { rootPath: root } : {}) };
    await writeResource(this.home, 'workspace', entry.id, registration);
    return this.detail({ ...entry, ...registration, document: { ...entry.document, ...registration } }, root, next);
  }
  private async repoPaths(repos: WorkspaceRepo[]): Promise<Set<string>> {
    return new Set(await Promise.all(repos.map(r => realpath(r.path).catch(() => resolve(r.path)))));
  }
  async active(workspaceId: string, includePending = false) {
    return this.host.callCapability<ActiveSession[]>('harness.runtime', 'sessions.activeInWorkspace',
      { workspaceId, ...(includePending && { includePending }) });
  }
  async reclaimServices(workspaceId: string) {
    try {
      const input = { workspaceId, releaseAllPorts: true } satisfies WorkspaceServicesRpc['workspace.services.stop']['input'];
      await this.host.callCapability('hikoo.core', 'workspace.services.stop', input);
    } catch (error) {
      this.logger.warn('Could not reclaim workspace services and ports.', { workspaceId, error: String(error) });
    }
  }
  async unregister(p: Document) {
    const entry = await this.workspaceEntry(p.workspaceId);
    const root = await realpath(entry.rootPath).catch(error => {
      if (!absent(error)) throw error;
    });
    const ownerDoc = root === undefined ? undefined : await readWorkspaceFile(root).catch(() => undefined);
    if (root !== undefined && (!ownerDoc || ownerDoc.id === entry.id)) {
      const group = await lstat(workspacePaths(root).group).catch(error => {
        if (!absent(error)) throw error;
      });
      if (group) throw failedPrecondition('请先在如AI所书解绑项目组。', { code: 'WORKSPACE_GROUP_BOUND' });
      await requireRelayCleanup(root);
      const blockers = cleanupBlockers(await this.active(entry.id), await listWorktrees(root, { includeUntracked: true }));
      if (blockers.activeSessions.length || blockers.dirtyWorktrees.length)
        throw failedPrecondition('工作区仍有活动会话或未提交的工作树改动。', blockers);
    }
    await this.reclaimServices(entry.id);
    await removeResource(this.home, 'workspace', entry.id);
    await this.host.callCapability('hikoo.core', 'tags.remove', { kind: 'workspace', id: entry.id }).catch(() => undefined);
    return { removed: true };
  }
  async cleanup(p: Document) {
    return legacyWorkspaceCleanup(this, id(p.workspaceId));
  }
  async branch(p: Document) {
    const { document } = await this.location(p.workspaceId);
    return createBranch(this.repo(document, p.repoId), p.name, p.from);
  }
  async branches(p: Document) {
    const { document } = await this.location(p.workspaceId);
    return listBranches(this.repo(document, p.repoId));
  }
  repo(document: WorkspaceFile, value: unknown): WorkspaceRepo {
    const repo = document.repos.find(r => r.id === id(value));
    if (!repo) throw notFound('Repository not found.');
    return repo;
  }
  async worktree(p: Document) {
    const { root, document } = await this.location(p.workspaceId);
    return createWorktree(root, this.repo(document, p.repoId), p.memberId, p.branch, p.clonePaths, {
      forceCopy: document.cowPolicy === 'copy',
      forbiddenSymlinkRoots: [this.home],
    });
  }
  async worktrees(p: Document) { return listWorktrees((await this.location(p.workspaceId)).root); }
  async adapterCapabilities(): Promise<Record<string, WorkspaceAdapterCapabilities>> {
    const adapters = await this.host.callCapability<Array<{ targetId: string; capabilities?: WorkspaceAdapterCapabilities }>>(
      'harness.runtime', 'harness.listAdapters', {},
    ).catch(() => []);
    return Object.fromEntries(adapters.map(({ targetId, capabilities = {} }) => {
      const { openTui, tuiResume, openDesktop, openDesktopDirectory } = capabilities;
      return [targetId, { openTui, tuiResume, openDesktop, openDesktopDirectory }];
    }));
  }

  async launchIdentities(): Promise<LaunchIdentitiesResponse> {
    const [{ identities, issues }, adapterCapabilities] = await Promise.all([
      this.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true }),
      this.adapterCapabilities(),
    ]);
    return {
      identities: identities.map(item => {
        const { id, ref, name, default: isDefault, harnessId, targetId, model, avatar, description, userTags } = item;
        const { mode } = resolveSessionRoute(item);
        const routeMode: LaunchIdentityRouteMode = mode === 'native' ? 'harness'
          : mode === 'account' || mode === 'account-pool' ? 'identity' : mode;
        return { id, ref, name, default: isDefault, harnessId: harnessId ?? '', targetId, model, avatar, description,
          routeMode, capabilities: launchCapabilities(item, routeMode, targetId === undefined ? undefined : adapterCapabilities[targetId]), userTags };
      }),
      issues,
      adapterCapabilities,
    };
  }
  async openWorktree({ workspaceId, memberId, repoId, identity, harness }: WorktreeLaunch,
    method: 'locations.openTerminal' | 'locations.openDesktop') {
    const { root } = await this.location(workspaceId);
    if (!await hasLinkedWorktree(root, memberId, repoId).catch(() => false))
      throw notFound('未找到可启动的 Git 工作树。', { code: 'WORKTREE_NOT_FOUND', workspaceId, memberId, repoId });
    return this.host.callCapability('hikoo.core', method, {
      workspaceId, worktree: { memberId, repoId }, ...(identity !== undefined ? { identity } : { harness }),
    });
  }
  async removeWorktree(p: Document) {
    const { root, entry, document } = await this.location(p.workspaceId);
    const targetReal = await realpath(worktreePath(root, id(p.memberId), id(p.repoId))).catch(() =>
      resolve(worktreePath(root, id(p.memberId), id(p.repoId))),
    );
    if ((await this.repoPaths(document.repos)).has(targetReal)) {
      throw failedPrecondition('Registered repository path cannot be removed as a worktree.');
    }
    const guard = await inspectRelayCleanupGuard(root);
    const activeSubagents = guard.activeSubagents.filter(s => (s.status === 'queued' || s.status === 'running') &&
      s.worktreeMemberId === p.memberId && (s.repoId === undefined || s.repoId === p.repoId));
    if (activeSubagents.length) throw failedPrecondition('子 Agent 仍在运行中，请先在如AI所书停止后再移除工作树。',
      { code: 'RELAY_ACTIVE', activeSubagents });
    const activeSessions = (await this.active(entry.id)).filter(s => s.memberId === p.memberId);
    if (activeSessions.length) throw failedPrecondition('Member has active sessions.', { activeSessions });
    return removeWorktree(root, p.memberId, p.repoId);
  }
  async export(p: Document) {
    const { root, document } = await this.location(p.workspaceId);
    return exportWorkspace(root, this.home, p.selections, p.destination, document.exportExcludes);
  }
  async clone(p: Document) {
    const { root, document } = await this.location(p.workspaceId);
    const rawSource = text(p.sourcePath, 'sourcePath').trim();
    const rawTarget = text(p.targetPath, 'targetPath').trim();
    if (isAbsolute(rawTarget)) throw invalidArgument('targetPath must be relative to the workspace root.');
    const normalizedTarget = normalize(rawTarget);
    const topSegment = normalizedTarget.split(/[\\/]/)[0];
    if (!normalizedTarget || normalizedTarget === '.' || normalizedTarget === '..' || normalizedTarget.startsWith('..' + sep) || topSegment.toLowerCase() === '.hikoo') {
      throw invalidArgument('targetPath must stay inside the workspace and outside .hikoo.');
    }

    const sourceCandidate = isAbsolute(rawSource) ? rawSource : resolve(root, rawSource);
    let sourceReal: string;
    try { sourceReal = await realpath(sourceCandidate); }
    catch (error) { if (absent(error)) throw notFound('Source path not found.', { path: rawSource }); throw error; }
    const homeReal = await realpath(this.home).catch(() => resolve(this.home));
    const wsHikooReal = await realpath(workspacePaths(root).hikoo).catch(() => workspacePaths(root).hikoo);
    if (inside(sourceReal, homeReal) || inside(homeReal, sourceReal)) {
      throw failedPrecondition('Cannot clone the Hikoo home directory.');
    }
    if (inside(sourceReal, wsHikooReal) || inside(wsHikooReal, sourceReal)) {
      throw failedPrecondition('Cannot clone workspace .hikoo internal directory.');
    }

    const targetAbs = resolve(root, normalizedTarget);
    if (!inside(root, targetAbs)) {
      throw invalidArgument('targetPath escapes the workspace root.');
    }
    try { await lstat(targetAbs); throw failedPrecondition('Target path already exists.', { path: targetAbs }); }
    catch (error) { if (!absent(error)) throw error; }

    // Resolve the real landing path from the nearest existing ancestor before running boundary checks.
    const tail: string[] = [basename(targetAbs)];
    let probe = dirname(targetAbs);
    let existingReal = root;
    while (probe !== root && inside(root, probe)) {
      try {
        await lstat(probe);
      } catch (error) {
        if (!absent(error)) throw error;
        tail.unshift(basename(probe));
        probe = dirname(probe);
        continue;
      }
      try {
        existingReal = await realpath(probe);
      } catch (error) {
        if (absent(error)) throw invalidArgument('targetPath parent contains a broken symlink.');
        throw error;
      }
      break;
    }
    const targetReal = join(existingReal, ...tail);
    if (!inside(root, targetReal)) {
      throw invalidArgument('targetPath parent escapes the workspace root.');
    }
    if (inside(wsHikooReal, targetReal) || inside(targetReal, wsHikooReal)) {
      throw invalidArgument('targetPath must stay inside the workspace and outside .hikoo.');
    }
    if (inside(homeReal, targetReal) || inside(targetReal, homeReal)) {
      throw failedPrecondition('Target path cannot overlap with the Hikoo home directory.');
    }
    try { await lstat(targetReal); throw failedPrecondition('Target path already exists.', { path: targetReal }); }
    catch (error) { if (!absent(error)) throw error; }

    for (const repoPath of await this.repoPaths(document.repos)) {
      if (inside(repoPath, targetReal) || inside(targetReal, repoPath)) {
        throw failedPrecondition('Target path conflicts with a registered repository.', { path: repoPath });
      }
    }
    if (inside(sourceReal, targetReal) || inside(targetReal, sourceReal)) {
      throw invalidArgument('Source and target cannot overlap.');
    }
    const clonedPath = workspaceRelativePath(relativeTo(root, targetReal));
    if (clonedPath.split('/')[0].toLowerCase() === '.hikoo') throw invalidArgument('targetPath must stay outside .hikoo.');
    const existingClones = (document.clonedPaths ?? []).filter(entry => entry.path !== clonedPath);
    if (existingClones.length >= MAX_WORKSPACE_CLONED_PATHS)
      throw failedPrecondition('工作区的克隆来源记录已达上限。');

    let symlinkRewrites: SymlinkRewrite[] | undefined;
    if ((await stat(sourceReal)).isDirectory()) {
      try {
        const dotGit = await lstat(join(sourceReal, '.git'));
        if (dotGit.isFile()) {
          throw failedPrecondition(
            'Source is a Git linked worktree or submodule (.git pointer file); use Create Worktree instead.',
            { path: sourceReal },
          );
        }
      } catch (error) {
        if (!absent(error)) throw error;
      }
      symlinkRewrites = await inspectSourceSymlinks(sourceReal, {
        allowedSymlinkRoot: dirname(sourceReal),
        forbiddenRoots: [homeReal, wsHikooReal],
      });
    }

    const res = await cowClone(sourceReal, targetReal, { symlinkRewrites, forceCopy: document.cowPolicy === 'copy' });
    const latest = await matchingWorkspace(root, document.id);
    const clonedPaths = [...(latest.clonedPaths ?? []).filter(entry => entry.path !== clonedPath),
      { path: clonedPath, clonedFrom: sourceReal, clonedAt: new Date().toISOString() }];
    await writeWorkspaceFile(root, { ...latest, clonedPaths });
    return { targetPath: normalizedTarget, ...res };
  }
}
