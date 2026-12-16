import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { failedPrecondition, hasAsciiWorkspaceSlug, invalidArgument, isValidHikooId, isVortexError, notFound, type CoreIdentityItem, type GlobalHistorianConfig,
  type IdentitiesListResult, type PluginHostBridge, type PluginLogger, type WorkspaceInspectTargetsInput, type WorkspacePortRange, type WorkspaceServicesRpc } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, createWorkspace, createWorkspaceInDefaultDir, findAvailableWorkspaceId, inspectRelayCleanupGuard, MAX_WORKSPACE_CLONED_PATHS, normalizeUserTags, otherWorkspaceLocations, readCatalog, readDefaultWorkspacesDir, readGlobalHistorianConfig, readGroup, readResource, readUserTagsFile, readWorkspaceFile,
  removeResource, resolveEffectiveHistorianConfig, resolveResourceUserTags, resolveSessionRoute, resolveWorkspaceArchived, resolveWorkspaceExtraWritePaths,
  userTagKey, validateDefaultWorkspacesDir, validateWorkspaceFile, validateWorkspaceHistorianConfig, validateWorkspacePortRange, validateWorkspaceSandboxPolicy,
  workspaceLocationPaths, workspacePaths, workspaceRelativePath, worktreePath, writeGroup, writeResource, writeWorkspaceFile,
  type Document, type WorkspaceDocumentInput, type WorkspaceEntry, type WorkspaceFile, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { cowClone, inspectSourceSymlinks, type SymlinkRewrite } from './cow.js';
import { absent, id, inside, text } from './paths.js';
import { cleanupBlockers, createBranch, createWorktree, git, hasLinkedWorktree, listBranches, listWorktrees,
  normalizeClonePaths, removeWorktree, scanWorktreePaths, type Worktree } from './git.js';
import { exportWorkspace, normalizeExportExcludes } from './export.js';
import { legacyWorkspaceCleanup } from './workspace-cleanup.js';
import { cloneProvenance, relativeTo } from './workspace-tree.js';
import { containsTargetPath, inspectTargets, reservedTargetNames, reserveTargetName, scanTargetRepositories, targetPathsOverlap } from './target-inspector.js';
import type { ActiveSession, LaunchIdentitiesResponse, LaunchIdentityRouteMode, WorkspaceAdapterCapabilities, WorkspaceCreateInput,
  WorkspaceDetailData as WorkspaceDetail, WorkspaceGroupSummary, WorkspaceIdentitySummary, WorkspaceInspectTargetsResult } from './contract.js';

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
  stopActive?: boolean;
  rootPath?: string;
  cowPolicy?: WorkspaceFile['cowPolicy'];
  sandbox?: WorkspaceFile['sandbox'];
  defaultClonePaths?: string[];
  exportExcludes?: string[];
  userTags?: string[];
  historian?: Document | null;
  portRange?: WorkspacePortRange | null;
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
  inspectTargets({ paths, mode, storageParentDir }: WorkspaceInspectTargetsInput) {
    return inspectTargets(this.home, paths, mode, storageParentDir);
  }
  private async createTargets(input: WorkspaceCreateInput, rootPath: string | undefined, afterRegister?: (id: string) => Promise<void>) {
    const targets = input.targets ?? [];
    const mode = input.targetMode ?? 'isolated-copy';
    const storageParentDir = input.storageParentDir;
    const inspected = await this.inspectTargets({
      paths: targets.map(target => target.sourcePath), mode,
      storageParentDir: storageParentDir ?? (rootPath ? dirname(rootPath) : undefined),
    });
    const firstError = inspected.errors[0];
    if (firstError?.code === 'TARGET_NOT_FOUND') throw notFound(firstError.message,
      { sourcePath: firstError.sourcePath, errors: inspected.errors });
    if (firstError) throw failedPrecondition(firstError.message, { ...firstError, errors: inspected.errors });
    const rows = inspected.normalizedTargets;
    const overlapping = rows.find(row => row.parentSourcePath !== undefined);
    if (overlapping) throw invalidArgument('请选择父目录或子目录，目标不能互相包含。',
      { code: 'TARGETS_OVERLAP', sourcePath: overlapping.sourcePath, parentSourcePath: overlapping.parentSourcePath });
    if (input.repos?.length) throw invalidArgument('通过 targets 创建工作区时，请在 targets 中选择全部目录。');

    const used = new Set(reservedTargetNames);
    const names = new Map<string, string>();
    for (const { sourcePath, targetName } of targets) {
      if (targetName === undefined) continue;
      const canonical = await realpath(sourcePath);
      const path = rows.find(row => row.sourcePath === canonical)?.sourcePath;
      if (path && names.get(path) === targetName) continue;
      if (!path || names.has(path) || !isValidHikooId(targetName) || used.has(targetName))
        throw invalidArgument('目标名称须为唯一的目录名称和仓库 ID。', { code: 'INVALID_TARGET_NAME', sourcePath, targetName });
      names.set(path, targetName);
      used.add(targetName);
    }
    for (const row of rows) {
      if (!names.has(row.sourcePath)) names.set(row.sourcePath, reserveTargetName(row.suggestedName, used));
    }

    const single = rows.length === 1 ? rows[0].sourcePath : undefined;
    const direct = mode === 'in-place' && storageParentDir === undefined && single &&
      (rootPath === undefined || await realpath(rootPath).catch(() => undefined) === single) ? single : undefined;
    const prepare = async (root: string): Promise<WorkspaceDocumentInput> => {
      const repos: WorkspaceRepo[] = [];
      const clonedPaths: NonNullable<WorkspaceFile['clonedPaths']> = [];
      const mountedPaths: string[] = [];
      const repoIds = new Set(names.values());
      for (const row of rows) {
        const source = row.sourcePath;
        const targetName = names.get(source)!;
        if (mode === 'isolated-copy') {
          const target = join(root, targetName);
          const symlinkRewrites = await inspectSourceSymlinks(source, { requireSelfContainedGit: true });
          await cowClone(source, target, { symlinkRewrites });
          clonedPaths.push({ path: targetName, clonedFrom: source, clonedAt: new Date().toISOString() });
          await this.addTargetRepos(row, target, targetName, true, repos, repoIds);
        } else {
          await this.addTargetRepos(row, source, targetName, false, repos, repoIds);
          if (!row.isGitRepo && !direct) mountedPaths.push(source);
        }
      }
      const sandbox = mountedPaths.length ? { extraWritePaths: await resolveWorkspaceExtraWritePaths(mountedPaths, this.home) } : undefined;
      return { repos, ...(clonedPaths.length && { clonedPaths }), ...(sandbox && { mountedPaths, sandbox }) };
    };
    if (direct) {
      const id = input.id ?? (!hasAsciiWorkspaceSlug(input.name) ? await findAvailableWorkspaceId(this.home, input.name) : undefined);
      return { ...await createWorkspace(this.home, { ...await prepare(direct), id, name: input.name, rootPath: direct }, afterRegister), rootPath: direct };
    }
    const base = await validateDefaultWorkspacesDir(storageParentDir ?? (rootPath ? dirname(rootPath) :
      await readDefaultWorkspacesDir(this.home)), this.home);
    const exactRoot = rootPath ? join(base, basename(rootPath)) : undefined;
    if (rootPath && await validateDefaultWorkspacesDir(dirname(rootPath), this.home) !== base)
      throw invalidArgument('rootPath must be a child of storageParentDir.');
    if (rows.some(row => containsTargetPath(row.sourcePath, base) || (exactRoot && targetPathsOverlap(exactRoot, row.sourcePath))))
      throw invalidArgument('工作区存放位置不能与源目录重叠。', { code: 'TARGET_STORAGE_OVERLAP' });
    return createWorkspaceInDefaultDir(this.home, { id: input.id, name: input.name, repos: [], storageParentDir: base },
      { rootPath: exactRoot, prepare, afterRegister });
  }
  private async addTargetRepos(row: WorkspaceInspectTargetsResult['normalizedTargets'][number], directory: string, targetName: string,
    isolated: boolean, repos: WorkspaceRepo[], repoIds: Set<string>) {
    const paths = row.isGitRepo ? [directory] : (await scanTargetRepositories(directory)).repos;
    for (const path of paths) {
      const [top, own, common] = (await git(path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']))
        .trimEnd().split('\n');
      if (!top || await realpath(top) !== path) throw failedPrecondition('目标不是独立的 Git 仓库。', { path });
      if (isolated) {
        const commonDir = common && await realpath(common);
        if (!own || !commonDir || !inside(directory, await realpath(own)) || !inside(directory, commonDir))
          throw failedPrecondition('Git 元数据位于复制范围之外。', { code: 'TARGET_GIT_POINTER', path });
        // A copied Git registry can still point at the original repo's linked worktrees.
        await rm(join(commonDir, 'worktrees'), { recursive: true, force: true });
      }
      const repoId = row.isGitRepo ? targetName : reserveTargetName(`${targetName}-${relativeTo(directory, path)}`
        .replace(/[^a-z0-9-]+/gi, '-').toLowerCase().slice(0, 64), repoIds);
      repos.push({ id: repoId, path });
    }
  }
  async create(p: WorkspaceCreateInput) {
    const name = text(p.name, 'name');
    if (p.rootPath !== undefined && typeof p.rootPath !== 'string') throw invalidArgument('rootPath must be a string.');
    const requestedRoot = p.rootPath?.trim() ? text(p.rootPath, 'rootPath') : undefined;
    if (requestedRoot && !isAbsolute(requestedRoot)) throw invalidArgument('rootPath must be absolute.');
    const rootPath = requestedRoot ? resolve(requestedRoot) : undefined;
    if (rootPath) {
      const candidate = await canonicalSandboxPath(rootPath);
      const locations = await otherWorkspaceLocations(this.home, '');
      const conflict = locations.find(location => workspaceLocationPaths(location).some(path => targetPathsOverlap(path, candidate)));
      if (conflict) throw failedPrecondition('工作区目录与已登记的工作区或仓库重叠。',
        { code: 'TARGET_ALREADY_REGISTERED', workspaceId: conflict.workspaceId });
    }
    const tags = p.tags === undefined ? undefined : normalizeUserTags(p.tags);
    const afterRegister = tags?.length ? async (id: string) => {
      try { await this.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'workspace', id, tags }); }
      catch (error) {
        await this.host.callCapability('hikoo.core', 'tags.remove', { kind: 'workspace', id }).catch(rollback => {
          this.logger.warn('Could not clear tags after workspace creation failed.', { id, error: String(rollback) });
        });
        throw error;
      }
    } : undefined;
    if (p.targets?.length) {
      return this.createTargets({ ...p, name, id: p.id === undefined ? undefined : id(p.id) }, rootPath, afterRegister);
    }
    const root = rootPath && p.storageParentDir === undefined ? await realpath(rootPath) : undefined;
    const repos = this.repos(p.repos ?? []);
    for (const repo of repos) await git(repo.path, ['rev-parse', '--git-dir']);
    const suppliedId = p.id === undefined ? undefined : id(p.id);
    const resolvedId = root && suppliedId === undefined && !hasAsciiWorkspaceSlug(name)
      ? await findAvailableWorkspaceId(this.home, name) : suppliedId;
    const input = { id: resolvedId, name, repos };
    let created: { id: string; rootPath: string };
    try {
      created = root
        ? { ...await createWorkspace(this.home, { ...input, rootPath: root }, afterRegister), rootPath: root }
        : await createWorkspaceInDefaultDir(this.home, { ...input, storageParentDir: p.storageParentDir }, { rootPath, afterRegister });
    }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw failedPrecondition('Workspace ID or document already exists.'); throw e; }
    return created;
  }
  async setUserTags(p: { workspaceId: string; tags: string[] }) {
    const entry = await this.workspaceEntry(p.workspaceId);
    return { workspaceId: entry.id, userTags: await this.writeUserTags(entry.id, normalizeUserTags(p.tags)) };
  }
  private async writeUserTags(id: string, tags: string[]) {
    const saved = await this.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'workspace', id, tags }, { pluginId: 'vortex.core' });
    return Array.isArray(saved) ? saved : tags;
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
    const { workspaceId, userTags: rawTags, ...fields } = p;
    const userTags = rawTags === undefined ? undefined : normalizeUserTags(rawTags);
    if (userTags !== undefined && Object.values(fields).every(value => value === undefined)) {
      const detail = await this.get({ workspaceId });
      return { ...detail, userTags: await this.writeUserTags(entry.id, userTags) };
    }
    const { root, document, rebound } = await this.updateLocation(entry, p.rootPath);
    const portRange = p.portRange == null ? p.portRange : validateWorkspacePortRange(p.portRange);
    const patch: Partial<WorkspaceFile> = {};
    if (p.name !== undefined) patch.name = text(p.name, 'name');
    if (p.repos !== undefined) {
      const repos = this.repos(p.repos);
      await Promise.all(repos.map(repo => git(repo.path, ['rev-parse', '--git-dir'])));
      patch.repos = repos.map(repo => {
        const previous = document.repos.find(r => r.id === repo.id);
        const { defaultBranch: _cleared, ...prev } = previous ? withoutSource(previous) : {};
        return { ...prev, ...repo };
      });
    }
    if (p.description !== undefined) patch.description = p.description.trim() || undefined;
    if (p.archived !== undefined) patch.archived = p.archived;
    if (p.cowPolicy !== undefined) patch.cowPolicy = p.cowPolicy;
    if (p.sandbox !== undefined) {
      const sandbox = validateWorkspaceSandboxPolicy(p.sandbox);
      if (sandbox.extraWritePaths !== undefined)
        sandbox.extraWritePaths = await resolveWorkspaceExtraWritePaths(sandbox.extraWritePaths, this.home);
      patch.sandbox = { ...document.sandbox, ...sandbox };
    }
    if (p.defaultClonePaths !== undefined) {
      const paths = normalizeClonePaths(p.defaultClonePaths);
      patch.defaultClonePaths = paths.length ? paths : undefined;
    }
    if (p.exportExcludes !== undefined) {
      const paths = normalizeExportExcludes(p.exportExcludes);
      patch.exportExcludes = paths.length ? paths : undefined;
    }
    if (p.historian !== undefined) {
      const historian = p.historian === null ? undefined : validateWorkspaceHistorianConfig(p.historian);
      const ref = historian?.identityId ? { kind: 'identity' as const, id: historian.identityId }
        : historian?.harnessId ? { kind: 'harness' as const, id: historian.harnessId } : undefined;
      if (ref) await readResource(this.home, ref.kind, ref.id).catch(error => {
        if (!absent(error)) throw error;
        throw notFound('所选的工作区忆庭身份不存在。', ref);
      });
      patch.historian = historian && typeof historian.repoDocsRelPath === 'string'
        ? { ...historian, repoDocsRelPath: historian.repoDocsRelPath.trim() } : historian;
    }
    const { name } = validateWorkspaceFile({ ...document, ...patch });
    const registration = { name, ...(rebound && { rootPath: root }) };
    const priorGroup = p.archived === undefined ? undefined : await readGroup(root).catch(() => undefined);
    const previousFields = Object.fromEntries(Object.keys(patch).map(key => [key, document[key]]));
    const restoreWorkspace = async () => {
      const latest = await matchingWorkspace(root, entry.id);
      await writeWorkspaceFile(root, { ...latest, ...previousFields });
    };
    const tagStore = userTags === undefined ? undefined : await readUserTagsFile(this.home);
    const undo: (() => Promise<unknown>)[] = [];
    let savedTags: string[] | undefined;
    let savedRange: WorkspacePortRange | undefined;
    try {
      const delegatedArchive = await this.prepareArchive(p, entry.id, root, rebound);
      if (delegatedArchive) {
        undo.push(restoreWorkspace);
        if (priorGroup) undo.push(() => writeGroup(root, priorGroup));
      }
      const latest = await matchingWorkspace(root, entry.id);
      await writeWorkspaceFile(root, { ...latest, ...patch });
      if (!delegatedArchive) undo.push(restoreWorkspace);
      if (p.archived !== undefined) {
        const lifecycle = p.archived ? 'completed' : 'active';
        const group = await readGroup(root).catch(() => undefined);
        if (group && group.lifecycle !== lifecycle) {
          await writeGroup(root, { ...group, lifecycle });
          undo.push(() => writeGroup(root, group));
        }
      }
      if (rebound || name !== entry.name) {
        await writeResource(this.home, 'workspace', entry.id, registration);
        undo.push(() => writeResource(this.home, 'workspace', entry.id, { name: entry.name, rootPath: entry.rootPath }));
      }
      if (userTags !== undefined && tagStore) {
        savedTags = await this.writeUserTags(entry.id, userTags);
        const key = userTagKey('workspace', entry.id);
        undo.push(() => Object.hasOwn(tagStore.items, key) || Object.hasOwn(tagStore.categories ?? {}, key)
          ? this.writeUserTags(entry.id, resolveResourceUserTags(tagStore, 'workspace', entry.id))
          : this.host.callCapability('hikoo.core', 'tags.remove', { kind: 'workspace', id: entry.id }, { pluginId: 'vortex.core' }));
      }
      if (portRange !== undefined) {
        const result = await this.host.callCapability<WorkspaceServicesRpc['workspace.services.save']['result']>(
          'hikoo.core', 'workspace.services.save', { workspaceId: entry.id, portRange }, { pluginId: 'vortex.core' });
        savedRange = result.portRange;
      }
    } catch (error) {
      let restoreFailed = false;
      for (const restore of undo.reverse()) {
        try { await restore(); }
        catch (rollback) {
          restoreFailed = true;
          this.logger.warn('Could not restore workspace settings.', { workspaceId, error: String(rollback) });
        }
      }
      if (restoreFailed) throw failedPrecondition('工作区保存失败，无法完整恢复先前的配置。', { code: 'WORKSPACE_SAVE_RESTORE_FAILED' });
      throw error;
    }
    const saved = await matchingWorkspace(root, entry.id);
    if (portRange !== undefined) {
      if (savedRange === undefined) delete saved.portRange;
      else saved.portRange = savedRange;
    }
    const detail = await this.detail({ ...entry, ...registration, document: { ...entry.document, ...registration } }, root, saved);
    return savedTags === undefined ? detail : { ...detail, userTags: savedTags };
  }
  private async prepareArchive(p: WorkspaceUpdate, workspaceId: string, root: string, rebound: boolean) {
    if (p.archived !== true) return false;
    const confirmedArchive = p.stopActive === true;
    const delegatedArchive = !rebound && (confirmedArchive ||
      this.host.listCapabilityProviders?.('groups').some(provider => provider.pluginId === 'hikoo.as-ai-has-written')) &&
      await this.archiveWithGroups(workspaceId, confirmedArchive);
    if (!delegatedArchive) {
      const sessions = await this.active(workspaceId, true);
      if (!Array.isArray(sessions)) throw failedPrecondition('未能确认工作区的活动会话。');
      if (sessions.length > 0) {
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
      await this.reclaimServices(workspaceId, true);
    }
    return Boolean(delegatedArchive);
  }
  private async repoPaths(repos: WorkspaceRepo[]): Promise<Set<string>> {
    return new Set(await Promise.all(repos.map(r => realpath(r.path).catch(() => resolve(r.path)))));
  }
  async active(workspaceId: string, includePending = false) {
    return this.host.callCapability<ActiveSession[]>('harness.runtime', 'sessions.activeInWorkspace',
      { workspaceId, ...(includePending && { includePending }) });
  }
  private async archiveWithGroups(workspaceId: string, stopActive: boolean) {
    try {
      const result = await this.host.callCapability<{ workspaceId: string; archived: boolean }>('groups', 'workspaces.setArchived',
        { workspaceId, archived: true, ...(stopActive && { stopActive }) }, { pluginId: 'hikoo.as-ai-has-written' });
      if (result?.workspaceId !== workspaceId || result.archived !== true) throw failedPrecondition('未能确认工作区已归档。');
      return true;
    } catch (error) {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND' || error.details?.capability !== 'groups'
          || error.details.code !== undefined) throw error;
      return false;
    }
  }

  async reclaimServices(workspaceId: string, strict = false) {
    try {
      const input = { workspaceId, releaseAllPorts: true } satisfies WorkspaceServicesRpc['workspace.services.stop']['input'];
      await this.host.callCapability('hikoo.core', 'workspace.services.stop', input);
    } catch (error) {
      if (strict) throw error;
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
