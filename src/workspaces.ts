import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DETAIL_CODES, failedPrecondition, hasAsciiWorkspaceSlug, invalidArgument, isValidHikooId, isVortexError, notFound, type CoreIdentityItem, type GlobalHistorianConfig,
  type IdentitiesListResult, type PluginHostBridge, type PluginLogger, type SessionsActiveInWorkspacesResult,
  type WorkspaceInspectTargetsInput, type WorkspacePortRange, type WorkspaceServicesRpc } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, countWorkspaceRelayThreads, createWorkspace, createWorkspaceInDefaultDir, findAvailableWorkspaceId, inspectRelayCleanupGuard, MAX_WORKSPACE_CLONED_PATHS, normalizeUserTags, otherWorkspaceLocations, readCatalog, readDefaultWorkspacesDir, readGlobalHistorianConfig, readGroup, readResource, readSessionIndex, readUserTagsFile, readWorkspaceFile,
  removeResource, resolveEffectiveHistorianConfig, resolveResourceUserTags, resolveSandboxPolicy, resolveSessionRoute, resolveWorkspaceArchived, resolveWorkspaceExtraWritePaths,
  validateDefaultWorkspacesDir, validateWorkspaceFile, validateWorkspaceHistorianConfig, validateWorkspacePortRange, validateWorkspaceSandboxPolicy,
  workspaceLocationPaths, workspacePaths, worktreePath, writeGroup, writeResource, writeSessionIndex, writeWorkspaceFile,
  type Document, type SessionIndex, type WorkspaceDocumentInput, type WorkspaceEntry, type WorkspaceFile, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { KeyedSerialQueue, readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { cowClone, inspectSourceSymlinks, type SymlinkRewrite } from './cow.js';
import { absent, checkCloneTargetPath, id, inside, invalidClonePath, text } from './paths.js';
import { cleanupBlockers, createBranch, createWorktree, git, linkedWorktreeInfo, listBranches, listWorktrees,
  normalizeClonePaths, removeWorktree, resolveRepoCommonDir, scanWorktreePaths, type Worktree } from './git.js';
import { exportWorkspace, normalizeExportExcludes } from './export.js';
import { cloneProvenance, includesPath, relativeTo } from './workspace-tree.js';
import { cleanupActivity, workdirBlocker } from './workspace-trash.js';
import { containsTargetPath, inspectTargets, reservedTargetNames, reserveTargetName, scanTargetRepositories, targetPathsOverlap } from './target-inspector.js';
import type { ActiveSession, LaunchIdentitiesResponse, LaunchIdentityRouteMode, WorkspaceAdapterCapabilities, WorkspaceCreateInput,
  WorkspaceDetailData as WorkspaceDetail, WorkspaceGroupSummary, WorkspaceIdentitySummary, WorkspaceInspectTargetsResult } from './contract.js';

export type { WorkspaceGroupSummary };

const MAX_WORKSPACE_NAME_LENGTH = 120;
const GROUPS_PLUGIN = 'hikoo.as-ai-has-written';
type SandboxPatch = NonNullable<WorkspaceFile['sandbox']>;

function mergeSandboxPolicy(previous: WorkspaceFile['sandbox'], patch: SandboxPatch) {
  const sandbox = { ...previous, ...patch };
  if (patch.enabled !== undefined && patch.fileScope === undefined) delete sandbox.fileScope;
  if (patch.fileScope !== undefined && patch.fileScope !== 'workspace-plus' && patch.extraWritePaths === undefined) sandbox.extraWritePaths = [];
  if (patch.egressMode === null) delete sandbox.egressMode;
  sandbox.enabled = resolveSandboxPolicy(sandbox).fileScope !== 'full-machine';
  return sandbox;
}

function workspaceName(value: unknown): string {
  const name = text(value, 'name');
  if (Array.from(name).length > MAX_WORKSPACE_NAME_LENGTH) {
    throw invalidArgument('Workspace name is too long.', { code: 'WORKSPACE_NAME_TOO_LONG', maxLength: MAX_WORKSPACE_NAME_LENGTH });
  }
  return name;
}

async function resolveCloneTarget(root: string, relative: string, hikooRoot: string, input: unknown): Promise<string> {
  const parts = relative.split('/');
  let parent = root;
  for (const [index, part] of parts.slice(0, -1).entries()) {
    const candidate = join(parent, part);
    let info = await lstat(candidate).catch(error => { if (!absent(error)) throw error; });
    if (!info) return join(parent, ...parts.slice(index));
    parent = candidate;
    if (info.isSymbolicLink()) {
      parent = await realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (absent(error) || error.code === 'ELOOP') throw invalidClonePath(input, 'invalid-symlink');
        throw error;
      });
      if (!inside(root, parent)) throw invalidClonePath(input, 'escape');
      if (inside(hikooRoot, parent)) throw invalidClonePath(input, 'reserved');
      const relativeParent = relativeTo(root, parent);
      if (relativeParent) checkCloneTargetPath(input, relativeParent);
      info = await stat(parent);
    }
    if (!info.isDirectory()) throw invalidClonePath(input, 'not-directory');
  }
  return join(parent, parts[parts.length - 1]);
}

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
  defaultClonePaths?: unknown[];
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

async function readCompletedProgress(root: string) {
  const file = join(workspacePaths(root).hikoo, 'progress.json');
  const info = await lstat(file).catch(error => { if (!absent(error)) throw error; });
  if (!info?.isFile()) return;
  const target = await realpath(file).catch(error => { if (!absent(error)) throw error; });
  if (!target || !inside(root, target)) return;
  const progress = await readJsonFile<Document>(target).catch(error => { if (!(error instanceof SyntaxError)) throw error; });
  if (progress?.status === 'completed') return { target, progress };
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

function workspaceLocationError(error: unknown) {
  const sysCode = (error as NodeJS.ErrnoException | undefined)?.code;
  if (sysCode === 'EACCES' || sysCode === 'EPERM') {
    return failedPrecondition('工作区打不开，Hikoo 无法访问该文件夹。请检查目录权限后再试。', { sysCode });
  }
  if (sysCode === 'ENOENT' || sysCode === 'ENOTDIR') {
    return failedPrecondition('工作区打不开，找不到该文件夹（可能已被移动）。请在工作区详情里重新选择目录。',
      { code: DETAIL_CODES.LOCATION_REMOVED, sysCode: 'ENOENT' });
  }
}

function withoutSource(repo: WorkspaceRepo): WorkspaceRepo {
  const { origin: _origin, clonedFrom: _source, clonedAt: _time, isCloned: _cloned, ...rest } = repo;
  return rest;
}

async function validateRepoPath(path: string): Promise<void> {
  await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      throw notFound('找不到仓库路径。', { code: 'REPO_PATH_NOT_FOUND', path });
    throw error;
  });
  await git(path, ['rev-parse', '--git-dir']);
}

async function validateTargetRepo(path: string, copyRoot?: string) {
  const [top, own, common] = (await git(path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']))
    .trimEnd().split('\n');
  if (!top || await realpath(top) !== path) throw failedPrecondition('目标不是独立的 Git 仓库。', { path });
  if (!copyRoot) return;
  const commonDir = common && await realpath(common);
  if (!own || !commonDir || !inside(copyRoot, await realpath(own)) || !inside(copyRoot, commonDir))
    throw failedPrecondition('Git 元数据位于复制范围之外。', { code: 'TARGET_GIT_POINTER', path });
  return commonDir;
}

async function checkedInternalRepo(root: string, workspace: WorkspaceFile, relative: string) {
  const target = join(root, relative);
  const path = await realpath(target).catch(error => {
    if (absent(error)) throw notFound('找不到仓库路径。', { code: 'REPO_PATH_NOT_FOUND', path: target });
    throw error;
  });
  if (!inside(root, path)) throw failedPrecondition('仓库路径超出新工作区。', { path });
  const copy = workspace.clonedPaths?.find(row => includesPath(row.path, relative));
  await validateTargetRepo(path, copy && join(root, copy.path));
  return path;
}

async function memberIndexChanges(oldRoot: string, root: string) {
  const changes: { memberId: string; before: SessionIndex; after: SessionIndex }[] = [];
  const { sessions } = workspacePaths(root);
  const directory = await realpath(sessions).catch(error => { if (!absent(error)) throw error; });
  if (!directory) return changes;
  if (directory !== sessions) throw failedPrecondition('成员会话目录不能跨越链接。');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const memberId = entry.name.slice(0, -5);
    if (!isValidHikooId(memberId)) continue;
    const before = await readSessionIndex(root, memberId);
    if (!before) continue;
    const records = before.records.map(record => {
      const settings = record['x-vortex'] as Document | undefined;
      const cwd = settings?.cwd;
      const moveCwd = typeof cwd === 'string' && isAbsolute(cwd) && inside(oldRoot, cwd);
      const moveProfile = inside(workspacePaths(oldRoot).harness, record.harnessDir);
      if (!moveCwd && !moveProfile) return record;
      return { ...record,
        ...(moveCwd && { 'x-vortex': { ...settings, cwd: relativeTo(oldRoot, cwd) || '.' } }),
        ...(moveProfile && { harnessDir: join(root, relativeTo(oldRoot, record.harnessDir)) }) };
    });
    if (records.some((record, i) => record !== before.records[i])) changes.push({ memberId, before, after: { ...before, records } });
  }
  return changes;
}

function worktreeRepoMismatch(repoId: string, memberIds: string[]) {
  return failedPrecondition('请先移除或迁移该仓库 ID 下的工作树，再更改仓库目录。', {
    code: 'REPO_WORKTREE_COMMON_DIR_MISMATCH', repoId, memberIds,
  });
}

async function validateWorktreeRepos(root: string, repos: WorkspaceRepo[]) {
  const trees = new Map<string, Array<{ memberId: string; commonDir: string }>>();
  for (const { path, repoId, memberId } of await scanWorktreePaths(root)) {
    const tree = await linkedWorktreeInfo(path).catch(error => {
      if (!absent(error) && !(isVortexError(error) && error.details?.code === 'GIT_NOT_REPO')) throw error;
    });
    if (!tree) continue;
    const attached = trees.get(repoId) ?? [];
    attached.push({ memberId, commonDir: tree.commonDir });
    trees.set(repoId, attached);
  }
  for (const [repoId, attached] of trees) {
    const repo = repos.find(row => row.id === repoId);
    const common = repo && await resolveRepoCommonDir(repo.path);
    if (!common || attached.some(tree => tree.commonDir !== common)) {
      throw worktreeRepoMismatch(repoId, [...new Set(attached.map(tree => tree.memberId))].sort());
    }
  }
}

function effectiveHistorian(global: GlobalHistorianConfig, workspace?: WorkspaceFile) {
  try { return resolveEffectiveHistorianConfig(global, workspace?.historian); }
  catch (error) {
    if (!isVortexError(error) || error.code !== 'INVALID_ARGUMENT') throw error;
    return resolveEffectiveHistorianConfig(global);
  }
}

export class Workspaces {
  private readonly workspaceWrites = new KeyedSerialQueue();

  constructor(readonly home: string, readonly host: PluginHostBridge, private readonly logger: Pick<PluginLogger, 'warn'> = console) {}
  private readUserTagsStore() {
    return readUserTagsFile(this.home).catch(() => ({ specVersion: '1' as const, items: {} }));
  }
  async list() {
    const [catalog, global, tagStore] = await Promise.all([
      readCatalog(this.home, ['workspace']), readGlobalHistorianConfig(this.home), this.readUserTagsStore(),
    ]);
    const entries = catalog.resources.filter(entry => entry.kind === 'workspace');
    const activeByWorkspace = this.activeForListing(entries.map(entry => entry.id));
    const workspaces = await Promise.all(entries.map(async entry => {
      const [location, activeSessions] = await Promise.all([
        this.registeredLocation(entry).catch(() => undefined),
        activeByWorkspace.then(active => active.get(entry.id) ?? []),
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
      if (!location) return { ...summary, archived: false, worktreeCount: 0, relayThreadCount: 0, rootMissing: true };

      const [worktrees, group, relayThreadCount] = await Promise.all([
        scanWorktreePaths(location.root),
        readGroupSummary(location.root),
        countWorkspaceRelayThreads(location.root),
      ]);
      const archived = resolveWorkspaceArchived(location.document, group?.lifecycle);
      return { ...summary, archived, description: location.document.description, worktreeCount: worktrees.length, group, relayThreadCount };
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
    const [entries, worktrees, activeSessions, group, global, tagStore, relayThreadCount] = await Promise.all([
      readdir(root), listWorktrees(root), this.active(entry.id), groupDetail(this.home, root, workspace),
      readGlobalHistorianConfig(this.home), this.readUserTagsStore(), countWorkspaceRelayThreads(root),
    ]);
    const userTags = resolveResourceUserTags(tagStore, 'workspace', entry.id);
    const archived = resolveWorkspaceArchived(workspace, group.group?.lifecycle);
    const repos = await Promise.all(workspace.repos.map(async repo => {
      const path = await realpath(repo.path).catch(error => {
        if (!absent(error)) throw error;
      });
      return { ...withoutSource(repo), ...(path ? cloneProvenance(root, workspace, path) : { origin: 'mounted' as const }) };
    }));
    return { ...entry, workspace: { ...workspace, repos }, archived, userTags, entries, worktrees, activeSessions, relayThreadCount, ...group,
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
        relayThreadCount: 0,
        identityIds: [],
        associatedIdentities: [],
        rootMissing: true,
        rootError: workspaceLocationError(error)?.message ?? '无法读取工作区配置。请检查目录后重试。',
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
      { code: 'REPO_PATH_NOT_FOUND', path: firstError.sourcePath, sourcePath: firstError.sourcePath, errors: inspected.errors });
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
      const homeReal = await realpath(this.home).catch(() => resolve(this.home));
      const wsHikooReal = await realpath(workspacePaths(root).hikoo).catch(() => workspacePaths(root).hikoo);
      for (const row of rows) {
        const source = row.sourcePath;
        const targetName = names.get(source)!;
        if (mode === 'isolated-copy') {
          const target = join(root, targetName);
          const symlinkRewrites = await inspectSourceSymlinks(source, {
            requireSelfContainedGit: true,
            allowedSymlinkRoot: dirname(source),
            forbiddenRoots: [homeReal, wsHikooReal],
          });
          await cowClone(source, target, { symlinkRewrites });
          clonedPaths.push({ path: targetName, clonedFrom: source, clonedAt: new Date().toISOString() });
          await this.addTargetRepos(row, target, targetName, true, repos, repoIds);
        } else {
          await this.addTargetRepos(row, source, targetName, false, repos, repoIds);
          if (!row.isGitRepo && !direct) mountedPaths.push(source);
        }
      }
      const sandbox = mountedPaths.length
        ? mergeSandboxPolicy(undefined, await this.sandboxPatch({ ...input.sandbox,
          extraWritePaths: [...new Set([...(input.sandbox?.extraWritePaths ?? []), ...mountedPaths])] }))
        : input.sandbox;
      return { repos, ...(clonedPaths.length && { clonedPaths }), ...(mountedPaths.length && { mountedPaths }), ...(sandbox && { sandbox }) };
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
      const commonDir = await validateTargetRepo(path, isolated ? directory : undefined);
      if (commonDir) {
        // A copied Git registry can still point at the original repo's linked worktrees.
        await rm(join(commonDir, 'worktrees'), { recursive: true, force: true });
      }
      const repoId = row.isGitRepo ? targetName : reserveTargetName(`${targetName}-${relativeTo(directory, path)}`
        .replace(/[^a-z0-9-]+/gi, '-').toLowerCase().slice(0, 64), repoIds);
      repos.push({ id: repoId, path });
    }
  }
  private async assertUnregisteredRoot(root: string): Promise<void> {
    const locations = await otherWorkspaceLocations(this.home, '');
    const conflict = locations.find(location => workspaceLocationPaths(location).some(path => targetPathsOverlap(path, root)));
    if (conflict) throw failedPrecondition('工作区目录与已登记的工作区或仓库重叠。',
      { code: 'TARGET_ALREADY_REGISTERED', workspaceId: conflict.workspaceId });
  }

  async registerExisting(input: { rootPath: string }) {
    const requested = text(input.rootPath, 'rootPath');
    if (!isAbsolute(requested)) throw invalidArgument('rootPath must be absolute.');
    const rootPath = await realpath(requested).catch(error => { throw workspaceLocationError(error) ?? error; });
    if (!(await stat(rootPath)).isDirectory()) throw invalidArgument('rootPath must be an existing directory.');
    const { hikoo } = workspacePaths(rootPath);
    if (inside(hikoo, await canonicalSandboxPath(this.home)))
      throw failedPrecondition('This workspace folder holds the Hikoo home.');
    const metadata = await lstat(hikoo).catch(error => { if (!absent(error)) throw error; });
    if (!metadata?.isDirectory()) throw failedPrecondition('所选目录没有工作区配置。');
    const workspace = await readWorkspaceFile(rootPath);
    if (!workspace) throw failedPrecondition('所选目录没有工作区配置。');
    await this.assertUnregisteredRoot(rootPath);
    for (const repo of workspace.repos) {
      if (inside(rootPath, repo.path)) await checkedInternalRepo(rootPath, workspace, relativeTo(rootPath, repo.path));
    }
    const { id, name } = workspace;
    await writeResource(this.home, 'workspace', id, { specVersion: '1', name, rootPath }, { createOnly: true });
    return { id, rootPath };
  }

  async create(p: WorkspaceCreateInput) {
    const name = workspaceName(p.name);
    const sandbox = p.sandbox === undefined ? undefined : mergeSandboxPolicy(undefined, await this.sandboxPatch(p.sandbox));
    if (p.rootPath !== undefined && typeof p.rootPath !== 'string') throw invalidArgument('rootPath must be a string.');
    const requestedRoot = p.rootPath?.trim() ? text(p.rootPath, 'rootPath') : undefined;
    if (requestedRoot && !isAbsolute(requestedRoot)) throw invalidArgument('rootPath must be absolute.');
    const rootPath = requestedRoot ? resolve(requestedRoot) : undefined;
    if (rootPath) await this.assertUnregisteredRoot(await canonicalSandboxPath(rootPath));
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
      return this.createTargets({ ...p, sandbox, name, id: p.id === undefined ? undefined : id(p.id) }, rootPath, afterRegister);
    }
    const root = rootPath && p.storageParentDir === undefined ? await realpath(rootPath) : undefined;
    const repos = this.repos(p.repos ?? []);
    for (const repo of repos) await validateRepoPath(repo.path);
    const suppliedId = p.id === undefined ? undefined : id(p.id);
    const resolvedId = root && suppliedId === undefined && !hasAsciiWorkspaceSlug(name)
      ? await findAvailableWorkspaceId(this.home, name) : suppliedId;
    const input = { id: resolvedId, name, repos, ...(sandbox && { sandbox }) };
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
    catch { throw invalidArgument('工作区的仓库配置无效。请检查仓库标识和目录后重试。'); }
  }
  private async updateLocation(entry: WorkspaceEntry, value?: string) {
    const requested = value === undefined ? entry.rootPath : text(value, 'rootPath');
    if (value !== undefined && !isAbsolute(requested)) throw invalidArgument('rootPath must be absolute.');
    const root = await realpath(requested).catch(error => {
      throw workspaceLocationError(error) ?? error;
    });
    const oldRoot = value === undefined ? root : await canonicalSandboxPath(entry.rootPath);
    const rebound = root !== oldRoot;
    if (!rebound) return { root, oldRoot, document: await matchingWorkspace(root, entry.id), rebound };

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
    return { root, oldRoot, document, rebound };
  }
  private async sandboxPatch(input: SandboxPatch) {
    const patch = validateWorkspaceSandboxPolicy(input);
    if (patch.extraWritePaths !== undefined) {
      patch.extraWritePaths = patch.fileScope !== undefined && patch.fileScope !== 'workspace-plus' ? []
        : await resolveWorkspaceExtraWritePaths(patch.extraWritePaths, this.home);
    }
    return patch;
  }
  private writeWorkspacePatch<T extends Partial<WorkspaceFile>>(root: string, workspaceId: string, patch: (previous: WorkspaceFile) => T | Promise<T>) {
    return this.workspaceWrites.run(workspaceId, async () => {
      const previous = await matchingWorkspace(root, workspaceId);
      const changes = await patch(previous);
      if (Object.keys(changes).length) await writeWorkspaceFile(root, { ...previous, ...changes });
      return { previous, changes };
    });
  }
  private restoreLocally(root: string, workspaceId: string) {
    return this.workspaceWrites.run(workspaceId, async () => {
      const workspace = await matchingWorkspace(root, workspaceId);
      const group = await readGroup(root);
      const completed = group && await readCompletedProgress(root);
      const undo: Array<() => Promise<void>> = [];
      try {
        if (group && group.lifecycle !== 'active') {
          await writeGroup(root, { ...group, lifecycle: 'active' });
          undo.push(() => writeGroup(root, group));
        }
        if (workspace.archived !== false) {
          await writeWorkspaceFile(root, { ...workspace, archived: false });
          undo.push(() => writeWorkspaceFile(root, workspace));
        }
        if (completed) {
          await writeJsonAtomic(completed.target, { ...completed.progress, status: 'in_progress', updatedAt: new Date().toISOString() });
        }
      } catch (error) {
        for (const rollback of undo.reverse()) {
          await rollback().catch(failure => this.logger.warn('Could not restore workspace archive state.', { workspaceId, error: String(failure) }));
        }
        throw error;
      }
    });
  }
  async updateSandbox({ workspaceId, sandbox }: { workspaceId: string; sandbox: SandboxPatch }) {
    const { root } = await this.location(workspaceId);
    const patch = await this.sandboxPatch(sandbox);
    const { changes } = await this.writeWorkspacePatch(root, workspaceId, previous => ({ sandbox: mergeSandboxPolicy(previous.sandbox, patch) }));
    return { workspaceId, sandbox: changes.sandbox };
  }
  async update(p: WorkspaceUpdate) {
    const entry = await this.workspaceEntry(p.workspaceId);
    const { workspaceId, userTags: rawTags, ...fields } = p;
    const userTags = rawTags === undefined ? undefined : normalizeUserTags(rawTags);
    if (userTags !== undefined && Object.values(fields).every(value => value === undefined)) {
      const detail = await this.get({ workspaceId });
      return { ...detail, userTags: await this.writeUserTags(entry.id, userTags) };
    }
    const { root, oldRoot, document, rebound } = await this.updateLocation(entry, p.rootPath);
    const portRange = p.portRange == null ? p.portRange : validateWorkspacePortRange(p.portRange);
    const patch: Partial<WorkspaceFile> = {};
    if (p.name !== undefined) patch.name = workspaceName(p.name);
    if (p.repos !== undefined || rebound) {
      const repos = p.repos === undefined ? document.repos : this.repos(p.repos);
      patch.repos = await Promise.all(repos.map(async repo => {
        if (rebound && (inside(root, repo.path) || inside(oldRoot, repo.path))) {
          const relative = relativeTo(inside(root, repo.path) ? root : oldRoot, repo.path);
          repo = { ...repo, path: await checkedInternalRepo(root, document, relative) };
        } else if (p.repos !== undefined) await validateRepoPath(repo.path);
        if (p.repos === undefined) return repo;
        const previous = document.repos.find(r => r.id === repo.id);
        const { defaultBranch: _cleared, ...prev } = previous ? withoutSource(previous) : {};
        return { ...prev, ...repo };
      }));
    }
    if (p.description !== undefined) patch.description = p.description.trim() || undefined;
    if (p.archived === true) patch.archived = true;
    if (p.cowPolicy !== undefined) patch.cowPolicy = p.cowPolicy;
    const sandboxPatch = p.sandbox === undefined ? undefined : await this.sandboxPatch(p.sandbox);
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
        throw notFound('所选的工作区知识沉淀身份不存在。', ref);
      });
      patch.historian = historian && typeof historian.repoDocsRelPath === 'string'
        ? { ...historian, repoDocsRelPath: historian.repoDocsRelPath.trim() } : historian;
    }
    const { name } = validateWorkspaceFile({ ...document, ...patch,
      ...(sandboxPatch && { sandbox: mergeSandboxPolicy(document.sandbox, sandboxPatch) }) });
    const registration = { name, ...(rebound && { rootPath: root }) };
    if (p.archived !== undefined && patch.repos) await validateWorktreeRepos(root, patch.repos);
    await this.prepareArchive(p, entry.id, root, rebound);
    const delegatedRestore = p.archived === false && !rebound && this.hasGroupsProvider() &&
      Boolean(await readGroup(root).catch(() => undefined)) && await this.setArchivedWithGroups(entry.id, false);
    const indexes = rebound ? await memberIndexChanges(oldRoot, root) : [];
    const { previous, changes } = await this.writeWorkspacePatch(root, entry.id, async latest => {
      if (patch.repos) await validateWorktreeRepos(root, patch.repos);
      return { ...patch, ...(sandboxPatch && { sandbox: mergeSandboxPolicy(latest.sandbox, sandboxPatch) }) };
    });
    const changedFields = Object.keys(changes);
    let savedTags: string[] | undefined;
    let savedRange: WorkspacePortRange | undefined;
    let registered = false;
    let written = 0;
    try {
      for (const { memberId, after } of indexes) {
        await writeSessionIndex(root, memberId, after);
        written++;
      }
      if (p.archived === true) {
        const group = await readGroup(root).catch(() => undefined);
        if (group && group.lifecycle !== 'completed') await writeGroup(root, { ...group, lifecycle: 'completed' });
      }
      if (rebound || name !== entry.name) {
        await writeResource(this.home, 'workspace', entry.id, registration);
        registered = true;
      }
      if (userTags !== undefined) savedTags = await this.writeUserTags(entry.id, userTags);
      if (portRange !== undefined) {
        const result = await this.host.callCapability<WorkspaceServicesRpc['workspace.services.save']['result']>(
          'hikoo.core', 'workspace.services.save', { workspaceId: entry.id, portRange }, { pluginId: 'vortex.core' });
        savedRange = result.portRange;
      }
      if (p.archived === false && !delegatedRestore) await this.restoreLocally(root, entry.id);
    } catch (error) {
      if (registered) await writeResource(this.home, 'workspace', entry.id, { name: entry.name, rootPath: entry.rootPath })
        .catch(rollback => this.logger.warn('Could not restore workspace registration.', { workspaceId, error: String(rollback) }));
      for (const { memberId, before } of indexes.slice(0, written)) {
        await writeSessionIndex(root, memberId, before)
          .catch(rollback => this.logger.warn('Could not restore member session index.', { workspaceId, memberId, error: String(rollback) }));
      }
      if (changedFields.length) {
        try {
          await this.writeWorkspacePatch(root, entry.id, latest => Object.fromEntries(
            changedFields.filter(key => key !== 'sandbox' || isDeepStrictEqual(latest.sandbox, changes.sandbox))
              .map(key => [key, previous[key]])));
        }
        catch (rollback) {
          this.logger.warn('Could not restore workspace.json after a failed save.', { workspaceId, error: String(rollback) });
        }
      }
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
    if (p.archived !== true) return;
    const confirmedArchive = p.stopActive === true;
    const delegatedArchive = !rebound && (confirmedArchive || this.hasGroupsProvider()) &&
      await this.setArchivedWithGroups(workspaceId, true, confirmedArchive);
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
  }
  private async repoPaths(repos: WorkspaceRepo[]): Promise<Set<string>> {
    return new Set(await Promise.all(repos.map(r => realpath(r.path).catch(() => resolve(r.path)))));
  }
  async active(workspaceId: string, includePending = false) {
    return this.host.callCapability<ActiveSession[]>('harness.runtime', 'sessions.activeInWorkspace',
      { workspaceId, ...(includePending && { includePending }) });
  }
  private async activeForListing(ids: readonly string[]) {
    const active = new Map<string, ActiveSession[]>();
    for (let start = 0; start < ids.length; start += 500) {
      const workspaceIds = ids.slice(start, start + 500);
      let result: SessionsActiveInWorkspacesResult | undefined;
      try {
        result = await this.host.callCapability<SessionsActiveInWorkspacesResult>('harness.runtime', 'sessions.activeInWorkspaces', { workspaceIds });
      } catch (error) {
        if (!(isVortexError(error) && error.code === 'NOT_SUPPORTED') &&
          !(error instanceof Error && error.message === 'Method is not declared by this capability.'))
          continue;
      }
      if (result?.workspaces) {
        for (const id of workspaceIds) if (Object.hasOwn(result.workspaces, id)) active.set(id, result.workspaces[id]);
      } else {
        const singles = await Promise.all(workspaceIds.map(async id => [id, await this.active(id).catch(() => [])] as const));
        for (const [id, rows] of singles) active.set(id, rows);
      }
    }
    return active;
  }
  private hasGroupsProvider() {
    return this.host.listCapabilityProviders?.('groups').some(provider => provider.pluginId === GROUPS_PLUGIN) === true;
  }

  private async setArchivedWithGroups(workspaceId: string, archived: boolean, stopActive = false) {
    try {
      const result = await this.host.callCapability<{ workspaceId: string; archived: boolean }>('groups', 'workspaces.setArchived',
        { workspaceId, archived, ...(stopActive && { stopActive }) }, { pluginId: GROUPS_PLUGIN });
      if (result?.workspaceId !== workspaceId || result.archived !== archived)
        throw failedPrecondition(archived ? '未能确认工作区已归档。' : '未能确认工作区已恢复。');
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
    return this.workspaceWrites.run(id(p.workspaceId), async () => {
      const { root, document } = await this.location(p.workspaceId);
      return createWorktree(root, this.repo(document, p.repoId), p.memberId, p.branch, p.clonePaths, {
        forceCopy: document.cowPolicy === 'copy',
        forbiddenSymlinkRoots: [this.home],
      });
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
    const { root, document } = await this.location(workspaceId);
    const tree = await linkedWorktreeInfo(worktreePath(root, memberId, repoId)).catch(() => undefined);
    if (!tree)
      throw notFound('未找到可启动的 Git 工作树。', { code: 'WORKTREE_NOT_FOUND', workspaceId, memberId, repoId });
    const repo = document.repos.find(row => row.id === repoId);
    if (!repo || await resolveRepoCommonDir(repo.path) !== tree.commonDir)
      throw worktreeRepoMismatch(repoId, [memberId]);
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
    const activity = await cleanupActivity(this, { root, entry });
    const activeSubagents = activity.relay.activeSubagents.filter(s => (s.status === 'queued' || s.status === 'running') &&
      s.worktreeMemberId === p.memberId && (s.repoId === undefined || s.repoId === p.repoId));
    if (activeSubagents.length) throw failedPrecondition('子 Agent 仍在运行中，请先在如AI所书停止后再移除工作树。',
      { code: 'RELAY_ACTIVE', activeSubagents });
    const busy = workdirBlocker(activity, targetReal);
    if (busy) throw failedPrecondition('工作树仍被会话或成员的工作目录占用，请先停止会话并切换工作目录。', {
      reasonCode: busy.reasonCode, activeSessions: busy.activeSessions ?? [],
    });
    return removeWorktree(root, p.memberId, p.repoId);
  }
  async export(p: Document) {
    const { root, document } = await this.location(p.workspaceId);
    return exportWorkspace(root, this.home, p.selections, p.destination, document.exportExcludes);
  }
  async clone(p: Document) {
    const { root, document } = await this.location(p.workspaceId);
    const rawSource = text(p.sourcePath, 'sourcePath').trim();
    const rawTarget = p.targetPath;
    const targetRelative = checkCloneTargetPath(rawTarget);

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

    const targetReal = await resolveCloneTarget(root, targetRelative, wsHikooReal, rawTarget);
    if (inside(wsHikooReal, targetReal) || inside(targetReal, wsHikooReal) ||
        inside(homeReal, targetReal) || inside(targetReal, homeReal)) {
      throw invalidClonePath(rawTarget, 'reserved');
    }
    const clonedPath = checkCloneTargetPath(rawTarget, relativeTo(root, targetReal));
    try { await lstat(targetReal); throw failedPrecondition('Target path already exists.', { path: targetReal }); }
    catch (error) { if (!absent(error)) throw error; }

    for (const repoPath of await this.repoPaths(document.repos)) {
      if (inside(repoPath, targetReal) || inside(targetReal, repoPath)) {
        throw failedPrecondition('Target path conflicts with a registered repository.', { path: repoPath });
      }
    }
    if (inside(sourceReal, targetReal) || inside(targetReal, sourceReal)) {
      throw invalidClonePath(rawTarget, 'overlap');
    }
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
        requireSelfContainedGit: true,
      });
    }

    const res = await cowClone(sourceReal, targetReal, { symlinkRewrites, forceCopy: document.cowPolicy === 'copy' });
    await this.writeWorkspacePatch(root, document.id, latest => ({
      clonedPaths: [...(latest.clonedPaths ?? []).filter(entry => entry.path !== clonedPath),
        { path: clonedPath, clonedFrom: sourceReal, clonedAt: new Date().toISOString() }],
    }));
    return { targetPath: targetRelative, ...res };
  }
}
