import { strict as assert } from 'node:assert';
import { EventEmitter, once } from 'node:events';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HISTORIAN_COMING_SOON_CODE, isVortexError, type CoreIdentityItem, type HistorianJobSnapshot, type IdentitiesListResult, type PluginHostBridge, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { appendEvent, createWorkspace, globalKnowledgeDir, readGroup, readResource, readWorkspaceFile, relayThreadPaths, userTagsPath, workspacePaths, writeGlobalHistorianConfig, writeGroup, writeResource, writeWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID, type WorkspaceAdapterCapabilities, type WorkspaceCleanupExecuteResponse, type WorkspaceCleanupInspectResponse,
  type WorkspaceFileReadResponse, type WorkspaceFilesListResponse, type WorkspaceFilesTrashResponse, type WorkspaceSessionsListResponse } from './contract.js';
import { cowClone } from './cow.js';
import { exportWorkspace } from './export.js';
import { git } from './git.js';
import { scanWorkspaceGit } from './workspace-git.js';
import { workspaceFileScope } from './workspace-tree.js';
import type { HistorianEntryDetail, HistorianEntrySummary, HistorianRunStart, HistorianStateResponse } from './historian.js';
import { createLibraryOfAiPlugin, libraryOfAiPlugin } from './plugin.js';
import { Workspaces } from './workspaces.js';

const host = { callCapability: async () => [] } as unknown as PluginHostBridge;
const ui: RpcCallContext = { callerKind: 'ui', callerId: PLUGIN_ID };
const groups: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.as-ai-has-written' };
const enabledPlugin = createLibraryOfAiPlugin({ historianMode: 'enabled' });

async function temporary(t: TestContext, parent = process.cwd()) {
  const base = await mkdtemp(join(parent, '.library-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}
async function activate(t: TestContext, home: string, bridge = host, module = enabledPlugin) {
  const plugin = await module.activate({
    pluginId: PLUGIN_ID, homeDir: home, dataDir: home, cacheDir: home, configDir: home, host: bridge, logger: console,
  });
  t.after(() => plugin.dispose?.());
  return async <T>(method: string, params = {}, caller = ui) => await plugin.methods![method](params, caller) as T;
}

function trashBridge(home: string, trash: string, fallback = host): PluginHostBridge {
  let seq = 0;
  return { ...fallback, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    if (method === 'locations.trashItem') {
      const entry = await readResource(home, 'workspace', String(params?.workspaceId));
      if (entry.kind !== 'workspace') throw new Error('Expected a workspace resource.');
      await mkdir(trash, { recursive: true });
      await rename(join(entry.rootPath, String(params?.relativePath)), join(trash, String(seq++)));
      return { trashed: true } as T;
    }
    return fallback.callCapability<T>(capability, method, params);
  } };
}

test('workspace file RPCs report hidden files and previews, and save only the current text revision', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'note.md'), 'notes');
  await writeFile(join(root, 'large.txt'), 'a'.repeat(512 * 1024 + 1));
  await writeFile(join(root, 'late-nul.txt'), 'a'.repeat(8192) + '\0');
  await writeFile(join(root, 'test.svg'), '<svg/>');
  await symlink(home, join(root, 'outside'));
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const rpc = <T>(op: string, input = {}, caller = groups) => call<T>('workspaces.files.' + op, { workspaceId, ...input }, caller);
  const list = await rpc<WorkspaceFilesListResponse>('list');
  assert.equal(list.hasDocsDir, true);
  assert(!list.entries.some(entry => entry.name === '.hikoo'));
  assert.equal((await rpc<WorkspaceFileReadResponse>('read', { relativePath: 'large.txt' })).content, '');
  assert.equal((await rpc<WorkspaceFileReadResponse>('read', { relativePath: 'late-nul.txt' })).readonlyReason, 'BINARY');
  assert.equal((await rpc<WorkspaceFileReadResponse>('read', { relativePath: 'test.svg' })).kind, 'text');
  assert.equal((await rpc<WorkspaceFileReadResponse>('read', { relativePath: 'outside' })).readonlyReason, 'SYMLINK');
  await assert.rejects(rpc('read', { relativePath: 'outside/workspaces/lab.json' }), { code: 'FORBIDDEN' });
  const relativePath = 'docs/note.md', { etag } = await rpc<WorkspaceFileReadResponse>('read', { relativePath });
  await rpc('write', { relativePath, content: 'changed', expectedEtag: etag });
  await assert.rejects(rpc('write', { relativePath, content: 'stale', expectedEtag: etag }),
    { code: 'FAILED_PRECONDITION', details: { code: 'FILE_CONFLICT' } });
  assert.equal(await readFile(join(root, relativePath), 'utf8'), 'changed');
  const { skipped } = await rpc<WorkspaceFilesTrashResponse>('trash', { paths: ['.hikoo'] });
  assert.equal(skipped[0]?.code, 'PROTECTED');
});

test('cleanup replans stale selections, de-duplicates parent contents and moves an eligible archive last', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const source = join(base, 'notes'), trash = join(base, 'trash');
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await writeFile(source, 'source');
  await mkdir(join(root, 'artifacts'), { recursive: true });
  await writeFile(join(root, 'artifacts', 'build.log'), 'build');
  const group = { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '',
    members: [{ id: 'lead', name: 'Lead', role: 'lead', harness: 'local' }] };
  await writeGroup(root, group);
  const events: unknown[] = [];
  const stops: unknown[] = [];
  const trashHost = trashBridge(home, trash);
  let startAfterNextCheck = false, sessionActive = false;
  const call = await activate(t, home, { ...trashHost, emitEvent: (_, payload) => events.push(payload),
    async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
      if (method === 'sessions.activeInWorkspace') {
        const sessions = sessionActive ? [{ memberId: 'lead', recordId: 'live' }] : [];
        if (startAfterNextCheck) {
          sessionActive = true;
          startAfterNextCheck = false;
        }
        return sessions as T;
      }
      if (method !== 'workspace.services.stop') return trashHost.callCapability<T>(capability, method, params);
      const registered = await readResource(home, 'workspace', workspaceId).then(() => true, () => false);
      const metadataPresent = !!await readWorkspaceFile(root);
      stops.push({ capability, params, registered, metadataPresent });
      return {} as T;
    },
  });
  await call('workspaces.clone', { workspaceId, sourcePath: source, targetPath: 'artifacts/copy.txt' });
  assert.equal((await readWorkspaceFile(root))?.clonedPaths?.[0].path, 'artifacts/copy.txt');
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId }, groups);
  const before = await inspect();
  const item = (data: WorkspaceCleanupInspectResponse, id: string) => data.categories.flatMap(row => row.items).find(row => row.id === id);
  assert.equal(item(before, '.hikoo')?.selectable, false);
  assert.equal(item(before, '.hikoo')?.reasonCode, 'GROUP_ACTIVE');
  assert.equal(item(before, 'artifacts/copy.txt')?.parentItemId, 'artifacts');
  assert.equal(before.recommendedReclaimBytes, Buffer.byteLength('buildsource'));
  const execute = (planRevision: string, itemIds: string[], confirmChatArchive?: boolean) =>
    call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', { workspaceId, planRevision, itemIds, confirmChatArchive });
  await writeGroup(root, { ...group, lifecycle: 'paused' });
  await assert.rejects(execute(before.planRevision, ['.hikoo']), { code: 'FAILED_PRECONDITION', details: { code: 'CLEANUP_PLAN_CHANGED' } });
  const active = await inspect();
  assert.equal(item(active, '.hikoo')?.selectable, true);
  assert.equal((await execute(active.planRevision, ['.hikoo'])).skipped[0]?.code, 'RISK_UNCONFIRMED');
  startAfterNextCheck = true;
  const blocked = await execute(active.planRevision, ['.hikoo'], true);
  assert.equal(blocked.skipped[0]?.reasonCode, 'ACTIVE_SESSION');
  assert.equal(blocked.unregistered, false);
  assert.deepEqual(stops, []);
  sessionActive = false;
  const first = await execute(active.planRevision, ['artifacts', 'artifacts/copy.txt']);
  assert.deepEqual(first.trashed.map(row => row.id), ['artifacts']);
  assert.deepEqual((await readWorkspaceFile(root))?.clonedPaths, []);
  const finish = await execute((await inspect()).planRevision, ['.hikoo'], true);
  assert(finish.unregistered);
  const requested = { capability: 'hikoo.core', params: { workspaceId, releaseAllPorts: true }, registered: true, metadataPresent: true };
  assert.deepEqual(stops, [requested, requested]);
  assert.deepEqual(events.at(-1), { workspaceId, workspaceChanged: true, removed: true });
  assert.equal(await readFile(join(trash, '0', 'copy.txt'), 'utf8'), 'source');
  assert.equal((await lstat(join(trash, '1', 'workspace.json'))).isFile(), true);
});

test('cleanup parents require confirmation for mounted and dirty descendants and honor live activity in both entry points', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const origin = join(base, 'origin'), artifacts = join(root, 'artifacts');
  const repoPaths = ['artifacts/mounted', 'artifacts/first', 'artifacts/deep/second'];
  await mkdir(join(artifacts, 'deep'), { recursive: true });
  await git(base, ['init', '-q', '-b', 'main', origin]);
  const commit = (path: string) => git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty']);
  await commit(origin);
  for (const path of repoPaths) await git(base, ['clone', '-q', origin, join(root, path)]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root,
    repos: repoPaths.map((path, index) => ({ id: 'repo-' + index, path: join(root, path) })) });
  const linked = '.hikoo/worktrees/owner/draft';
  const linkedParent = join(base, 'worktree-source');
  await git(base, ['clone', '-q', origin, linkedParent]);
  await git(linkedParent, ['worktree', 'add', '-q', '-b', 'draft', join(root, linked)]);
  await git(linkedParent, ['branch', '--set-upstream-to=origin/main', 'draft']);
  await commit(join(root, linked));
  await writeFile(join(root, 'artifacts/first/edit'), 'local change');
  await writeFile(join(root, 'artifacts/deep/second/edit'), 'local change');
  let pending = false;
  const bridge = { ...host, async callCapability<T>(_: string, method: string, params?: Record<string, unknown>) {
    if (method === 'sessions.activeInWorkspace') {
      assert.equal(params?.includePending, true);
      return (pending ? [{ memberId: 'member', recordId: 'pending' }] : []) as T;
    }
    throw new Error('Unexpected capability: ' + method);
  } };
  const call = await activate(t, home, bridge);
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const pick = (plan: WorkspaceCleanupInspectResponse, id: string) => plan.categories.flatMap(item => item.items).find(item => item.id === id);
  const plan = await inspect(), parent = pick(plan, 'artifacts'), archive = pick(plan, '.hikoo');
  assert.deepEqual([parent?.defaultChecked, parent?.selectable, parent?.requiresConfirm], [false, true, true]);
  assert.deepEqual(parent?.affectedRepos?.map(repo => [repo.relativePath, repo.dirtyCount]), [
    ['artifacts/deep/second', 1], ['artifacts/first', 1], ['artifacts/mounted', 0],
  ]);
  assert.ok(archive?.affectedRepos?.some(repo => repo.relativePath === linked && repo.unpushedCount > 0));
  const execute = (planRevision: string) => call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute',
    { workspaceId, planRevision, itemIds: ['artifacts'] });
  assert.equal((await execute(plan.planRevision)).skipped[0]?.code, 'RISK_UNCONFIRMED');
  const nested = await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId, relativePath: 'artifacts/deep' });
  assert.deepEqual(nested.repos.map(repo => repo.relativePath), ['artifacts/deep/second']);
  const scope = await workspaceFileScope(new Workspaces(home, host), workspaceId);
  const budgetSpent = await scanWorkspaceGit(scope, new Map(), 0, 'artifacts/deep');
  assert.deepEqual(budgetSpent.map(({ summary }) => [summary.relativePath, summary.gitStatusUnknown]), [['artifacts/deep/second', true]]);
  pending = true;
  const withPending = await inspect();
  assert.equal(pick(withPending, 'artifacts')?.reasonCode, 'ACTIVE_SESSION');
  assert.equal((await execute(withPending.planRevision)).skipped[0]?.code, 'IN_USE');
  const trash = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: ['artifacts', '.hikoo/worktrees'] });
  assert.deepEqual(trash.skipped.map(item => [item.code, item.reasonCode]), [['IN_USE', 'ACTIVE_SESSION'], ['IN_USE', 'ACTIVE_SESSION']]);
});

test('Git Trash confirmation follows the live risk and removes clone provenance only after moving the repo', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const source = join(base, 'repo'), remote = join(base, 'remote.git'), path = join(root, 'copy');
  await mkdir(root);
  await git(base, ['init', '-q', '--bare', remote]);
  await git(base, ['init', '-q', '-b', 'main', source]);
  await writeFile(join(source, 'note.txt'), 'original');
  await git(source, ['add', 'note.txt']);
  await git(source, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Initial']);
  await git(source, ['remote', 'add', 'origin', remote]);
  await git(source, ['push', '-qu', 'origin', 'main']);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  await call('workspaces.clone', { workspaceId, sourcePath: source, targetPath: 'copy' });
  const mountedAlias = join(base, 'copy-alias');
  await symlink(path, mountedAlias, 'dir');
  await call('workspaces.update', { workspaceId, repos: [{ id: 'copy', path: mountedAlias, origin: 'mounted' }] });
  assert.equal((await readWorkspaceFile(root))?.repos[0].origin, undefined);
  const inspect = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  assert.equal(inspect.categories.find(row => row.id === 'clonedRepos')?.items[0]?.defaultChecked, true);
  await writeFile(join(path, 'untracked.txt'), 'first change');
  await writeFile(join(path, 'staged.txt'), 'staged change');
  await git(path, ['add', 'staged.txt']);
  const changed = await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId, onlyChanged: true });
  assert.deepEqual(['copy/untracked.txt', 'copy/staged.txt'].map(relativePath =>
    changed.entries.find(row => row.relativePath === relativePath)?.gitStatus), ['U', 'A']);
  const trash = (confirmToken?: string) => call<WorkspaceFilesTrashResponse>('workspaces.files.trash', {
    workspaceId, paths: ['copy'], confirmDirtyGit: Boolean(confirmToken), confirmToken,
  });
  const token = async (pending: Promise<unknown>) => {
    const error = await pending.catch(error => error);
    assert.ok(isVortexError(error) && error.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
    return String(error.details.confirmToken);
  };
  const first = await token(trash());
  await writeFile(join(path, 'another.txt'), 'later change');
  const second = await token(trash(first));
  assert.notEqual(first, second);
  const result = await trash(second);
  assert.deepEqual([result.trashed, result.prunedRepoIds], [['copy'], ['copy']]);
  assert.deepEqual((await readWorkspaceFile(root))?.clonedPaths, []);
  const after = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  assert.deepEqual(after.categories.find(row => row.id === 'mountedRepos')?.items, []);
  assert.equal(await readFile(join(source, 'note.txt'), 'utf8'), 'original');
});

test('export filters sensitive paths and fences source and destination', async t => {
  const base = await temporary(t), root = join(base, 'workspace'), home = join(root, 'home'), output = join(base, 'output');
  const draft = 'docs/draft.md', secrets = ['.hikoo/harness/dev/auth.json', 'home/browsers/profile/Cookies'];
  const excluded = ['docs/cache/hidden.md', 'app/task.log', 'app/node_modules/dep.txt'];
  await mkdir(output);
  for (const file of [draft, ...secrets, ...excluded]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), file);
  }
  await writeFile(join(base, 'outside.md'), 'outside');
  await symlink(join(base, 'outside.md'), join(root, 'external'));
  await symlink(secrets[0], join(root, 'login-alias'));
  await assert.rejects(exportWorkspace(root, home, ['../outside.md'], output), { code: 'INVALID_ARGUMENT' });
  await symlink(base, join(output, 'docs'));
  await assert.rejects(exportWorkspace(root, home, ['docs'], output), /escapes target/);
  await assert.rejects(lstat(join(base, 'draft.md')), { code: 'ENOENT' });
  await rm(join(output, 'docs'));
  const result = await exportWorkspace(root, home, ['.'], output, ['docs/cache', '*.log', 'node_modules']);
  for (const path of ['docs/cache', 'app/task.log', 'app/node_modules']) assert.ok(result.skipped.includes(path));
  assert.equal(await readFile(join(output, draft), 'utf8'), draft);
  for (const file of [...secrets, ...excluded, 'external', 'login-alias'])
    await assert.rejects(lstat(join(output, file)), { code: 'ENOENT' });
});

test('cleanup preserves Hikoo home and its workspace registration', async t => {
  const root = await temporary(t), home = join(root, '.hikoo'), skill = join(home, 'skills', 'mine', 'SKILL.md');
  await mkdir(dirname(skill), { recursive: true });
  await writeFile(skill, 'user skill');
  await writeResource(home, 'workspace', 'home', { specVersion: '1', name: 'Home', rootPath: root });
  await writeWorkspaceFile(root, { specVersion: '1', id: 'home', name: 'Home', repos: [] });
  await assert.rejects(new Workspaces(home, host).cleanup({ workspaceId: 'home' }), /holds the Hikoo home/);
  assert.equal(await readFile(skill, 'utf8'), 'user skill');
  assert.equal((await readResource(home, 'workspace', 'home')).id, 'home');
});

test('workspace RPCs enforce the caller matrix before validation', async t => {
  const call = await activate(t, await temporary(t));
  const historian = (names: string[]) => names.map(name => 'workspaces.historian.' + name);
  const scopes = [
    ['workspaces.get', ...historian(['get', 'listEntries', 'readEntry'])],
    ['workspaces.create', 'branches.create', 'worktrees.create', 'worktrees.list', 'worktrees.remove', ...historian(['run'])],
    ['workspaces.update', 'workspaces.setUserTags', 'workspaces.export', 'workspaces.clone', 'workspaces.cleanup',
      'workspaces.sessions.list', 'workspaces.sessions.read', 'workspaces.docs.list', 'workspaces.docs.read',
      'worktrees.openTerminal', 'worktrees.openDesktop', 'workspaces.unregister', 'branches.list',
      ...historian(['save', 'saveEntry', 'distill', 'jobGet', 'jobCancel'])],
  ];
  const cases = [
    [ui, 3], [{ callerKind: 'host', callerId: 'host' }, 3], [groups, 2], [{ callerKind: 'plugin', callerId: 'other' }, 1],
    [{ callerKind: 'ui', callerId: 'other' }, 0], [{ callerKind: 'member', callerId: groups.callerId }, 0],
  ] as const;
  for (const [caller, level] of cases) {
    if (level) assert.deepEqual(await call('workspaces.list', {}, caller), { workspaces: [], issues: [] });
    else await assert.rejects(call('workspaces.list', {}, caller), { code: 'FORBIDDEN' });
    if (level < 3) await assert.rejects(call('workspaces.launchIdentities', {}, caller), { code: 'FORBIDDEN' });
    for (const [index, names] of scopes.entries())
      for (const method of names) await assert.rejects(call(method, {}, caller),
        { code: index < level ? 'INVALID_ARGUMENT' : 'FORBIDDEN' }, caller.callerKind + '/' + caller.callerId + ' ' + method);
  }
});

test('workspace settings and group summary survive a moved root', async t => {
  const base = await temporary(t), root = join(base, 'workspace'), moved = join(base, 'moved');
  const service = new Workspaces(join(base, 'home'), host);
  await mkdir(root);
  const { id: workspaceId } = await service.create({ name: 'Lab', rootPath: root });
  await writeResource(service.home, 'harness', 'lab', { specVersion: '1', id: 'lab', targetId: 'codex-cli', entryPath: process.execPath });
  await writeResource(service.home, 'identity', 'writer', { name: 'Writer', harness: 'lab' });
  await writeGroup(root, { specVersion: '1', name: 'Team', leadMemberId: 'lead', rules: '',
    members: [{ id: 'lead', name: 'Lead', identity: 'writer', role: 'lead' }] });
  const detail = await service.update({ workspaceId, description: ' Notes ', cowPolicy: 'copy',
    defaultClonePaths: ['cache/', 'cache/item'], exportExcludes: ['dist', './dist'] });
  const workspace = { specVersion: '1', id: workspaceId, name: 'Lab', repos: [], cowPolicy: 'copy' };
  assert.deepEqual(detail.workspace, { ...workspace, description: 'Notes', defaultClonePaths: ['cache'], exportExcludes: ['dist'] });
  assert.deepEqual(detail.group, { name: 'Team', leadMemberId: 'lead', memberCount: 1 });
  assert.deepEqual([detail.identityIds, detail.associatedIdentities], [['writer'], [{ id: 'writer', ref: { identity: 'writer' }, name: 'Writer' }]]);
  await assert.rejects(service.unregister({ workspaceId }), { details: { code: 'WORKSPACE_GROUP_BOUND' } });
  await rename(root, moved);
  assert.equal((await service.get({ workspaceId })).rootMissing, true);
  await assert.rejects(service.update({ workspaceId, rootPath: base }), { code: 'FAILED_PRECONDITION' });
  const repaired = await service.update({ workspaceId, rootPath: moved, description: ' ', defaultClonePaths: [], exportExcludes: [] });
  assert.deepEqual([repaired.rootPath, repaired.workspace], [moved, workspace]);
  await rename(moved, root);
  assert.deepEqual(await service.unregister({ workspaceId }), { removed: true });
  assert.equal((await readdir(root)).includes('.hikoo'), true);
});

test('workspace creation uses the configured parent, keeps Git sources in place and removes failed allocations', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const home = join(base, 'home'), managed = join(base, 'managed'), repo = join(base, 'source');
  await mkdir(join(home, 'desktop'), { recursive: true });
  await writeFile(join(home, 'desktop', 'ui-preferences.json'), JSON.stringify({ defaultWorkspacesDir: managed }));
  await mkdir(repo);
  await git(repo, ['init', '-q']);
  const call = await activate(t, home);
  const create = (params: Record<string, unknown>) => call<{ id: string; rootPath: string }>('workspaces.create', params);
  const first = await create({ name: 'Daily', repos: [{ id: 'source', path: repo }] });
  const second = await create({ name: 'Daily', rootPath: '   ' });
  assert.deepEqual([first, second], [
    { id: 'daily', rootPath: join(managed, 'daily') }, { id: 'daily-2', rootPath: join(managed, 'daily-2') },
  ]);
  assert.equal((await readWorkspaceFile(first.rootPath))?.repos[0]?.path, repo);
  assert.equal((await lstat(join(repo, '.git'))).isDirectory(), true);
  await assert.rejects(create({ id: 'daily', name: 'ID collision' }), { code: 'ALREADY_EXISTS' });
  await assert.rejects(lstat(join(managed, 'daily-3')), { code: 'ENOENT' });
  const chinese = await create({ name: '工作记录' });
  assert.match(chinese.id, /^ws-[0-9a-f]{8}$/);
  assert.equal(chinese.rootPath, join(managed, chinese.id));

  const adjacent = join(base, 'chosen');
  const explicitRoot = process.platform === 'win32' ? join(base, 'manual') : `${adjacent} `;
  await Promise.all([mkdir(adjacent), mkdir(explicitRoot)]);
  const manual = await create({ name: '资料整理', rootPath: explicitRoot });
  assert.match(manual.id, /^ws-[0-9a-f]{8}$/);
  assert.equal(manual.rootPath, await realpath(explicitRoot));
  assert.equal(await readWorkspaceFile(adjacent), undefined);
});

test('archiving, unregistering and legacy cleanup reclaim services before removing the registration', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), trash = join(base, 'trash');
  const calls: unknown[] = [], warnings: string[] = [];
  const service = new Workspaces(home, trashBridge(home, trash, {
    ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
      if (method !== 'workspace.services.stop') return host.callCapability<T>(capability, method, params);
      const registered = await readResource(home, 'workspace', String(params?.workspaceId)).then(() => true, () => false);
      calls.push({ capability, params, registered });
      throw new Error('Core unavailable');
    },
  }), { warn: message => warnings.push(message) });
  for (const id of ['settings', 'cleanup']) {
    const rootPath = join(base, id);
    await mkdir(rootPath);
    await service.create({ id, name: id, rootPath });
  }
  assert.equal((await service.update({ workspaceId: 'settings', archived: true })).archived, true);
  assert.equal((await service.update({ workspaceId: 'settings', archived: false })).archived, false);
  assert.deepEqual(await service.unregister({ workspaceId: 'settings' }), { removed: true });
  assert.deepEqual(await service.cleanup({ workspaceId: 'cleanup' }), { removed: true });
  for (const id of ['settings', 'cleanup']) await assert.rejects(readResource(home, 'workspace', id), { code: 'ENOENT' });
  assert.deepEqual(calls, ['settings', 'settings', 'cleanup'].map(workspaceId => ({
    capability: 'hikoo.core', params: { workspaceId, releaseAllPorts: true }, registered: true,
  })));
  assert.equal(warnings.length, 3);
});

test('archive update preserves a concurrent service save and reclaims before synchronizing the group', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await writeGroup(root, { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'active',
    members: [{ id: 'lead', name: 'Lead', role: 'lead', harness: 'local' }] });
  const workspace = (await readWorkspaceFile(root))!;
  const serviceSettings = {
    services: [{ id: 'preview', name: 'Preview', command: ['preview'] }],
    portRange: { start: 4200, end: 4210 },
    'x-workspace-settings': { retained: true },
  };
  let settingsSaved = false;
  const stops: unknown[] = [];
  const service = new Workspaces(home, { ...host,
    async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
      if (method === 'sessions.activeInWorkspace' && !settingsSaved) {
        settingsSaved = true;
        await writeWorkspaceFile(root, { ...workspace, ...serviceSettings });
      }
      if (method === 'workspace.services.stop') {
        stops.push({ capability, params, archived: (await readWorkspaceFile(root))?.archived, lifecycle: (await readGroup(root))?.lifecycle });
      }
      return host.callCapability<T>(capability, method, params);
    },
  });
  await service.update({ workspaceId, archived: true, description: 'Archived workspace' });
  assert.deepEqual(await readWorkspaceFile(root), { ...workspace, ...serviceSettings, archived: true, description: 'Archived workspace' });
  assert.deepEqual(stops, [{ capability: 'hikoo.core', params: { workspaceId, releaseAllPorts: true }, archived: true, lifecycle: 'active' }]);
  assert.equal((await readGroup(root))?.lifecycle, 'completed');
});

test('worktree isolates source and cache edits and protects dirty and registered trees', async t => {
  const base = await temporary(t), root = join(base, 'workspace'), repo = join(base, 'repo'), cache = join(repo, 'cache');
  const original = join(root, 'worktrees', 'owner', 'original'), sibling = join(base, 'sibling');
  await git(base, ['init', '-q', '-b', 'main', repo]);
  for (const [file, content] of Object.entries({ '.gitignore': 'cache/\n', 'source.txt': 'source', 'dirty.txt': 'committed' }))
    await writeFile(join(repo, file), content);
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'initial']);
  await git(base, ['clone', '-q', repo, sibling]);
  await git(sibling, ['worktree', 'add', '-q', '-b', 'original', original]);
  const home = join(base, 'home');
  const service = new Workspaces(home, trashBridge(home, join(base, 'trash')));
  const { id: workspaceId } = await service.create({ name: 'Lab', rootPath: root, repos: [{ id: 'app', path: repo }, { id: 'original', path: original }] });
  const selection = { workspaceId, memberId: 'subagent-dev', repoId: 'app' };
  await service.branch({ ...selection, name: 'feature' });
  assert.deepEqual(await service.branches(selection), { branches: ['feature', 'main'], defaultBranch: undefined, currentBranch: 'main', checkedOutBranches: ['main'] });
  await writeFile(join(repo, 'dirty.txt'), 'local only');
  await mkdir(cache);
  await writeFile(join(cache, 'data.bin'), 'cache');
  const clone = await cowClone(cache, join(base, 'clone'));
  const copy = process.platform === 'darwin' ? await cowClone(cache, join(base, 'copy'), { sameDevice: false }) : clone;
  if (process.platform === 'darwin' || copy.strategy === 'copy')
    assert.deepEqual([copy.strategy, copy.mechanism, Boolean(copy.fallbackReason), await readFile(join(copy.path, 'data.bin'), 'utf8')],
      ['copy', 'standard-copy', true, 'cache']);
  await writeFile(join(clone.path, 'data.bin'), 'edited');
  assert.equal(await readFile(join(cache, 'data.bin'), 'utf8'), 'cache');
  const tree = await service.worktree({ ...selection, branch: 'feature', clonePaths: ['cache'] });
  const forwarded: unknown[] = [];
  const call = await activate(t, service.home, { async callCapability(...args: unknown[]) {
    if (args[1] === 'sessions.activeInWorkspace') return []; forwarded.push(args); return { opened: true };
  } } as unknown as PluginHostBridge);
  const worktree = { memberId: selection.memberId, repoId: selection.repoId };
  await rename(sibling, join(base, 'offline'));
  for (const [method, ref] of [['openTerminal', { identity: 'isolated' }], ['openDesktop', { harness: 'engine' }]] as const) {
    assert.deepEqual(await call('worktrees.' + method, { ...selection, ...ref }), { opened: true });
    assert.deepEqual(forwarded.pop(), ['hikoo.core', 'locations.' + method, { workspaceId, worktree, ...ref }]);
  }
  await rename(join(base, 'offline'), sibling);
  const launch = { ...selection, harness: 'engine' };
  for (const invalid of [selection, { ...launch, cwd: tree.path }, { ...launch, identity: 'isolated' }])
    await assert.rejects(call('worktrees.openTerminal', invalid), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(call('worktrees.openDesktop', { ...launch, memberId: 'missing' }), { code: 'NOT_FOUND' });
  assert.deepEqual(forwarded, []);
  assert.deepEqual([tree.cloned?.copied, tree.cloned?.strategy, (await service.worktrees(selection)).find(row => row.path === tree.path)?.origin], [['cache'], clone.strategy, 'subagent']);
  if (clone.strategy === 'cow') assert.equal(tree.sourceCloned?.strategy, 'cow');
  assert.deepEqual([await readFile(join(tree.path, 'dirty.txt'), 'utf8'), await git(tree.path, ['status', '--porcelain'])], ['committed', '']);
  const untrackedDir = join(tree.path, 'local-drafts');
  await mkdir(untrackedDir);
  await writeFile(join(untrackedDir, 'notes.txt'), 'Unsaved draft');
  assert.deepEqual((await service.worktrees(selection)).find(row => row.path === tree.path)?.changes, []);
  const blockedByDraft = (error: unknown) => {
    if (!isVortexError(error)) return false;
    assert.deepEqual(error.details?.dirtyWorktrees, [{ ...worktree, path: tree.path, files: ['local-drafts/notes.txt'] }]);
    return true;
  };
  await assert.rejects(service.cleanup({ workspaceId }), blockedByDraft);
  await assert.rejects(service.unregister({ workspaceId }), blockedByDraft);
  await assert.rejects(service.removeWorktree(selection), /uncommitted files/);
  await rm(untrackedDir, { recursive: true });
  for (const [file, content] of [['source.txt', 'source'], ['cache/data.bin', 'cache']]) {
    assert.equal(await readFile(join(tree.path, file), 'utf8'), content);
    await writeFile(join(tree.path, file), 'edited');
    assert.equal(await readFile(join(repo, file), 'utf8'), content);
  }
  await assert.rejects(service.cleanup({ workspaceId }), /cleanup is blocked/);
  await assert.rejects(service.unregister({ workspaceId }), /未提交的工作树/);
  await assert.rejects(service.removeWorktree(selection), /uncommitted files/);
  assert.equal(await readFile(join(tree.path, 'source.txt'), 'utf8'), 'edited');
  await assert.rejects(service.removeWorktree({ workspaceId, memberId: 'owner', repoId: 'original' }), /Registered repository/);
  const ledger = relayThreadPaths(root, 'thread'), saveRun = (status: string) => writeFile(ledger.subagents, JSON.stringify([{ id: 'run', status, worktreeMemberId: selection.memberId, repoId: selection.repoId }]));
  await mkdir(ledger.dir, { recursive: true }); await saveRun('running');
  for (const attempt of [() => service.cleanup(selection), () => service.unregister(selection), () => service.removeWorktree(selection)]) await assert.rejects(attempt, error => isVortexError(error) && error.details?.code === 'RELAY_ACTIVE');
  await saveRun('completed');
  await assert.rejects(call('worktrees.remove', { ...selection, memberId: 'dev' }, groups), { code: 'FORBIDDEN' });
  await git(tree.path, ['restore', 'source.txt']);
  assert.deepEqual(await call('worktrees.remove', selection, groups), { removed: true });
  const disposable = await service.worktree({ ...selection, memberId: 'cleanup-check', branch: 'feature' });
  await service.cleanup({ workspaceId });
  await assert.rejects(readFile(join(tree.path, 'source.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(base, 'trash', '0', 'source.txt'), 'utf8'), 'source');
  assert(!(await git(repo, ['worktree', 'list', '--porcelain'])).includes(disposable.path));
  assert.equal(await readFile(join(original, 'source.txt'), 'utf8'), 'source');
});

test('an unreadable worktree index blocks unregister and cleanup', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), repo = join(base, 'repo'), root = join(base, 'workspace');
  await mkdir(root);
  await git(base, ['init', '-q', '-b', 'main', repo]);
  await git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '--allow-empty', '-qm', 'Initial']);
  const service = new Workspaces(home, host);
  const { id: workspaceId } = await service.create({ name: 'Lab', rootPath: root, repos: [{ id: 'app', path: repo }] });
  const selection = { workspaceId, memberId: 'worker', repoId: 'app' };
  await service.branch({ ...selection, name: 'review' });
  const { path } = await service.worktree({ ...selection, branch: 'review' });
  const index = (await git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  await writeFile(index, 'corrupt index');

  assert.deepEqual(await service.worktrees({ workspaceId }), []);
  const statusFailed = (error: unknown) => isVortexError(error) && error.code === 'FAILED_PRECONDITION' &&
    Array.isArray(error.details?.args) && error.details.args.includes('status') && error.details.args.includes('--untracked-files=all');
  await assert.rejects(service.unregister({ workspaceId }), statusFailed);
  await assert.rejects(service.cleanup({ workspaceId }), statusFailed);
  assert.equal((await readResource(home, 'workspace', workspaceId)).id, workspaceId);
});

test('launch identities follow route, diagnostics and desktop adapter availability', async t => {
  const common = { id: 'engine', name: 'Engine', harnessId: 'engine', targetId: 'engine', issues: [],
    fromMarket: false, marketCategories: [], userTags: ['私签'] };
  const isolated = { ...common, ref: { identity: 'engine' }, default: false, accountId: 'account' } satisfies CoreIdentityItem;
  const identities: CoreIdentityItem[] = [{ ...common, ref: { harness: 'engine' }, default: true }, isolated,
    { ...common, id: 'pooled', ref: { identity: 'pooled' }, default: false, accountPool: true },
    { ...common, id: 'pool-disabled', ref: { identity: 'pool-disabled' }, default: false, accountPool: false },
    { ...isolated, id: 'gateway', ref: { identity: 'gateway' }, gateway: 'proxy' },
    { ...isolated, id: 'broken', ref: { identity: 'broken' }, issues: [{ code: 'HARNESS_NOT_FOUND', severity: 'error', details: {} }] }];
  let desktop: WorkspaceAdapterCapabilities | undefined = { openDesktop: true, openTui: true, tuiResume: false };
  const bridge = { async callCapability(capability: string, method: string, params?: object) {
    if (method === 'identities.list') {
      assert.deepEqual([capability, params], ['hikoo.core', { includeDefault: true }]);
      return { identities, issues: [] } satisfies IdentitiesListResult;
    }
    if (method === 'sessions.listRecords') {
      assert.deepEqual([capability, params], ['harness.runtime', { workspaceId: 'test', includeNative: true }]);
      return { items: [{ targetId: 'engine', nativeSessionId: 'native-session', sourceKind: 'native' }], warnings: [] };
    }
    assert.deepEqual([capability, method], ['harness.runtime', 'harness.listAdapters']);
    if (!desktop) throw new Error('Adapter list unavailable.');
    return [{ targetId: 'engine', capabilities: desktop }];
  } } as unknown as PluginHostBridge;
  const call = await activate(t, await temporary(t), bridge);
  const query = () => call<Awaited<ReturnType<Workspaces['launchIdentities']>>>('workspaces.launchIdentities');
  const result = await query();
  assert.equal(result.adapterCapabilities?.engine.openTui, true);
  assert.equal(result.adapterCapabilities?.engine.tuiResume, false);
  assert.deepEqual(result.identities.map(({ ref, routeMode, capabilities }) => [ref, routeMode, capabilities.canOpenTerminal, capabilities.canOpenDesktop]), [
    [{ harness: 'engine' }, 'harness', true, true],
    [{ identity: 'engine' }, 'identity', true, false],
    [{ identity: 'pooled' }, 'identity', true, false],
    [{ identity: 'pool-disabled' }, 'harness', true, true],
    [{ identity: 'gateway' }, 'gateway', false, false],
    [{ identity: 'broken' }, 'identity', false, false],
  ]);
  assert.ok(result.identities.filter(row => !row.capabilities.canOpenDesktop).every(row => row.capabilities.desktopReason));
  desktop = { openDesktop: true, openDesktopDirectory: false };
  const list = () => call<WorkspaceSessionsListResponse>('workspaces.sessions.list', { workspaceId: 'test' });
  const sessions = await list();
  assert.equal(sessions.items[0].nativeSessionId, 'native-session');
  assert.equal(sessions.adapterCapabilities?.engine.openDesktopDirectory, false);
  assert.deepEqual((await query()).identities[0].capabilities, { canOpenTerminal: true, canOpenDesktop: false,
    desktopReason: '当前桌面端暂不支持直接打开指定 Worktree 目录，请使用终端拉起。' });
  desktop = undefined;
  assert.deepEqual((await list()).adapterCapabilities, {});
  const { capabilities } = (await query()).identities[0];
  assert.ok(capabilities.canOpenTerminal && !capabilities.canOpenDesktop && capabilities.desktopReason);
});

test('historian patches global identity, inherits its settings, and archives all three tiers', async t => {
  const base = await temporary(t), root = join(base, 'workspace'), home = join(base, 'home'), repo = join(base, 'repo');
  const workspaceId = 'lab', paths = workspacePaths(root), events = new EventEmitter();
  await Promise.all([mkdir(repo), mkdir(root)]);
  await writeResource(home, 'harness', 'test', { id: 'test', targetId: 'test-cli', entryPath: process.execPath });
  let evidence = /Standalone notes/;
  const bridge = { emitEvent(_: string, event: { status?: string; distillJob?: HistorianJobSnapshot }) {
    if (event.status) events.emit('archived', event);
    if (event.distillJob?.state === 'ready') events.emit('draft', event.distillJob);
  }, async callCapability(capability: string, method: string, params: Record<string, unknown>) {
    if (method === 'identities.list') {
      assert.deepEqual([capability, params], ['hikoo.core', { includeDefault: true }]);
      return { identities: [{ id: 'test', ref: { harness: 'test' }, name: 'Scribe', harnessId: 'test', targetId: 'test-cli', default: true,
        issues: [], fromMarket: false, marketCategories: [], userTags: ['Private'] }], issues: [] } satisfies IdentitiesListResult;
    }
    if (method === 'sessions.open') { assert.deepEqual(params, { harness: 'test', cwd: root, omitTools: true }); return { id: 'temporary' }; }
    if (method === 'harness.send') {
      assert.match(String(params.text), evidence);
      return { accepted: true, complete: true, text: '# Chronicle' };
    }
    if (method === 'workspace.services.stop') {
      assert.deepEqual(params, { workspaceId, releaseAllPorts: true });
      return { workspaceId, stoppedServiceIds: [], releasedPorts: [] };
    }
    assert.ok(['sessions.activeInWorkspace', 'harness.closeSession'].includes(method));
    return [];
  } } as unknown as PluginHostBridge;
  const call = await activate(t, home, trashBridge(home, join(base, 'trash'), bridge));
  const historian = <T>(name: string, params = {}, caller = ui) => call<T>('workspaces.historian.' + name, { workspaceId, ...params }, caller);
  const state = await call<HistorianStateResponse>('workspaces.historian.get', { scope: 'global' }, groups), [scribe] = state.identities;
  assert.deepEqual([state.scope, state.workspaceId, state.tierCounts, state.enabled, state.promptOnClose],
    ['global', undefined, { global: 0, workspace: 0, repo: 0 }, false, true]);
  assert.deepEqual([scribe.ref, scribe.default, scribe.targetId, scribe.userTags], [{ harness: 'test' }, true, 'test-cli', ['Private']]);
  const config = { ...state.global, enabled: true, promptOnClose: false, repoDocsRelPath: 'docs/knowledge' };
  await writeGlobalHistorianConfig(home, { ...config, identityId: 'scribe' });
  const { global } = await call<HistorianStateResponse>('workspaces.historian.save', { scope: 'global', harnessId: 'test' });
  assert.deepEqual(global, { ...config, harnessId: 'test' });
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [{ id: 'app', path: repo }] });
  const [inherited] = (await call<Awaited<ReturnType<Workspaces['list']>>>('workspaces.list')).workspaces;
  assert.deepEqual([inherited.historianMode, inherited.historianEnabled, inherited.historianHarnessId], ['inherit', true, 'test']);
  await assert.rejects(historian('save', { historian: { identityId: 'scribe', harnessId: 'test' } }), { code: 'INVALID_ARGUMENT' });
  const saved = await historian<HistorianStateResponse>('save', { historian: { promptOnClose: true } });
  assert.deepEqual([saved.scope, saved.effective?.mode, saved.historian.harnessId], ['workspace', 'override', 'test']);
  const input = { instruction: 'User instruction', targetTier: 'workspace' };
  await assert.rejects(historian('distill', { ...input, harnessId: 'test', identityId: 'scribe' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(historian('distill', input), { code: 'FAILED_PRECONDITION', message: /docs\/.*Markdown/ });
  await mkdir(paths.docs).then(() => writeFile(join(paths.docs, 'notes.md'), '# Notes\n\nStandalone notes'));
  const draftReady = once(events, 'draft'), started = await historian<HistorianRunStart>('distill', input);
  assert.ok(started.started && (await call<HistorianJobSnapshot>('workspaces.historian.jobGet', { jobId: started.jobId })).state === 'running');
  const [[status], unsaved] = await Promise.all([draftReady as Promise<[HistorianJobSnapshot]>, historian('listEntries')]);
  assert.deepEqual([status.jobId, status.draft, unsaved], [started.jobId, undefined, { entries: [] }]);
  const entry = { tier: 'workspace', relativePath: 'note.md' };
  await historian('saveEntry', { ...entry, content: (await call<HistorianJobSnapshot>('workspaces.historian.jobGet', { jobId: status.jobId })).draft!.markdown, createOnly: true });
  await assert.rejects(historian('saveEntry', { ...entry, content: 'Different', mode: 'create' }), { code: 'ALREADY_EXISTS' });
  await historian('saveEntry', { ...entry, content: 'Appendix', mode: 'append' });
  const stored = await historian<HistorianEntryDetail>('readEntry', entry, groups);
  assert.deepEqual([stored.frontmatter?.source, stored.content.endsWith('Appendix')], ['workspace', true]);
  const cancelled = await historian<HistorianRunStart>('distill', input);
  assert.equal((await call<HistorianJobSnapshot>('workspaces.historian.jobCancel', { jobId: cancelled.jobId })).state, 'cancelled');
  await rename(repo, join(base, 'offline'));
  await assert.rejects(historian('run', {}, groups), { code: 'ENOENT' });
  await rename(join(base, 'offline'), repo);
  await writeGroup(root, { specVersion: '1', name: 'Team', leadMemberId: 'lead', rules: '',
    members: [{ id: 'lead', name: 'Lead', harness: 'test', role: 'lead' }] });
  await assert.rejects(historian('distill', input), { code: 'FAILED_PRECONDITION', message: /暂无群聊消息或编号文档/ });
  await appendEvent(paths.events, { seq: 1, id: 'chat', ts: new Date().toISOString(), type: 'message',
    from: 'user', text: 'Fixture transcript', mentions: [], rootUserMessageId: 'chat' });
  await writeFile(join(paths.docs, '001-plan.md'), '# Plan\n\nDocument excerpt');
  evidence = /Fixture transcript[\s\S]*Document excerpt/;
  const completion = once(events, 'archived'), job = await historian<HistorianRunStart>('run', {}, groups);
  await assert.rejects(call('workspaces.cleanup', { workspaceId }), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual((await completion)[0], { workspaceId, historianChanged: true, jobId: job.jobId, status: 'completed', entriesCount: 3 });
  const { entries } = await historian<{ entries: HistorianEntrySummary[] }>('listEntries', {}, groups);
  assert.deepEqual(entries.filter(entry => entry.relativePath !== 'note.md').map(entry => entry.tier).sort(), ['global', 'repo', 'workspace']);
  assert.equal((await call<HistorianStateResponse>('workspaces.historian.get', { scope: 'global' }, groups)).tierCounts.global, 1);
  const bound = await readGroup(root);
  assert.ok(bound);
  await assert.rejects(call('workspaces.cleanup', { workspaceId }),
    { code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_GROUP_BOUND' } });
  await writeGroup(root, { ...bound, lifecycle: 'paused' });
  await call('workspaces.cleanup', { workspaceId });
  await assert.rejects(historian('run', {}, groups), { code: 'ENOENT' });
  await assert.rejects(lstat(paths.hikoo), { code: 'ENOENT' });
});

test('default historian mode blocks Library runs, drafts and writes while retaining existing notes', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const dir = globalKnowledgeDir(home), file = join(dir, 'existing.md'), note = Buffer.from('# Keep this note\n');
  const draftDir = join(home, 'historian-jobs'), draft = join(draftDir, 'old-job.json');
  await Promise.all([dir, draftDir, root].map(path => mkdir(path, { recursive: true })));
  await writeFile(file, note);
  const savedDraft = Buffer.from(JSON.stringify({ jobId: 'old-job', state: 'ready', draft: { markdown: '# Keep this draft\n' } }));
  await writeFile(draft, savedDraft);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await writeGlobalHistorianConfig(home, { specVersion: '1', enabled: true, harnessId: 'scribe', promptOnClose: true, autoIntervalMinutes: 7 });
  const callCapability = t.mock.fn(async () => []), bridge = { ...host, callCapability } as PluginHostBridge;
  const call = await activate(t, home, bridge, libraryOfAiPlugin);
  const run = { workspaceId, scope: 'workspace' };
  const unavailable = { code: 'FAILED_PRECONDITION', details: { code: HISTORIAN_COMING_SOON_CODE } };
  await assert.rejects(call('workspaces.historian.run', run, { callerKind: 'plugin', callerId: 'hikoo.other' }), { code: 'FORBIDDEN' });
  await assert.rejects(call('workspaces.historian.run', run, groups), unavailable);
  for (const [name, params] of [
    ['distill', { workspaceId, targetTier: 'workspace', instruction: 'Keep decisions' }],
    ['save', { workspaceId, historian: { enabled: false } }],
    ['saveEntry', { tier: 'global', relativePath: 'existing.md', content: '# Overwrite', mode: 'overwrite' }],
    ['jobCancel', { jobId: 'old-job' }],
  ] as const) await assert.rejects(call('workspaces.historian.' + name, params), unavailable);
  assert.equal(callCapability.mock.callCount(), 0);
  assert.deepEqual(await readFile(file), note);
  assert.deepEqual(await readFile(draft), savedDraft);
});

test('workspace userTags and bidirectional archive sync respect active session and relay guards', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'ws-sync');
  await mkdir(root, { recursive: true });
  let activeSessions: Array<{ memberId: string; recordId: string }> = [];
  const tagItems: Record<string, string[]> = {};
  const emitted: Array<{ topic: string; payload: unknown }> = [];
  const syncBridge = {
    emitEvent(topic: string, payload: unknown) { emitted.push({ topic, payload }); },
    async callCapability(capability: string, method: string, params: Record<string, unknown>) {
      if (capability === 'harness.runtime' && method === 'sessions.activeInWorkspace') return activeSessions;
      if (capability === 'hikoo.core' && method === 'tags.set') {
        const key = `${String(params.kind)}:${String(params.id)}`;
        tagItems[key] = [...(params.tags as string[])];
        await mkdir(home, { recursive: true });
        await writeFile(userTagsPath(home), JSON.stringify({ specVersion: '1', items: tagItems }));
        return tagItems[key];
      }
      if (capability === 'hikoo.core' && method === 'tags.remove') {
        delete tagItems[`${String(params.kind)}:${String(params.id)}`];
        await writeFile(userTagsPath(home), JSON.stringify({ specVersion: '1', items: tagItems }));
        return true;
      }
      return [];
    },
  } as unknown as PluginHostBridge;

  const call = await activate(t, home, syncBridge);
  const { id: workspaceId } = await call<{ id: string }>('workspaces.create', {
    id: 'sync-lab', name: 'Sync Lab', rootPath: root, tags: ['主力', '前端', '主力'],
  });
  assert.deepEqual((await call<{ workspaces: Array<{ id: string; userTags: string[]; archived: boolean }> }>('workspaces.list')).workspaces, [
    (await call<{ workspaces: Array<Record<string, unknown>> }>('workspaces.list')).workspaces[0],
  ]);
  const initialDetail = await call<{ userTags: string[]; archived: boolean }>('workspaces.get', { workspaceId });
  assert.deepEqual([initialDetail.userTags, initialDetail.archived], [['主力', '前端'], false]);

  // Update userTags via workspaces.setUserTags
  const updatedTags = await call<{ workspaceId: string; userTags: string[] }>('workspaces.setUserTags', {
    workspaceId, tags: ['核心', '架构'],
  });
  assert.deepEqual(updatedTags, { workspaceId, userTags: ['核心', '架构'] });
  assert.deepEqual((await call<{ userTags: string[] }>('workspaces.get', { workspaceId })).userTags, ['核心', '架构']);

  // Legacy compatibility: group is completed while workspace.json has no explicit archived field
  await writeGroup(root, {
    specVersion: '1', name: 'Sync Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed',
    members: [{ id: 'lead', name: 'Lead', harness: 'codex', role: 'lead' }],
  });
  const legacyList = await call<{ workspaces: Array<{ id: string; archived: boolean; group?: { lifecycle?: string } }> }>('workspaces.list');
  assert.deepEqual([legacyList.workspaces[0].archived, legacyList.workspaces[0].group?.lifecycle], [true, 'completed']);

  // Unarchive workspace -> explicitly persists archived: false and restores group.lifecycle = 'active'
  const restored = await call<{ archived: boolean; workspace: { archived?: boolean }; group?: { lifecycle?: string } }>(
    'workspaces.update', { workspaceId, archived: false },
  );
  assert.deepEqual([restored.archived, restored.workspace.archived, restored.group?.lifecycle], [false, false, 'active']);
  assert.equal((await readGroup(root))?.lifecycle, 'active');

  // Guard 1: active member sessions block archiving
  activeSessions = [{ memberId: 'lead', recordId: 'rec-1' }];
  await assert.rejects(call('workspaces.update', { workspaceId, archived: true }), { details: { code: 'WORKSPACE_ACTIVE_SESSIONS' } });
  activeSessions = [];

  // Guard 2: active relay thread blocks archiving
  const relay = relayThreadPaths(root, 'thread-1');
  await mkdir(relay.dir, { recursive: true });
  await writeFile(relay.meta, JSON.stringify({ specVersion: '1', id: 'thread-1', workspaceId, status: 'active' }));
  await assert.rejects(
    call('workspaces.update', { workspaceId, archived: true }),
    error => isVortexError(error) && error.details?.code === 'RELAY_ACTIVE',
  );
  await rm(relay.meta);

  // Archive workspace -> sets workspace.archived = true, syncs group.lifecycle = 'completed', emits changed event
  const archived = await call<{ archived: boolean; workspace: { archived?: boolean }; group?: { lifecycle?: string } }>(
    'workspaces.update', { workspaceId, archived: true },
  );
  assert.deepEqual([archived.archived, archived.workspace.archived, archived.group?.lifecycle], [true, true, 'completed']);
  assert.equal((await readGroup(root))?.lifecycle, 'completed');
  assert.ok(emitted.some(e => e.topic === 'hikoo.library-of-ai.changed' && (e.payload as { archived?: boolean }).archived === true));
});
