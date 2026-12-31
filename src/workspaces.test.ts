import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { realpathSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DETAIL_CODES, failedPrecondition, forbidden, HISTORIAN_COMING_SOON_CODE, isVortexError, notFound, notSupported, unavailable, type CoreIdentityItem, type HistorianJobSnapshot, type IdentitiesListResult, type PluginHostBridge, type RpcCallContext, type WorkspacePortRange } from '@hikoo-core/ai-law-contracts';
import { appendEvent, createWorkspace, globalKnowledgeDir, readCatalog, readGroup, readResource, readSessionIndex, readUserTagsFile, readWorkspaceFile, relayThreadPaths, userTagsPath, workspacePaths, writeGlobalHistorianConfig, writeGroup, writeResource, writeSessionIndex, writeWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID, type WorkspaceAdapterCapabilities, type WorkspaceCleanupExecuteResponse, type WorkspaceCleanupInspectResponse, type WorkspaceDetailData, type WorkspaceInspectTargetsResult,
  type WorkspaceFileCreateResponse, type WorkspaceFileReadResponse, type WorkspaceFilesListResponse, type WorkspaceFilesTrashResponse, type WorkspaceSessionsListResponse } from './contract.js';
import { cowClone } from './cow.js';
import { exportWorkspace } from './export.js';
import { git } from './git.js';
import { scanWorkspaceGit } from './workspace-git.js';
import { workspaceFileScope } from './workspace-tree.js';
import type { HistorianEntryDetail, HistorianEntrySummary, HistorianRunStart, HistorianStateResponse } from './historian.js';
import { createLibraryOfAiPlugin, libraryOfAiPlugin } from './plugin.js';
import { WorkspaceCleanup } from './workspace-cleanup.js';
import { moveWorkspaceItem } from './workspace-trash.js';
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

test('workspace lists use one batch activity lookup and fall back for legacy hosts', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home');
  const ids = ['alpha', 'bravo', 'charlie'];
  for (const id of ids) {
    const rootPath = join(base, id);
    await mkdir(rootPath);
    await createWorkspace(home, { id, name: id, rootPath, repos: [] });
  }
  const calls: string[] = [];
  let batchError: Error | undefined = notSupported('No batch method');
  const byWorkspace = { alpha: [{ cwd: join(base, 'alpha'), recordId: 'active' }], bravo: [], charlie: [] };
  const summary = await activate(t, home, { ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    assert.equal(capability, 'harness.runtime');
    calls.push(method);
    if (method === 'sessions.activeInWorkspaces') {
      assert.deepEqual(params, { workspaceIds: ids });
      if (batchError) throw batchError;
      return { workspaces: byWorkspace } as T;
    }
    assert.equal(method, 'sessions.activeInWorkspace');
    return byWorkspace[params!.workspaceId as keyof typeof byWorkspace] as T;
  } });
  const before = await summary<{ workspaces: { activeSessionCount: number }[] }>('workspaces.list');
  assert.equal(calls.filter(method => method === 'sessions.activeInWorkspace').length, 3);
  calls.length = 0;
  batchError = undefined;
  const after = await summary<{ workspaces: { activeSessionCount: number }[] }>('workspaces.list');
  assert.deepEqual(calls, ['sessions.activeInWorkspaces']);
  assert.deepEqual(after, before);
  assert.deepEqual(after.workspaces.map(row => row.activeSessionCount), [1, 0, 0]);
  t.diagnostic('activity RPCs for three workspaces: 3 singles, 1 batch');

  calls.length = 0;
  batchError = forbidden('Method is not declared by this capability.');
  assert.deepEqual(await summary('workspaces.list'), before);
  assert.equal(calls.filter(method => method === 'sessions.activeInWorkspace').length, 3);
  calls.length = 0;
  batchError = new Error('Unexpected capability: sessions.activeInWorkspaces');
  await summary('workspaces.list');
  assert.deepEqual(calls, ['sessions.activeInWorkspaces']);
});

test('shallow workspace browsing enumerates one layer without Git and keeps protected paths out', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), workspace = join(base, 'workspace');
  const repo = join(workspace, 'repo'), protectedRoot = join(workspace, 'other'), mounted = join(workspace, 'mounted');
  for (const path of [join(repo, 'deep', 'deeper'), protectedRoot, mounted]) await mkdir(path, { recursive: true });
  await createWorkspace(home, { id: 'workspace', name: 'Workspace', rootPath: workspace, repos: [], mountedPaths: [mounted] });
  await createWorkspace(home, { id: 'other', name: 'Other', rootPath: protectedRoot, repos: [] });
  await git(repo, ['init', '-q']);
  await writeFile(join(repo, 'deep', 'deeper', 'file'), 'nested');
  await writeFile(join(workspace, 'readme'), '1234');
  await symlink(base, join(workspace, 'escape'), 'dir');
  const call = await activate(t, home);
  const trace = join(base, 'git.trace'), previousTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => { if (previousTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = previousTrace; });
  await writeFile(trace, '');
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const opendir = fs.opendir;
  const visited: string[] = [];
  const scan = t.mock.method(fs, 'opendir', (...args: Parameters<typeof opendir>) => {
    visited.push(String(args[0]));
    return opendir(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { scan.mock.restore(); syncBuiltinESMExports(); });

  const list = (patch = {}) => call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId: 'workspace', ...patch });
  const deep = await list();
  const deepDirectories = visited.length, deepGit = (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).length;
  assert.ok(deepDirectories > 1 && deepGit > 0);
  await writeFile(trace, '');
  visited.length = 0;
  const shallow = await list({ shallow: true });
  assert.deepEqual(visited, [await realpath(workspace)]);
  assert.equal(await readFile(trace, 'utf8'), '');
  assert.deepEqual([shallow.statsPending, shallow.totalBytes, shallow.totalBytesPartial, shallow.repos], [true, undefined, true, []]);
  assert.deepEqual(shallow.entries.map(row => [row.name, row.kind, row.size, row.sizePartial, row.isGitRepo]), [
    ['repo', 'dir', 0, true, true], ['escape', 'symlink', 0, undefined, undefined], ['readme', 'file', 4, undefined, undefined],
  ]);
  assert.deepEqual(shallow.entries.map(row => row.name), deep.entries.map(row => row.name));
  for (const relativePath of ['other', 'mounted', 'escape']) await assert.rejects(list({ shallow: true, relativePath }), { code: 'FORBIDDEN' });
  const [changed, requestedShallow] = [await list({ onlyChanged: true }), await list({ onlyChanged: true, shallow: true })];
  assert.equal(requestedShallow.statsPending, undefined);
  assert.deepEqual(requestedShallow.entries, changed.entries);
  assert.deepEqual(requestedShallow.repos, changed.repos);
  t.diagnostic(`opened directories ${deepDirectories}/1 and Git calls ${deepGit}/0 for deep/shallow views`);
});

test('workspace save validates the whole draft and preserves the Core error during local recovery', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const movedRoot = join(base, 'moved'), portError = unavailable('Port range unavailable.');
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const methods: string[] = [];
  let portFailure: 'unavailable' | 'workspace-moved' | undefined;
  const call = await activate(t, home, { ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    if (method === 'tags.set') {
      assert.equal(capability, 'hikoo.core');
      methods.push(method);
      const store = await readUserTagsFile(home), tags = params?.tags as string[];
      store.items['workspace:lab'] = tags;
      await writeFile(userTagsPath(home), JSON.stringify(store));
      return tags as T;
    }
    if (method === 'workspace.services.save') {
      assert.equal(capability, 'hikoo.core');
      methods.push(method);
      if (portFailure === 'workspace-moved') await rename(root, movedRoot);
      if (portFailure) throw portError;
      const workspace = (await readWorkspaceFile(root))!;
      const portRange = params?.portRange as WorkspacePortRange | null;
      await writeWorkspaceFile(root, { ...workspace, portRange: portRange ?? undefined });
      return { workspaceId, portRange: portRange ?? undefined, services: [], stoppedServiceIds: [] } as T;
    }
    if (method === 'workspace.services.stop') methods.push(method);
    return [] as T;
  } });
  const get = () => call<WorkspaceDetailData>('workspaces.get', { workspaceId });
  const update = (fields: Record<string, unknown>) => call<WorkspaceDetailData>('workspaces.update', { workspaceId, ...fields });
  const portRange = { start: 44000, end: 44020 };
  const historian = { enabled: false, repoDocsRelPath: ' knowledge ' };
  const draft = { name: 'Renamed', userTags: [' one ', 'one'], historian, portRange };
  for (const invalid of [{ portRange: { start: 44020, end: 44000 } }, { userTags: ['\n'] },
    { historian: { repoDocsRelPath: '../escape' } }]) {
    await assert.rejects(update({ ...draft, archived: true, ...invalid }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(update({ ...draft, repos: [{ id: 'repo', path: 'relative' }] }), {
    code: 'INVALID_ARGUMENT', message: '工作区的仓库配置无效。请检查仓库标识和目录后重试。',
  });
  await assert.rejects(update({ ...draft, historian: { identityId: 'not-registered' } }), { code: 'NOT_FOUND' });
  assert.equal((await get()).name, 'Lab');
  assert.deepEqual(methods, []);
  const saved = await update(draft);
  assert.deepEqual([saved.name, saved.userTags, saved.workspace.historian, saved.workspace.portRange],
    ['Renamed', ['one'], { enabled: false, repoDocsRelPath: 'knowledge' }, portRange]);
  assert.deepEqual(await get(), saved);
  portFailure = 'unavailable';
  await assert.rejects(update({ historian: null, portRange: null }), error => error === portError);
  assert.deepEqual(await get(), saved);
  portFailure = undefined;
  const cleared = await update({ historian: null, portRange: null, userTags: [] });
  assert.deepEqual([cleared.workspace.historian, cleared.workspace.portRange, cleared.userTags], [undefined, undefined, []]);
  portFailure = 'workspace-moved';
  await assert.rejects(update({ description: 'Failed draft', portRange }), error => error === portError);
  const missing = await update({ userTags: ['missing-root'] });
  assert.deepEqual([missing.rootMissing, missing.userTags], [true, ['missing-root']]);
  assert.ok(missing.rootError?.includes('重新选择目录'));
  const removed = { code: 'FAILED_PRECONDITION', details: { code: DETAIL_CODES.LOCATION_REMOVED, sysCode: 'ENOENT' } };
  await assert.rejects(update({ userTags: ['blocked'], name: 'Blocked' }), removed);
  await assert.rejects(update({ rootPath: root }), removed);
  assert.deepEqual((await get()).userTags, ['missing-root']);
});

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

function useTrashFixtureHome(t: TestContext, path: string) {
  const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');
  const mockedHome = t.mock.method(os, 'homedir', () => path);
  syncBuiltinESMExports();
  t.after(() => { mockedHome.mock.restore(); syncBuiltinESMExports(); });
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

async function externalFiles(t: TestContext) {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), repo = join(base, 'code'), files = join(base, 'files');
  await mkdir(join(files, 'node_modules'), { recursive: true });
  await git(base, ['init', '-q', '-b', 'sample', repo]);
  await writeFile(join(repo, 'note.md'), 'original');
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const { id: workspaceId, rootPath } = await call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'Lab', targetMode: 'in-place', storageParentDir: join(base, 'managed'), targets: [{ sourcePath: repo }, { sourcePath: files }],
  });
  await mkdir(join(rootPath, 'docs'), { recursive: true });
  const rpc = <T>(method: string, input = {}) => call<T>('workspaces.files.' + method, { workspaceId, ...input }, groups);
  const list = (input = {}) => rpc<WorkspaceFilesListResponse>('list', input);
  return { base, home, repo, files, rootPath, rpc, list, call };
}

test('external roots keep Git and file keys across list, changes, edits and missing targets', async t => {
  const { base, home, repo, files, rootPath, rpc, list, call } = await externalFiles(t);
  await git(files, ['init', '-q', join(files, 'nested')]);
  const doc = (await readWorkspaceFile(rootPath))!;
  await writeWorkspaceFile(rootPath, { ...doc, repos: [...doc.repos, { id: 'nested', path: join(files, 'nested') }] });
  const shared = join(base, 'shared');
  await mkdir(shared);
  await createWorkspace(home, { id: 'shared', name: 'Shared', rootPath: shared, repos: [{ id: 'code', path: repo }] });
  const { entries, externalRoots } = await list({ shallow: true });
  assert.deepEqual(entries.map(row => row.name), ['docs']);
  assert.equal(externalRoots?.length, 2);
  const key = externalRoots!.find(row => row.path === repo)!.relativePath, relativePath = key + '/note.md';
  const nested = await list({ relativePath: externalRoots!.find(row => row.path === files)!.relativePath });
  assert.equal(nested.truncated, undefined);
  assert.equal(nested.entries[0]?.protected, undefined);
  assert.equal((await list()).repos.find(row => row.relativePath === key)?.branch, 'sample');
  assert.equal((await list({ onlyChanged: true })).entries.find(row => row.relativePath === relativePath)?.gitStatus, 'U');
  const { etag } = await rpc<WorkspaceFileReadResponse>('read', { relativePath });
  const save = () => rpc('write', { relativePath, expectedEtag: etag, content: 'saved' });
  await save();
  await assert.rejects(save(), { details: { code: 'FILE_CONFLICT' } });
  assert.equal(await readFile(join(repo, 'note.md'), 'utf8'), 'saved');
  await rename(files, join(base, 'offline'));
  assert.deepEqual((await list()).externalRoots?.filter(row => row.unavailable).map(row => row.path), [files]);
  for (const id of ['single', 'copy']) {
    const root = join(base, id), path = id === 'single' ? root : join(root, 'code');
    await mkdir(path, { recursive: true });
    await createWorkspace(home, { id, name: id, rootPath: root, repos: [{ id, path }],
      ...(id === 'copy' && { clonedPaths: [{ path: 'code', clonedFrom: repo, clonedAt: new Date().toISOString() }] }) });
    assert.equal((await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId: id, shallow: true })).externalRoots, undefined);
  }
});

test('external leaf symlinks return only the read-only card even for targets outside the mount', async t => {
  const { repo, rootPath, list, rpc } = await externalFiles(t);
  const root = (await list({ shallow: true })).externalRoots!.find(row => row.path === repo)!.relativePath;
  for (const [name, target] of [['local.md', 'note.md'], ['outside.md', join(rootPath, '.hikoo', 'workspace.json')]]) {
    await symlink(target, join(repo, name), 'file');
    const info = await lstat(join(repo, name)), relativePath = root + '/' + name;
    assert.deepEqual(await rpc('read', { relativePath }), { relativePath, name, kind: 'binary', size: info.size,
      mtime: info.mtime.toISOString(), editable: false, readonlyReason: 'SYMLINK' });
  }
});

test('external Trash protects the root and confirms dirty changes before moving a mixed selection', async t => {
  const { repo, rootPath, list, rpc } = await externalFiles(t);
  const root = (await list({ shallow: true })).externalRoots!.find(row => row.path === repo)!.relativePath;
  const trash = (...paths: string[]) => rpc<WorkspaceFilesTrashResponse>('trash', { paths });
  const doc = (await readWorkspaceFile(rootPath))!, mount = join(repo, 'folder', 'mounted');
  await mkdir(mount, { recursive: true });
  await writeWorkspaceFile(rootPath, { ...doc, mountedPaths: [...doc.mountedPaths!, mount] });
  assert.equal((await trash(root)).skipped[0]?.code, 'PROTECTED');
  assert.equal((await trash(root + '/folder')).skipped[0]?.code, 'PROTECTED');
  await assert.rejects(trash(root + '/..'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(trash('docs', root + '/note.md'), error => {
    if (!isVortexError(error) || error.details?.code !== 'GIT_DIRTY_CONFIRM_REQUIRED') return false;
    const repos = error.details.dirtyRepos;
    return Boolean(error.details.confirmToken) && Array.isArray(repos) && repos[0]?.relativePath === root && repos[0]?.name === 'code';
  });
  assert.ok((await lstat(join(rootPath, 'docs'))).isDirectory());
  assert.equal(await readFile(join(repo, 'note.md'), 'utf8'), 'original');
});

test('trashing a nested external repo prunes only its registration and keeps other settings writable', async t => {
  const { base, files, rootPath, rpc, list, call } = await externalFiles(t);
  const doc = (await readWorkspaceFile(rootPath))!, path = join(files, 'ui');
  await git(files, ['init', '-q', path]);
  await writeWorkspaceFile(rootPath, { ...doc, repos: [...doc.repos, { id: 'ui', path }] });
  const key = (await list({ shallow: true })).externalRoots!.find(row => row.path === files)!.relativePath + '/ui';
  const child = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  const spawn = child.spawn;
  t.mock.method(child, 'spawn', (cmd: string, args: string[], opts: import('node:child_process').SpawnOptions) =>
    cmd === '/usr/bin/trash' || cmd === '/usr/bin/gio'
      ? spawn(process.execPath, ['-e', 'require("node:fs").renameSync(...process.argv.slice(1))', args.at(-1)!, join(base, 'moved')], opts)
      : spawn(cmd, args, opts));
  const request = { paths: [key] };
  const confirmation = await rpc('trash', request).catch(error => error);
  assert.ok(isVortexError(confirmation) && confirmation.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
  const result = await rpc<WorkspaceFilesTrashResponse>('trash', { ...request, confirmDirtyGit: true, confirmToken: confirmation.details.confirmToken });
  assert.deepEqual(result.trashed, [key]);
  assert.deepEqual(result.prunedRepoIds, ['ui']);
  const repos = (await readWorkspaceFile(rootPath))!.repos;
  assert.deepEqual(repos, doc.repos);
  await call('workspaces.update', { workspaceId: doc.id, repos: repos.map(r => ({ ...r, defaultBranch: 'sample' })) });
});

test('external actions reject traversal, links and protected targets', async t => {
  const { files, rootPath, home, list, rpc } = await externalFiles(t);
  const doc = (await readWorkspaceFile(rootPath))!;
  await writeWorkspaceFile(rootPath, { ...doc, mountedPaths: [files, home] });
  await symlink(rootPath, join(files, 'link'), 'dir');
  const roots = (await list({ shallow: true })).externalRoots!;
  const key = roots.find(row => row.path === files)!.relativePath;
  await assert.rejects(list({ relativePath: roots.find(row => row.path === home)!.relativePath }), { code: 'FORBIDDEN' });
  await assert.rejects(list({ relativePath: key + '/../code' }), { code: 'INVALID_ARGUMENT' });
  for (const method of ['list', 'read', 'write', 'open', 'reveal']) {
    await assert.rejects(rpc(method, { relativePath: key + '/link/docs', ...(method === 'write' && { content: '', expectedEtag: 'x' }) }),
      { code: 'FORBIDDEN' });
  }
});

test('workspace media is a bounded preview, opt-in for existing clients and unavailable remotely', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  useFileTestProfile(t, base);
  const workspaceId = 'lab', relativePath = '本机 视频 # %.MP4', size = 64 * 1024 * 1024;
  const path = join(root, relativePath);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await writeFile(path, Buffer.from('000000186674797069736f6d', 'hex'));
  await truncate(path, size);
  await symlink(path, join(root, 'link.mp4'), 'file');
  await writeFile(join(root, 'recording.ogg'), 'OggS');
  await writeFile(join(root, 'spoof.mp4'), '<html><script>');
  await writeFile(join(root, 'spoof.mp3'), 'ID3 hello world');

  const reads: number[] = [];
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const open = fs.open;
  const observed = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[0] === path) {
      const read = file.read.bind(file);
      file.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await read(buffer, offset, length, position);
        reads.push(result.bytesRead);
        return result;
      }) as typeof file.read;
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => { observed.mock.restore(); syncBuiltinESMExports(); });
  const calls: unknown[][] = [];
  let available = true;
  const streamUrl = 'http://127.0.0.1:1/media/fixture';
  const call = await activate(t, home, { ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    calls.push([capability, method, params]);
    if (method === 'media.issueWorkspaceStream' && !available) throw notSupported('Host has no media stream endpoint.');
    return (method === 'media.issueWorkspaceStream' ? { streamUrl } : { opened: true }) as T;
  } });
  const read = (patch: Record<string, unknown> = {}, caller = ui) => call<WorkspaceFileReadResponse>('workspaces.files.read',
    { workspaceId, relativePath, ...patch }, caller);
  const legacy = await read();
  assert.deepEqual(legacy, { relativePath, name: relativePath, kind: 'binary', readonlyReason: 'BINARY',
    editable: false, size, mtime: legacy.mtime });
  assert.deepEqual(await read({ includeMedia: false, includeMediaStream: true }), legacy);
  assert.deepEqual(calls, []);
  assert.deepEqual(reads.splice(0), [64, 64]);
  const start = performance.now();
  const result = await read({ includeMedia: true, includeMediaStream: true }, groups);
  assert.deepEqual(result, { relativePath, name: relativePath, kind: 'video', mediaMimeType: 'video/mp4',
    mediaStreamUrl: streamUrl, editable: false, size, mtime: legacy.mtime });
  assert.deepEqual(reads, [64]);
  t.diagnostic(`Read ${reads[0]} bytes of ${size} in ${(performance.now() - start).toFixed(2)} ms.`);
  assert.deepEqual(calls, [['hikoo.core', 'media.issueWorkspaceStream', { workspaceId, relativePath }]]);

  const remote: RpcCallContext = { ...ui, terminalPeer: { connectionId: 'remote:fixture' } };
  const noStream = await read({ includeMedia: true, includeMediaStream: false });
  assert.equal(Object.hasOwn(noStream, 'mediaStreamUrl'), false);
  assert.deepEqual(await read({ includeMedia: true, includeMediaStream: true }, remote), noStream);
  assert.deepEqual(await read({ includeMedia: true }, { callerKind: 'host', callerId: 'secretary-delegate' }), noStream);
  for (const [method, code] of [['open', DETAIL_CODES.OPEN_PATH_UNAVAILABLE], ['reveal', DETAIL_CODES.REVEAL_UNAVAILABLE]]) {
    await assert.rejects(call('workspaces.files.' + method, { workspaceId, relativePath }, remote),
      { code: 'NOT_SUPPORTED', details: { code } });
  }
  assert.equal((await read({ relativePath: 'link.mp4', includeMedia: true })).readonlyReason, 'SYMLINK');
  for (const [name, content] of [['spoof.mp4', '<html><script>'], ['spoof.mp3', 'ID3 hello world']]) {
    const spoof = await read({ relativePath: name, includeMedia: true });
    assert.equal(spoof.kind, 'text');
    assert.equal(spoof.content, content);
  }
  await assert.rejects(call('workspaces.files.write', { workspaceId, relativePath: 'recording.ogg', content: 'replace',
    expectedEtag: createHash('sha256').update('OggS').digest('hex') }), { code: 'FAILED_PRECONDITION', details: { code: 'READONLY_PATH' } });
  assert.equal(await readFile(join(root, 'recording.ogg'), 'utf8'), 'OggS');
  assert.equal(calls.length, 1);
  available = false;
  assert.deepEqual(await read({ includeMedia: true }), noStream);
  assert.deepEqual(await call('workspaces.files.open', { workspaceId, relativePath }, groups), { opened: true });
  assert.deepEqual(calls[2], ['hikoo.core', 'locations.openWorkspaceFile', { workspaceId, relativePath }]);
  const choose = { workspaceId, relativePath, chooseApp: true };
  await call('workspaces.files.open', choose, groups);
  assert.deepEqual(calls.at(-1), ['hikoo.core', 'locations.openWorkspaceFile', choose]);
});

function useFileTestProfile(t: TestContext, profile: string) {
  const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');
  const mock = t.mock.method(os, 'homedir', () => profile);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('W5-18 only successful top-level workspace Markdown changes invalidate documents', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), rootPath = join(base, 'workspace'), workspaceId = 'lab';
  useFileTestProfile(t, base);
  await mkdir(rootPath);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath, repos: [] });
  const changes: unknown[] = [];
  const call = await activate(t, home, { ...host, emitEvent(topic, payload) {
    if (topic === PLUGIN_ID + '.changed') changes.push(payload);
  } });
  const relativePath = 'docs/plan.md';
  const { etag } = await call<WorkspaceFileCreateResponse>('workspaces.files.create', { workspaceId, relativePath });
  const write = () => call('workspaces.files.write', { workspaceId, relativePath, content: 'updated', expectedEtag: etag });
  await write();
  await assert.rejects(write(), { details: { code: 'FILE_CONFLICT' } });
  await call('workspaces.files.create', { workspaceId, relativePath: 'notes/plan.md' });
  const files = { workspaceId, filesChanged: true }, docs = { ...files, docsChanged: true };
  assert.deepEqual(changes, [docs, docs, files]);
});

test('workspace file creation handles an empty workspace, nested folders, and exclusive names', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  useFileTestProfile(t, base);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const changes: unknown[] = [];
  const call = await activate(t, home, { ...host, emitEvent: (topic, payload) => {
    if (topic === PLUGIN_ID + '.changed') changes.push(payload);
  } });
  const create = (relativePath: string, content?: string) =>
    call<WorkspaceFileCreateResponse>(
      'workspaces.files.create', { workspaceId, relativePath, ...(content !== undefined && { content }) });
  const empty = await create('notes.txt');
  assert.deepEqual([empty.relativePath, empty.name, empty.size], ['notes.txt', 'notes.txt', 0]);
  assert.ok(Number.isFinite(Date.parse(empty.mtime)));
  const nested = await create('docs/drafts/note.md', '记录');
  const opened = await call<WorkspaceFileReadResponse>('workspaces.files.read', { workspaceId, relativePath: nested.relativePath });
  assert.deepEqual([opened.content, opened.etag, nested.size], ['记录', nested.etag, 6]);
  const collision = (path: string) => ({ code: 'ALREADY_EXISTS', details: { code: 'WORKSPACE_FILE_ALREADY_EXISTS', path } });
  await assert.rejects(create('docs/drafts/note.md', 'do not overwrite'), collision('docs/drafts/note.md'));
  await assert.rejects(create('docs'), collision('docs'));
  assert.equal(await readFile(join(root, 'docs/drafts/note.md'), 'utf8'), '记录');
  const raced = await Promise.allSettled([create('shared/race.txt', 'first'), create('shared/race.txt', 'second')]);
  const winner = raced.findIndex(result => result.status === 'fulfilled');
  assert.ok(winner !== -1);
  const loser = raced[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.code, 'ALREADY_EXISTS');
  assert.deepEqual(loser.reason.details, collision('shared/race.txt').details);
  assert.equal(await readFile(join(root, 'shared/race.txt'), 'utf8'), ['first', 'second'][winner]);
  assert.deepEqual(changes, Array(3).fill({ workspaceId, filesChanged: true }));
});

test('workspace file creation uses on-disk parent casing and keeps canonical protected locations closed', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace');
  useFileTestProfile(t, base);
  await Promise.all([mkdir(join(root, 'Docs'), { recursive: true }), mkdir(join(root, 'Private'), { recursive: true })]);
  await createWorkspace(home, { id: 'lab', name: 'Lab', rootPath: root, repos: [] });
  await createWorkspace(home, { id: 'private', name: 'Private', rootPath: join(root, 'Private'), repos: [] });
  const call = await activate(t, home);
  const create = (relativePath: string) => call<WorkspaceFileCreateResponse>('workspaces.files.create', { workspaceId: 'lab', relativePath });
  const insensitive = await lstat(join(root, 'docs')).then(() => true, error => {
    assert.equal(error.code, 'ENOENT');
    return false;
  });
  const created = await create(`${insensitive ? 'docs' : 'Docs'}/notes.md`);
  assert.equal(created.relativePath, 'Docs/notes.md');
  assert.equal(await readFile(join(root, 'Docs', 'notes.md'), 'utf8'), '');
  await assert.rejects(create(`${insensitive ? 'private' : 'Private'}/new/notes.md`), { code: 'FORBIDDEN' });
  await assert.rejects(lstat(join(root, 'Private', 'new')), { code: 'ENOENT' });
});

test('workspace file creation rejects internal paths, protected locations, links and oversized text', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  useFileTestProfile(t, base);
  const outside = join(base, 'outside'), other = join(root, 'other'), protectedRoot = join(base, '.ssh', 'workspace');
  await Promise.all([mkdir(other, { recursive: true }), mkdir(outside), mkdir(protectedRoot, { recursive: true })]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await createWorkspace(home, { id: 'other', name: 'Other', rootPath: other, repos: [] });
  await createWorkspace(home, { id: 'protected', name: 'Protected', rootPath: protectedRoot, repos: [] });
  await symlink(realpathSync.native(outside), join(root, 'link'), 'junction');
  const call = await activate(t, home);
  const create = (relativePath: string, content?: string) =>
    call('workspaces.files.create', { workspaceId, relativePath, ...(content !== undefined && { content }) });
  await assert.rejects(create('../escape.txt'), { code: 'INVALID_ARGUMENT' });
  for (const path of ['.git/config', '.hikoo/config', 'nested/node_modules/cache.txt'])
    await assert.rejects(create(path), { details: { code: 'READONLY_PATH' } });
  for (const path of ['link/nested/escape.txt', 'other/private.txt'])
    await assert.rejects(create(path), { code: 'FORBIDDEN' });
  await assert.rejects(call('workspaces.files.create', { workspaceId: 'protected', relativePath: 'private.txt' }), { code: 'FORBIDDEN' });
  await assert.rejects(create('link'), { code: 'ALREADY_EXISTS', details: { code: 'WORKSPACE_FILE_ALREADY_EXISTS', path: 'link' } });
  await assert.rejects(create('oversized/file.txt', '界'.repeat(175_000)), { details: { code: 'FILE_TOO_LARGE' } });
  assert.deepEqual(await readdir(outside), []);
  await assert.rejects(lstat(join(root, 'oversized')), { code: 'ENOENT' });
});

test('workspace file creation removes its incomplete file before allowing retry', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  useFileTestProfile(t, base);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const call = await activate(t, home), relativePath = 'note.txt';
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const original = fs.open, failure = Object.assign(new Error('Fixture disk full'), { code: 'ENOSPC' });
  const fault = t.mock.method(fs, 'open', async (...args: Parameters<typeof original>) => {
    const file = await original(...args);
    if (args[0] === join(await realpath(root), relativePath)) {
      t.mock.method(file, 'writeFile', async () => { await file.write('partial'); throw failure; });
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
  const input = { workspaceId, relativePath, content: 'complete' };
  await assert.rejects(call('workspaces.files.create', input), error => error === failure);
  await assert.rejects(lstat(join(root, relativePath)), { code: 'ENOENT' });
  fault.mock.restore();
  syncBuiltinESMExports();
  await call('workspaces.files.create', input);
  assert.equal(await readFile(join(root, relativePath), 'utf8'), 'complete');
});

test('workspace clone resolves a symlinked root parent and reports invalid target paths through RPC', async t => {
  const base = await temporary(t, tmpdir());
  const storage = join(base, 'storage'), alias = join(base, 'storage-link');
  const workspace = join(storage, 'workspace'), outside = join(storage, 'workspace-neighbor');
  await mkdir(workspace, { recursive: true });
  await mkdir(outside);
  // The native realpath expands Windows 8.3 names just like the async product API.
  await symlink(realpathSync.native(storage), alias, 'junction');
  const sourcePath = join(base, 'source.txt');
  await writeFile(sourcePath, 'contents');

  const call = await activate(t, join(base, 'home'));
  const selected = join(alias, 'workspace');
  const { id: workspaceId, rootPath } = await call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'Lab', rootPath: selected,
  });
  assert.equal(rootPath, realpathSync.native(selected));
  const clone = (targetPath: string) => call('workspaces.clone', { workspaceId, sourcePath, targetPath });
  await clone('copy.txt');
  assert.equal(await readFile(join(rootPath, 'copy.txt'), 'utf8'), 'contents');

  const hikoo = workspacePaths(rootPath).hikoo, materials = join(rootPath, 'materials');
  await mkdir(materials);
  await symlink(materials, join(rootPath, 'internal'), 'junction');
  await clone('internal/safe.txt');
  assert.equal(await readFile(join(materials, 'safe.txt'), 'utf8'), 'contents');
  await clone('internal\\nested\\safe.txt');
  assert.equal(await readFile(join(materials, 'nested', 'safe.txt'), 'utf8'), 'contents');

  await writeFile(join(outside, 'existing.txt'), 'keep');
  await symlink(realpathSync.native(outside), join(rootPath, 'linked'), 'junction');
  await symlink(hikoo, join(rootPath, 'protected'), 'junction');
  await symlink(materials, join(hikoo, 'back'), 'junction');
  await symlink(join(rootPath, 'absent'), join(rootPath, 'broken'), 'junction');
  const rootEntries = await readdir(rootPath), hikooEntries = await readdir(hikoo);
  const document = await readWorkspaceFile(rootPath);
  for (const [path, reason] of [
    ['', 'empty'],
    ['   ', 'empty'],
    ['.', 'empty'],
    ['.hikoo', 'reserved'],
    ['.HiKoo/new/copy.txt', 'reserved'],
    ['materials/.git/copy.txt', 'reserved'],
    ['sub/../docs', 'escape'],
    ['sub\\..\\docs', 'escape'],
    [join(rootPath, 'absolute.txt'), 'absolute'],
    ['C:\\materials\\copy.txt', 'absolute'],
    ['broken/new/copy.txt', 'invalid-symlink'],
    ['copy.txt/child', 'not-directory'],
    ['linked/new/copy.txt', 'escape'],
    ['linked/existing.txt', 'escape'],
    ['protected/new/copy.txt', 'reserved'],
    ['protected/back/copy.txt', 'reserved'],
  ]) {
    await assert.rejects(clone(path), {
      code: 'INVALID_ARGUMENT', details: { code: 'INVALID_CLONE_PATH', path, reason },
    });
  }
  assert.deepEqual(await readdir(rootPath), rootEntries);
  assert.deepEqual(await readdir(hikoo), hikooEntries);
  assert.deepEqual(await readWorkspaceFile(rootPath), document);
  assert.deepEqual(await readdir(outside), ['existing.txt']);
});

test('cleanup replans stale selections, de-duplicates parent contents and moves an eligible archive last', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const source = join(base, 'notes'), trash = join(base, 'trash');
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [], ownership: 'managed' });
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
  assert.equal(before.hikooManagedReclaimBytes, before.recommendedReclaimBytes);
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

test('cleanup blocks parents of mounted repositories and honors activity in both entry points', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const origin = join(base, 'origin'), artifacts = join(root, 'artifacts');
  const repoPaths = ['artifacts/mounted', 'artifacts/first', 'artifacts/deep/second'];
  await mkdir(join(artifacts, 'deep'), { recursive: true });
  await git(base, ['init', '-q', '-b', 'main', origin]);
  const commit = (path: string) => git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty']);
  await commit(origin);
  for (const path of repoPaths) await git(base, ['clone', '-q', origin, join(root, path)]);
  const linked = '.hikoo/worktrees/owner/draft';
  const linkedParent = join(base, 'worktree-source');
  await git(base, ['clone', '-q', origin, linkedParent]);
  await git(linkedParent, ['worktree', 'add', '-q', '-b', 'draft', join(root, linked)]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed',
    repos: [...repoPaths.map((path, index) => ({ id: 'repo-' + index, path: join(root, path) })), { id: 'draft', path: linkedParent }] });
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
  assert.deepEqual([parent?.defaultChecked, parent?.selectable, parent?.requiresConfirm], [false, false, true]);
  assert.deepEqual(parent?.affectedRepos?.map(repo => [repo.relativePath, repo.dirtyCount]), [
    ['artifacts/deep/second', 1], ['artifacts/first', 1], ['artifacts/mounted', 0],
  ]);
  assert.ok(archive?.affectedRepos?.some(repo => repo.relativePath === linked && repo.unpushedCount > 0));
  const execute = (planRevision: string, item = 'artifacts') => call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute',
    { workspaceId, planRevision, itemIds: [item], confirmRiskyIds: [item] });
  assert.equal((await execute(plan.planRevision)).skipped[0]?.code, 'PROTECTED');
  const nested = await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId, relativePath: 'artifacts/deep' });
  assert.deepEqual(nested.repos.map(repo => repo.relativePath), ['artifacts/deep/second']);
  const scope = await workspaceFileScope(new Workspaces(home, host), workspaceId);
  const budgetSpent = await scanWorkspaceGit(scope, new Map(), 0, 'artifacts/deep');
  assert.deepEqual(budgetSpent.map(({ summary }) => [summary.relativePath, summary.gitStatusUnknown]), [['artifacts/deep/second', true]]);
  pending = true;
  const withPending = await inspect();
  assert.equal(pick(withPending, linked)?.reasonCode, 'ACTIVE_SESSION');
  assert.equal((await execute(withPending.planRevision, linked)).skipped[0]?.code, 'IN_USE');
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

test('large ignored dependency trees leave Git tracking and targeted Trash available', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const home = join(base, 'hikoo'), root = join(base, 'workspace'), trash = join(base, 'trash'), workspaceId = 'lab';
  const dependencies = join(root, 'node_modules'), unknown = join(root, 'unreadable-repo');
  await mkdir(dependencies, { recursive: true });
  await mkdir(unknown);
  await git(root, ['init', '-q', '-b', 'main']);
  await writeFile(join(root, '.gitignore'), '.hikoo/\nnode_modules/\nunreadable-repo/\nunlisted-repo/\nlinked-checkout/\n');
  await writeFile(join(root, 'ordinary.txt'), 'ordinary data');
  await git(root, ['add', '.gitignore', 'ordinary.txt']);
  await git(root, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Fixture']);
  await git(root, ['remote', 'add', 'origin', join(base, 'unused-origin')]);
  await git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await git(root, ['branch', '--set-upstream-to=origin/main', 'main']);
  await writeFile(join(unknown, '.git'), 'invalid gitfile');
  await writeFile(join(unknown, 'keep.txt'), 'unverified repository data');
  for (let n = 0; n < 20_001; n += 128) {
    await Promise.all(Array.from({ length: Math.min(128, 20_001 - n) }, (_, i) => writeFile(join(dependencies, String(n + i)), 'x')));
  }
  const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');
  const mockedHome = t.mock.method(os, 'homedir', () => base);
  syncBuiltinESMExports();
  t.after(() => { mockedHome.mock.restore(); syncBuiltinESMExports(); });
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [{ id: 'repo', path: root }] });
  const call = await activate(t, home, trashBridge(home, trash));
  const listing = await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId });
  assert.equal(listing.truncated, undefined);
  assert.equal(listing.totalBytesPartial, true);
  const listed = await call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId, relativePath: 'node_modules', showHidden: true });
  assert.equal(listed.truncated, true);
  assert.ok(listed.entries.length > 0 && listed.entries.length < 20_001);
  const repo = listing.repos.find(({ repoId }) => repoId === 'repo');
  assert.deepEqual([repo?.branch, repo?.hasUpstream, repo?.gitStatusUnknown], ['main', true, false]);
  const moved = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: ['ordinary.txt', 'unreadable-repo'] });
  assert.deepEqual(moved.trashed, ['ordinary.txt']);
  assert.deepEqual(moved.skipped.map(row => [row.path, row.code, row.reasonCode]), [['unreadable-repo', 'PROTECTED', 'SCAN_INCOMPLETE']]);
  assert.equal(await readFile(join(trash, '0'), 'utf8'), 'ordinary data');
  assert.equal(await readFile(join(unknown, 'keep.txt'), 'utf8'), 'unverified repository data');
  assert.equal((await readdir(dependencies)).length, 20_001);

  const source = join(root, 'unlisted-repo'), checkout = join(root, 'linked-checkout');
  await git(root, ['init', '-q', '-b', 'main', source]);
  await git(source, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty']);
  await git(source, ['remote', 'add', 'origin', join(base, 'unused-origin')]);
  await git(source, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await git(source, ['worktree', 'add', '-q', '-b', 'linked', checkout]);
  await git(source, ['branch', '--set-upstream-to=origin/main', 'linked']);
  const removed = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: ['linked-checkout'] });
  assert.deepEqual(removed.trashed, ['linked-checkout']);
  assert.deepEqual(removed.skipped, []);
  assert.doesNotMatch(await git(source, ['worktree', 'list', '--porcelain']), /refs\/heads\/linked/);
});

test('deep scan exhaustion only marks listings whose own layer is incomplete as truncated', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace'), workspaceId = 'lab';
  const many = join(root, 'many');
  await mkdir(many, { recursive: true });
  await writeFile(join(root, 'note.txt'), 'note');
  for (let n = 0; n < 20_001; n += 128) {
    await Promise.all(Array.from({ length: Math.min(128, 20_001 - n) }, (_, i) => writeFile(join(many, String(n + i)), 'x')));
  }
  const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');
  const mockedHome = t.mock.method(os, 'homedir', () => base);
  syncBuiltinESMExports();
  t.after(() => { mockedHome.mock.restore(); syncBuiltinESMExports(); });
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const call = await activate(t, home);
  const list = (patch = {}) => call<WorkspaceFilesListResponse>('workspaces.files.list', { workspaceId, ...patch });
  const rootList = await list();
  assert.deepEqual(rootList.entries.map(row => row.name), ['many', 'note.txt']);
  assert.equal(rootList.truncated, undefined);
  assert.ok(rootList.totalBytes! >= 4);
  assert.equal(rootList.totalBytesPartial, true);
  const deep = await list({ relativePath: 'many' });
  assert.equal(deep.truncated, true);
  assert.ok(deep.entries.length > 0 && deep.entries.length < 20_001);
  assert.equal((await list({ onlyChanged: true })).truncated, true);
});

test('Trash and Cleanup allow ordinary directories in fresh or dangling-upstream repos', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  useTrashFixtureHome(t, base);
  const home = join(base, 'home'), root = join(base, 'workspace with spaces'), workspaceId = 'lab';
  const repos = ['fresh', 'tracking'];
  for (const repo of repos) {
    const path = join(root, repo);
    await mkdir(join(path, 'dist'), { recursive: true });
    await mkdir(join(path, 'ordinary'));
    await git(path, ['init', '-q', '-b', 'main']);
  }
  const tracking = join(root, 'tracking');
  await git(tracking, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Initial', '--allow-empty']);
  await git(tracking, ['remote', 'add', 'origin', join(base, 'unused-origin')]);
  await git(tracking, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await git(tracking, ['branch', '--set-upstream-to=origin/main', 'main']);
  await git(tracking, ['update-ref', '-d', 'refs/remotes/origin/main']);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [],
    clonedPaths: repos.map(path => ({ path, clonedFrom: join(base, 'source', path), clonedAt: new Date().toISOString() })) });
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const targetPaths = repos.map(path => path + '/ordinary');
  const trashed = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: targetPaths });
  assert.deepEqual(trashed.trashed, targetPaths);
  assert.deepEqual(trashed.skipped, []);
  const plan = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const items = plan.categories.flatMap(category => category.items);
  for (const path of repos) {
    const risk = items.find(item => item.id === path)?.risk;
    assert.equal(risk?.hasUpstream, false);
    assert.equal(risk?.gitStatusUnknown, undefined);
  }
  const itemIds = repos.map(path => path + '/dist');
  const candidates = items.filter(item => itemIds.includes(item.id));
  assert.deepEqual(candidates.map(item => [item.id, item.selectable]).sort(), itemIds.map(id => [id, true]));
  const cleaned = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', { workspaceId, planRevision: plan.planRevision, itemIds });
  assert.deepEqual(cleaned.trashed.map(item => item.id).sort(), itemIds);
  assert.deepEqual(cleaned.skipped, []);
  assert.deepEqual((await readdir(join(base, 'trash'))).sort(), ['0', '1', '2', '3']);
});

test('incomplete Git scans reach the Trash confirmation and disable the matching Cleanup directory', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  useTrashFixtureHome(t, base);
  const home = join(base, 'home'), root = join(base, 'workspace'), repo = join(root, 'broken'), workspaceId = 'lab';
  await mkdir(join(repo, 'ordinary'), { recursive: true });
  await writeFile(join(repo, '.git'), 'invalid gitfile');
  await writeFile(join(repo, 'note.txt'), 'unverified data');
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [],
    clonedPaths: [{ path: 'broken', clonedFrom: join(base, 'source'), clonedAt: new Date().toISOString() }] });
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const trash = (path: string) => call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: [path] });
  for (const path of ['broken/note.txt', 'broken/ordinary']) {
    await assert.rejects(trash(path), (error: unknown) => {
      assert.ok(isVortexError(error) && error.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
      assert.deepEqual(error.details.dirtyRepos, [{ relativePath: 'broken', name: 'broken', branch: undefined, dirtyCount: 0,
        unpushedCount: 0, hasUpstream: false, gitStatusUnknown: true, sampleFiles: [] }]);
      return true;
    });
  }
  const plan = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const item = plan.categories.flatMap(category => category.items).find(item => item.id === 'broken');
  assert.deepEqual([item?.selectable, item?.reasonCode], [false, 'SCAN_INCOMPLETE']);
  assert.equal(item?.risk?.gitStatusUnknown, true);
  assert.ok(item?.affectedRepos?.some(repo => repo.gitStatusUnknown === true));
  const blocked = await trash('broken');
  assert.deepEqual(blocked.skipped.map(item => item.reasonCode), ['SCAN_INCOMPLETE']);
  assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'unverified data');
});

test('export scopes extension wildcards to their selected directory', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const root = join(base, 'workspace'), output = join(base, 'output');
  for (const file of ['logs/task.log', 'logs/sub/task.log', 'other/task.log']) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), file);
  }
  const result = await exportWorkspace(root, join(base, 'home'), ['.'], output, ['logs/*.log']);
  assert.deepEqual(result.skipped, ['logs/task.log']);
  await assert.rejects(lstat(join(output, 'logs/task.log')), { code: 'ENOENT' });
  assert.deepEqual(result.files.sort(), [join('logs', 'sub', 'task.log'), join('other', 'task.log')]);
});

test('export filters sensitive paths and fences source and destination', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const root = join(base, 'workspace'), home = join(root, 'home'), output = join(base, 'output');
  const draft = 'docs/draft.md', secrets = ['.hikoo/harness/dev/auth.json', 'home/browsers/profile/Cookies'];
  const excluded = ['docs/cache/hidden.md', 'app/task.log', 'app/node_modules/dep.txt'];
  await mkdir(output);
  for (const file of [draft, ...secrets, ...excluded]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), file);
  }
  const outsideLink = 'docs/external', secretLink = 'docs/login-alias', missing = 'docs/missing', cycle = 'docs/cycle', device = 'docs/device';
  await writeFile(join(base, 'outside.md'), 'outside');
  await symlink(join(base, 'outside.md'), join(root, outsideLink), 'file');
  await symlink(join('..', secrets[0]), join(root, secretLink), 'file');
  await symlink(join(root, 'missing-target'), join(root, missing), 'file');
  await symlink(join(root, 'docs'), join(root, cycle), 'junction');
  await writeFile(join(root, device), 'placeholder for a non-regular file');
  await assert.rejects(exportWorkspace(root, home, ['../outside.md'], output), { code: 'INVALID_ARGUMENT' });
  const canonicalRoot = await realpath(root), parent = dirname(canonicalRoot);
  await assert.rejects(exportWorkspace(canonicalRoot, home, [draft], parent), {
    code: 'INVALID_ARGUMENT', details: { code: 'EXPORT_DEST_ANCESTOR_OF_WORKSPACE', path: parent },
  });
  await symlink(base, join(output, 'docs'));
  await assert.rejects(exportWorkspace(root, home, ['docs'], output), /escapes target/);
  await assert.rejects(lstat(join(base, 'draft.md')), { code: 'ENOENT' });
  await rm(join(output, 'docs'));

  // A metadata fixture supplies a non-regular entry without requiring a Unix device or socket on Windows.
  const devicePath = await realpath(join(root, device));
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const entryStat = fs.lstat;
  const override = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof entryStat>) => {
    const info = await entryStat(...args);
    if (args[0] === devicePath) info.isFile = () => false;
    return info;
  });
  syncBuiltinESMExports();
  try {
    const result = await exportWorkspace(root, home, ['.'], output, ['docs/cache', '*.log', 'node_modules']);
    assert.deepEqual([...result.skipped].sort(), [
      '.hikoo/harness', 'app/node_modules', 'app/task.log', 'docs/cache',
      cycle, device, outsideLink, secretLink, missing, 'home/browsers',
    ]);
  } finally {
    override.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(output, draft), 'utf8'), draft);
  for (const file of [...secrets, ...excluded, outsideLink, secretLink, missing, cycle, device])
    await assert.rejects(lstat(join(output, file)), { code: 'ENOENT' });
});

test('export creates a new destination and preserves shared pnpm relative symlinks', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const root = join(base, 'workspace'), home = join(base, 'home'), target = join(base, 'new export', 'nested', 'output');
  const modules = join('project', 'node_modules');
  const store = join(modules, '.pnpm'), leaf = join(store, 'shared@1', 'node_modules', 'shared');
  await mkdir(join(root, leaf), { recursive: true });
  await writeFile(join(root, leaf, 'index.js'), 'shared payload');
  for (const pkg of ['alpha', 'bravo']) {
    const packageDir = join(root, store, pkg + '@1', 'node_modules');
    await mkdir(join(packageDir, pkg), { recursive: true });
    await symlink(join('..', '..', 'shared@1', 'node_modules', 'shared'), join(packageDir, 'shared'), 'dir');
    await symlink(join('.pnpm', pkg + '@1', 'node_modules', pkg), join(root, modules, pkg), 'dir');
  }
  const alias = join(base, 'workspace alias');
  await symlink(root, alias, 'junction');
  await symlink(base, join(root, modules, 'outside'), 'junction');
  await assert.rejects(exportWorkspace(root, home, [modules], join(alias, 'uncreated', 'nested')),
    { details: { code: 'EXPORT_DEST_INSIDE_WORKSPACE', path: join(root, 'uncreated', 'nested') } });
  await assert.rejects(lstat(join(root, 'uncreated')), { code: 'ENOENT' });
  const exported = await exportWorkspace(root, home, [modules], target);
  assert.equal(exported.destination, target);
  assert.equal(exported.files.length, 5);
  assert.deepEqual(exported.skipped, ['project/node_modules/outside']);
  for (const pkg of ['alpha', 'bravo']) {
    const shared = join(target, store, pkg + '@1', 'node_modules', 'shared');
    assert.equal(await readlink(shared), join('..', '..', 'shared@1', 'node_modules', 'shared'));
    assert.equal(await readFile(join(shared, 'index.js'), 'utf8'), 'shared payload');
    assert.ok((await lstat(join(target, modules, pkg))).isSymbolicLink());
  }
  await assert.rejects(lstat(join(target, modules, 'outside')), { code: 'ENOENT' });
});

test('export preserves symlink resolution through an intermediate directory link and parent traversal', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const root = join(base, 'workspace'), target = join(base, 'new export', 'nested');
  await mkdir(join(root, 'real', 'deep'), { recursive: true });
  await writeFile(join(root, 'real', 'value'), 'from real parent');
  await writeFile(join(root, 'value'), 'from lexical parent');
  await symlink(join('real', 'deep'), join(root, 'alias'), 'dir');
  await symlink(['alias', '..', 'value'].join(sep), join(root, 'ref'), 'file');
  const exported = await exportWorkspace(root, join(base, 'home'), ['.'], target);
  assert.deepEqual(exported.skipped, []);
  assert.equal((await lstat(join(target, 'ref'))).isSymbolicLink(), true);
  assert.equal(await readFile(join(target, 'ref'), 'utf8'), await readFile(join(root, 'ref'), 'utf8'));
});

test('export materializes a selected empty directory reached by an internal symlink', async t => {
  const base = await realpath(await temporary(t, tmpdir()));
  const root = join(base, 'workspace'), target = join(base, 'new export', 'nested');
  await mkdir(join(root, 'docs', 'empty'), { recursive: true });
  await mkdir(join(root, 'plain'));
  await symlink(join('docs', 'empty'), join(root, 'emptyref'), 'dir');
  const exported = await exportWorkspace(root, join(base, 'home'), ['.'], target);
  assert.deepEqual(exported.skipped, []);
  assert.deepEqual(exported.files, ['emptyref']);
  assert.deepEqual(await readdir(join(target, 'plain')), []);
  assert.equal(await realpath(join(target, 'emptyref')), join(target, 'docs', 'empty'));
  assert.deepEqual(await readdir(join(target, 'emptyref')), []);
  const conflict = join(base, 'conflict');
  await mkdir(join(conflict, 'docs'), { recursive: true });
  await writeFile(join(conflict, 'docs', 'empty'), 'existing file');
  await assert.rejects(exportWorkspace(root, join(base, 'home'), ['.'], conflict), {
    details: { code: DETAIL_CODES.EXPORT_DEST_EXISTS, conflicts: ['docs/empty'] },
  });
  assert.equal(await readFile(join(conflict, 'docs', 'empty'), 'utf8'), 'existing file');
  await assert.rejects(lstat(join(conflict, 'emptyref')), { code: 'ENOENT' });
});

test('export reports every destination conflict before creating directories or copying files', async t => {
  const base = await realpath(await temporary(t, tmpdir())), root = join(base, 'workspace'), output = join(base, 'output');
  const files = ['new/deep/note.txt', 'new.txt', 'docs/old.txt', 'docs/same-name', 'blocked/one.txt', 'blocked/two.txt'];
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), 'source');
  }
  await mkdir(join(output, 'docs', 'same-name'), { recursive: true });
  await writeFile(join(output, 'docs', 'old.txt'), 'original');
  await writeFile(join(output, 'blocked'), 'parent is a file');
  await assert.rejects(exportWorkspace(root, join(root, 'home'), files, output), {
    code: 'FAILED_PRECONDITION', message: 'Export destination already exists.',
    details: { code: DETAIL_CODES.EXPORT_DEST_EXISTS, conflicts: ['blocked', 'docs/old.txt', 'docs/same-name'] },
  });
  assert.deepEqual((await readdir(output)).sort(), ['blocked', 'docs']);
  assert.deepEqual((await readdir(join(output, 'docs'))).sort(), ['old.txt', 'same-name']);
  assert.equal(await readFile(join(output, 'docs', 'old.txt'), 'utf8'), 'original');
});

test('cleanup preserves Hikoo home and its workspace registration', async t => {
  const root = await temporary(t), home = join(root, '.hikoo'), skill = join(home, 'skills', 'mine', 'SKILL.md');
  await mkdir(dirname(skill), { recursive: true });
  await writeFile(skill, 'user skill');
  await writeResource(home, 'workspace', 'home', { specVersion: '1', name: 'Home', rootPath: root });
  await writeWorkspaceFile(root, { specVersion: '1', id: 'home', name: 'Home', repos: [] });
  const call = await activate(t, home);
  await assert.rejects(call('workspaces.cleanup.inspect', { workspaceId: 'home' }), { code: 'FORBIDDEN' });
  assert.equal(await readFile(skill, 'utf8'), 'user skill');
  assert.equal((await readResource(home, 'workspace', 'home')).id, 'home');
});

test('workspace RPCs enforce the caller matrix before validation', async t => {
  const call = await activate(t, await temporary(t));
  const historian = (names: string[]) => names.map(name => 'workspaces.historian.' + name);
  const scopes = [
    ['workspaces.get', ...historian(['get', 'listEntries', 'readEntry'])],
    ['workspaces.create', 'workspaces.updateSandbox', 'branches.create', 'worktrees.create', 'worktrees.list', 'worktrees.remove', ...historian(['run'])],
    ['workspaces.update', 'workspaces.setUserTags', 'workspaces.export', 'workspaces.clone',
      'workspaces.sessions.list', 'workspaces.sessions.read',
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

test('workspace plugin does not expose the retired document, artifact and cleanup RPCs', async t => {
  const home = await temporary(t, tmpdir());
  const plugin = await enabledPlugin.activate({
    pluginId: PLUGIN_ID, homeDir: home, dataDir: home, cacheDir: home, configDir: home, host, logger: console,
  });
  t.after(() => plugin.dispose?.());
  for (const method of ['workspaces.docs.list', 'workspaces.docs.read', 'workspaces.artifacts.inspect',
    'workspaces.artifacts.clean', 'workspaces.cleanup']) assert.equal(plugin.methods![method], undefined, method);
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
  const workspace = { specVersion: '1', id: workspaceId, name: 'Lab', repos: [], ownership: 'in-place', cowPolicy: 'copy' };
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

test('unregistering a missing workspace publishes its removal', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), workspaceId = 'missing-workspace';
  await writeResource(home, 'workspace', workspaceId, { specVersion: '1', name: 'Missing Workspace', rootPath: join(base, 'missing') });
  const events: unknown[] = [];
  const call = await activate(t, home, { ...host, emitEvent: (topic, payload) => events.push([topic, payload]) });
  assert.deepEqual([await call('workspaces.unregister', { workspaceId }), events], [
    { removed: true }, [[`${PLUGIN_ID}.changed`, { workspaceId, workspaceChanged: true, removed: true }]],
  ]);
});

test('workspace create and update limit names to 120 Unicode code points', async t => {
  const base = await temporary(t, tmpdir()), rootPath = join(base, 'workspace');
  await mkdir(rootPath);
  const call = await activate(t, join(base, 'home'));
  const maxName = '🐈'.repeat(120), overlongName = maxName + '猫';
  const invalid = { code: 'INVALID_ARGUMENT', details: { code: 'WORKSPACE_NAME_TOO_LONG', maxLength: 120 } };
  await assert.rejects(call('workspaces.create', { rootPath, name: overlongName }), invalid);
  assert.deepEqual(await readdir(rootPath), []);
  const { id: workspaceId } = await call<{ id: string }>('workspaces.create', { rootPath, name: maxName });
  await assert.rejects(call('workspaces.update', { workspaceId, name: overlongName, description: 'Rejected' }), invalid);
  const saved = await readWorkspaceFile(rootPath);
  assert.equal(saved?.name, maxName);
  assert.equal(saved?.description, undefined);
  const renamed = '猫'.repeat(120);
  assert.equal((await call<WorkspaceDetailData>('workspaces.update', { workspaceId, name: renamed })).name, renamed);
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

test('explicit roots reject registered trees and undo a failed registration without changing the source', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home');
  const registered = join(base, 'Café'), child = join(registered, 'child'), mounted = join(base, 'mounted'), source = join(base, 'source');
  await Promise.all([mkdir(child, { recursive: true }), mkdir(mounted), mkdir(source)]);
  await git(mounted, ['init', '-q']);
  await createWorkspace(home, { id: 'registered', name: 'Registered', rootPath: registered, repos: [{ id: 'mounted', path: mounted }] });
  // This macOS fixture covers case and Unicode composition together.
  if (process.platform === 'darwin') {
    await writeResource(home, 'workspace', 'registered', { rootPath: join(base, 'CAFE\u0301') });
  } else if (process.platform === 'win32') {
    // NTFS treats NFC and NFD as distinct names, so vary only the case.
    await writeResource(home, 'workspace', 'registered', { rootPath: join(base, 'CAFÉ') });
  }
  await writeFile(join(source, 'original.txt'), 'original');
  const call = await activate(t, home, { ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    if (method === 'tags.set') throw new Error('Tag write failed');
    return host.callCapability<T>(capability, method, params);
  } });
  const create = (rootPath: string, rest = {}) => call('workspaces.create', { name: 'Explicit', rootPath, ...rest });
  for (const rootPath of [registered, child, base, mounted]) {
    await assert.rejects(create(rootPath), error => isVortexError(error) && error.details?.code === 'TARGET_ALREADY_REGISTERED');
  }
  const exact = join(mounted, 'new');
  await assert.rejects(create(exact, { storageParentDir: mounted }), error => isVortexError(error) && error.details?.code === 'TARGET_ALREADY_REGISTERED');
  await assert.rejects(lstat(exact), { code: 'ENOENT' });
  await assert.rejects(create(source, { tags: ['review'] }), /Tag write failed/);
  await assert.rejects(lstat(join(source, '.hikoo')), { code: 'ENOENT' });
  assert.equal(await readFile(join(source, 'original.txt'), 'utf8'), 'original');
  assert.deepEqual((await readCatalog(home, ['workspace'])).resources.map(row => row.id), ['registered']);
});

test('target inspection resolves aliases, describes nested choices and creates independent aggregate copies', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), storageParentDir = join(base, 'managed');
  const mono = join(base, 'mono'), child = join(mono, 'package'), linked = join(base, 'linked');
  const aggregate = join(base, 'portfolio'), a = join(aggregate, 'team-a', 'app'), b = join(aggregate, 'team-b', 'app');
  for (const path of [home, child, a, b]) await mkdir(path, { recursive: true });
  for (const path of [mono, a, b]) await git(path, ['init', '-q', '-b', 'main']);
  await git(mono, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '--allow-empty', '-qm', 'Fixture']);
  await git(a, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '--allow-empty', '-qm', 'Fixture']);
  await git(mono, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', a, 'module']);
  await git(mono, ['worktree', 'add', '-qb', 'linked', linked]);
  const alias = join(base, 'alias');
  await symlink(a, alias, 'junction');
  await writeFile(join(a, 'source.txt'), 'original');
  const call = await activate(t, home);
  const inspect = (paths: string[], mode?: string, storageParentDir?: string) =>
    call<WorkspaceInspectTargetsResult>('workspaces.inspectTargets', { paths, mode, storageParentDir }, groups);
  const result = await inspect([mono, child, aggregate, a, alias, b, linked, home, join(base, 'missing')]);
  const target = (path: string) => result.normalizedTargets.find(row => row.sourcePath === path);
  assert.equal(target(mono)?.relation, 'monorepo-parent');
  assert.deepEqual([target(child)?.relation, target(child)?.parentSourcePath], ['nested-in-git-parent', mono]);
  assert.equal(target(aggregate)?.relation, 'aggregate-parent');
  assert.deepEqual(target(aggregate)?.childRepos, [{ sourcePath: a, name: 'team-a-app' }, { sourcePath: b, name: 'team-b-app' }]);
  assert.deepEqual([target(a)?.relation, target(a)?.suggestedName, target(b)?.suggestedName], ['nested-in-aggregate', 'team-a-app', 'team-b-app']);
  assert.equal(target(alias), undefined);
  assert.ok(result.warnings.length);
  assert.deepEqual(result.errors.map(error => error.code), ['TARGET_GIT_POINTER', 'TARGET_PROTECTED', 'TARGET_NOT_FOUND']);
  assert.deepEqual((await inspect([linked], 'in-place')).errors, []);
  const sameVolume = await inspect([a], 'isolated-copy', storageParentDir);
  assert.equal(sameVolume.crossVolume, undefined);
  assert.equal(sameVolume.normalizedTargets[0].crossVolume, undefined);
  const create = (targets: string[], overrides = {}) => call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'Project', targets: targets.map(sourcePath => ({ sourcePath })), storageParentDir, ...overrides,
  }, groups);
  const missing = join(base, 'missing');
  await assert.rejects(create([missing]), {
    code: 'NOT_FOUND',
    details: { code: 'REPO_PATH_NOT_FOUND', path: missing, sourcePath: missing, errors: [result.errors.at(-1)] },
  });
  await assert.rejects(create([mono, child]), error => isVortexError(error) && error.details?.code === 'TARGETS_OVERLAP');
  await assert.rejects(create([aggregate, a]), error => isVortexError(error) && error.details?.code === 'TARGETS_OVERLAP');
  await assert.rejects(create([a], { storageParentDir: join(a, 'invalid-storage') }), error =>
    isVortexError(error) && error.details?.code === 'TARGET_STORAGE_OVERLAP');
  await assert.rejects(lstat(join(a, 'invalid-storage')), { code: 'ENOENT' });

  const monorepoCopy = await create([mono], { name: 'Monorepo' });
  const copiedSubmodule = join(monorepoCopy.rootPath, 'mono', 'module');
  // Git for Windows outputs forward slashes for both the Git directory and worktree registrations.
  assert.equal(resolve((await git(copiedSubmodule, ['rev-parse', '--absolute-git-dir'])).trim()), join(monorepoCopy.rootPath, 'mono', '.git', 'modules', 'module'));
  const gitLinked = linked.split(sep).join('/');
  assert.ok(!(await git(join(monorepoCopy.rootPath, 'mono'), ['worktree', 'list', '--porcelain'])).includes(gitLinked));
  assert.ok((await git(mono, ['worktree', 'list', '--porcelain'])).includes(gitLinked));

  const { rootPath } = await create([aggregate]);
  const document = await readWorkspaceFile(rootPath);
  assert.equal(document?.ownership, 'managed');
  assert.deepEqual(document?.clonedPaths?.map(({ path, clonedFrom }) => [path, clonedFrom]), [['portfolio', aggregate]]);
  assert.deepEqual(document?.repos.map(({ path }) => path), [join(rootPath, 'portfolio', 'team-a', 'app'), join(rootPath, 'portfolio', 'team-b', 'app')]);
  const copied = join(document!.repos[0].path, 'source.txt');
  await writeFile(copied, 'edited copy');
  assert.equal(await readFile(join(a, 'source.txt'), 'utf8'), 'original');
  assert.deepEqual((await inspect([rootPath, dirname(rootPath)])).errors.map(error => error.code),
    ['TARGET_ALREADY_REGISTERED', 'TARGET_ALREADY_REGISTERED']);
});

test('workspace creation rolls back a partial copy and a failed tag write', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), storageParentDir = join(base, 'managed');
  const first = join(base, 'first'), failing = join(base, 'failing');
  for (const path of [first, failing]) await mkdir(path);
  await writeFile(join(first, 'source.txt'), 'original');
  await symlink(join(base, 'missing'), join(failing, 'broken'));
  const savedTags = new Set<unknown>();
  const call = await activate(t, home, { ...host, async callCapability<T>(capability: string, method: string, p?: Record<string, unknown>) {
    if (method === 'tags.set') { savedTags.add(p?.id); throw new Error('Tag write failed'); }
    if (method === 'tags.remove') savedTags.delete(p?.id);
    return host.callCapability<T>(capability, method, p);
  } });
  const create = (targets: string[], tags?: string[]) => call('workspaces.create', {
    name: 'Project', targets: targets.map(sourcePath => ({ sourcePath })), storageParentDir, tags,
  });
  await assert.rejects(create([first, failing]), /broken symlink/);
  assert.deepEqual(await readdir(storageParentDir), []);
  await assert.rejects(create([first], ['review']), /Tag write failed/);
  assert.deepEqual(await readdir(storageParentDir), []);
  assert.equal((await readCatalog(home, ['workspace'])).resources.length, 0);
  assert.equal(savedTags.size, 0);
  assert.equal(await readFile(join(first, 'source.txt'), 'utf8'), 'original');
  assert.equal(await readWorkspaceFile(first), undefined);
});

test('isolated docs never share the default cleanup target with workspace deliveries', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), sourcePath = join(base, 'docs');
  await mkdir(join(sourcePath, 'notes'), { recursive: true });
  await writeFile(join(sourcePath, 'notes', 'source.md'), 'source');
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const { id: workspaceId, rootPath } = await call<WorkspaceDetailData>('workspaces.create',
    { name: 'Docs', targets: [{ sourcePath }], storageParentDir: join(base, 'managed') });
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const defaults = (plan: WorkspaceCleanupInspectResponse) => plan.categories.flatMap(c => c.items.filter(i => i.defaultChecked).map(i => i.id));
  const execute = (plan: WorkspaceCleanupInspectResponse) => call('workspaces.cleanup.execute',
    { workspaceId, planRevision: plan.planRevision, itemIds: defaults(plan) });
  const delivery = join(rootPath, 'docs', '001.md');
  await mkdir(dirname(delivery), { recursive: true });
  await writeFile(delivery, 'delivery');
  const initial = await inspect();
  await execute(initial);
  assert.equal(await readFile(delivery, 'utf8'), 'delivery');
  assert.ok(!defaults(initial).includes('docs'));

  await call('workspaces.clone', { workspaceId, sourcePath, targetPath: 'packages/foo/docs' });
  const doc = (await readWorkspaceFile(rootPath))!;
  await writeWorkspaceFile(rootPath, { ...doc, clonedPaths: [...doc.clonedPaths!,
    { path: 'docs', clonedFrom: sourcePath, clonedAt: new Date().toISOString() }] });
  const before = await inspect();
  assert.deepEqual(defaults(before), ['packages/foo/docs']);
  await writeFile(join(rootPath, 'packages/foo/docs/notes/source.md'), 'edited');
  assert.deepEqual(defaults(await inspect()), []);
  await assert.rejects(execute(before), { details: { code: 'CLEANUP_PLAN_CHANGED' } });
});

test('W17-D1-01 registering a copy creates branches only in the copy', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), a = join(base, 'a'), b = join(base, 'b');
  await initFixtureRepo(join(a, 'app'));
  const call = await activate(t, home);
  await createWorkspace(home, { id: 'lab', name: 'Lab', rootPath: a, repos: [{ id: 'app', path: join(a, 'app') }] });
  await cp(a, b, { recursive: true });
  await call('workspaces.unregister', { workspaceId: 'lab' });
  await call('workspaces.registerExisting', { rootPath: b });
  await call('branches.create', { workspaceId: 'lab', repoId: 'app', name: 'only-b' });
  const branch = async (root: string) => (await git(join(root, 'app'), ['branch', '--list', 'only-b'])).trim();
  assert.deepEqual([await branch(a), await branch(b)], ['', 'only-b']);
});

test('W17-D1-02 export skips linked worktree pointers but keeps their contents', async t => {
  const base = await realpath(await temporary(t)), root = join(base, 'project'), repo = join(base, 'source');
  const target = join(base, 'export'), tree = 'worktrees/dev/app';
  await initFixtureRepo(repo);
  await git(repo, ['worktree', 'add', '-b', 'dev', join(root, tree)]);
  const result = await exportWorkspace(root, join(base, 'home'), ['worktrees'], target);
  assert.deepEqual(result.skipped, [tree + '/.git']);
  assert.deepEqual(await readdir(join(target, tree)), ['tracked.txt']);
  assert.equal(await git(join(root, tree), ['status', '--porcelain']), '');
});

test('rebinding a moved workspace remaps internal repositories and rolls back a failed registration update', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), sourcePath = join(base, 'app');
  await initFixtureRepo(sourcePath);
  const portError = unavailable('Port range unavailable.');
  const call = await activate(t, home, { ...host, async callCapability<T>(_: string, method: string) {
    if (method === 'workspace.services.save') throw portError;
    return [] as T;
  } });
  const { id: workspaceId, rootPath } = await call<WorkspaceDetailData>('workspaces.create',
    { name: 'Original', targets: [{ sourcePath }], storageParentDir: join(base, 'managed') });
  const moved = join(base, 'moved'), repo = join(moved, 'app');
  const doc = (await readWorkspaceFile(rootPath))!;
  await writeWorkspaceFile(rootPath, { ...doc, repos: [...doc.repos, { id: 'external', path: sourcePath }] });
  const record = { id: 'r', harness: 'local', harnessId: 'local', targetId: 'codex', nativeSessionId: 'thread',
    harnessDir: join(workspacePaths(rootPath).harness, 'dev', 'codex'), createdAt: new Date().toISOString(),
    'x-vortex': { cwd: join(rootPath, 'app') } };
  await writeSessionIndex(rootPath, 'dev', { specVersion: '1', current: 'r', records: [record] });
  await rename(rootPath, moved);
  const update = (extra = {}) => call<WorkspaceDetailData>('workspaces.update', { workspaceId, rootPath: moved, ...extra });
  const original = await readResource(home, 'workspace', workspaceId);
  await assert.rejects(update({ name: 'Renamed', portRange: { start: 44000, end: 44020 } }), portError);
  assert.deepEqual(await readResource(home, 'workspace', workspaceId), original);
  assert.deepEqual((await readSessionIndex(moved, 'dev'))!.records, [record]);
  assert.equal((await readWorkspaceFile(moved))!.repos[0].path, join(moved, 'app'));
  await rename(repo, repo + '-away');
  await assert.rejects(update(), { code: 'NOT_FOUND' });
  await rename(repo + '-away', repo);
  const saved = await update();
  assert.deepEqual(saved.workspace.repos.map(r => r.path), [repo, sourcePath]);
  assert.deepEqual((await readSessionIndex(moved, 'dev'))!.records, [{ ...record,
    harnessDir: join(workspacePaths(moved).harness, 'dev', 'codex'), 'x-vortex': { cwd: 'app' } }]);
  assert.equal((await readWorkspaceFile(moved))!.repos[0].path, repo);
  assert.deepEqual((await call<{ branches: string[] }>('branches.list', { workspaceId, repoId: 'app' })).branches, ['main']);
});

test('multi-target isolated-copy preserves relative symlinks between sibling repos under the same parent while rejecting forbidden escapes', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), storageParentDir = join(base, 'managed');
  const groupDir = join(base, 'rc');
  const coreRepo = join(groupDir, 'vortex-of-ai'), appRepo = join(groupDir, 'path-of-ai');
  const outsideFile = join(base, 'outside.txt');
  await mkdir(join(coreRepo, 'packages', 'ui'), { recursive: true });
  await mkdir(join(appRepo, 'node_modules', '@hikoo-core'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(coreRepo, 'packages', 'ui', 'index.js'), 'export const ok = true;\n');
  await writeFile(join(appRepo, 'README.md'), '# app\n');
  await writeFile(outsideFile, 'secret\n');
  for (const repo of [coreRepo, appRepo]) {
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await git(repo, ['config', 'user.name', 'Test']);
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', 'init']);
  }
  await symlink('../../../vortex-of-ai/packages/ui', join(appRepo, 'node_modules', '@hikoo-core', 'ui'));
  const call = await activate(t, home);
  const { rootPath } = await call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'MultiRepo',
    targets: [{ sourcePath: coreRepo }, { sourcePath: appRepo }],
    targetMode: 'isolated-copy',
    storageParentDir,
  });
  const linked = await realpath(join(rootPath, 'path-of-ai', 'node_modules', '@hikoo-core', 'ui', 'index.js'));
  assert.equal(linked, join(rootPath, 'vortex-of-ai', 'packages', 'ui', 'index.js'));

  // A symlink escaping above the sibling parent (or into Hikoo home) must still be rejected.
  const badRepo = join(groupDir, 'bad-repo');
  await mkdir(badRepo, { recursive: true });
  await symlink('../../outside.txt', join(badRepo, 'escape'));
  await assert.rejects(call('workspaces.create', {
    name: 'Escaping',
    targets: [{ sourcePath: badRepo }],
    targetMode: 'isolated-copy',
    storageParentDir,
  }), /escaping its directory/);
});

test('in-place and old workspaces keep original content out of cleanup and multi-target mounts record write scope', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home'), source = join(base, 'source');
  await mkdir(source);
  await git(source, ['init', '-q']);
  await writeFile(join(source, '.gitignore'), '.hikoo/\n');
  const originals = ['node_modules', 'dist', 'docs', 'artifacts'];
  for (const dir of originals) {
    await mkdir(join(source, dir));
    await writeFile(join(source, dir, 'keep.txt'), 'original');
  }
  const call = await activate(t, home);
  const { id: workspaceId, rootPath } = await call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'Original', targets: [{ sourcePath: source }], targetMode: 'in-place',
  });
  assert.equal(rootPath, source);
  const document = (await readWorkspaceFile(rootPath))!;
  assert.deepEqual(document.repos, [{ id: 'source', path: source }]);
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  for (const ownership of ['in-place', 'unknown'] as const) {
    if (ownership === 'unknown') await writeWorkspaceFile(rootPath, { ...document, ownership: undefined });
    const plan = await inspect();
    assert.equal(plan.ownership, ownership);
    assert.equal(plan.hikooManagedReclaimBytes, 0);
    assert.ok(plan.categories.every(category => category.items.every(item => !originals.includes(item.id) || !item.selectable)));
    const executed = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
      workspaceId, planRevision: plan.planRevision, itemIds: originals, confirmRiskyIds: originals,
    });
    assert.deepEqual(executed.trashed, []);
  }
  for (const dir of originals) assert.equal(await readFile(join(source, dir, 'keep.txt'), 'utf8'), 'original');

  const gitTarget = join(base, 'repo'), ordinary = join(base, 'project-files');
  await Promise.all([mkdir(gitTarget), mkdir(ordinary)]);
  await git(gitTarget, ['init', '-q']);
  const mounted = await call<{ rootPath: string }>('workspaces.create', {
    name: 'Mounts', targetMode: 'in-place', storageParentDir: join(base, 'managed'),
    targets: [{ sourcePath: gitTarget }, { sourcePath: ordinary }],
  });
  const multi = await readWorkspaceFile(mounted.rootPath);
  assert.deepEqual([multi?.ownership, multi?.repos[0]?.path, multi?.sandbox?.extraWritePaths, multi?.mountedPaths, multi?.clonedPaths],
    ['managed', gitTarget, [ordinary], [ordinary], undefined]);
  for (const path of [gitTarget, ordinary]) await assert.rejects(lstat(join(path, '.hikoo')), { code: 'ENOENT' });
  const ordinaryChild = join(ordinary, 'nested');
  await mkdir(ordinaryChild);
  const overlap = await call<WorkspaceInspectTargetsResult>('workspaces.inspectTargets', { paths: [ordinaryChild], mode: 'in-place' });
  assert.equal(overlap.errors[0]?.code, 'TARGET_ALREADY_REGISTERED');
  await assert.rejects(call('workspaces.create', { name: 'Nested', rootPath: ordinaryChild }),
    error => isVortexError(error) && error.details?.code === 'TARGET_ALREADY_REGISTERED');
  await assert.rejects(call('workspaces.create', { name: 'From mounted repo', storageParentDir: gitTarget }), /registered workspace/);
  assert.equal(await readWorkspaceFile(ordinaryChild), undefined);
  assert.deepEqual(await readdir(gitTarget), ['.git']);
});

test('cleanup blocks active ordinary target copies and releases them after the workspace is idle', async t => {
  const base = await realpath(await temporary(t)), home = join(base, 'home');
  const notes = join(base, 'notes'), buildNamed = join(base, 'artifacts'), trash = join(base, 'trash');
  for (const source of [notes, buildNamed]) {
    await mkdir(source);
    await writeFile(join(source, 'keep.txt'), 'original');
  }
  let busy = true;
  const call = await activate(t, home, trashBridge(home, trash, {
    ...host, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
      if (method === 'sessions.activeInWorkspace') return (busy && params?.includePending ? [{ memberId: 'lead', recordId: 'pending' }] : []) as T;
      return host.callCapability<T>(capability, method, params);
    },
  }));
  const { id: workspaceId, rootPath } = await call<{ id: string; rootPath: string }>('workspaces.create', {
    name: 'Copies', storageParentDir: join(base, 'managed'), targets: [{ sourcePath: notes }, { sourcePath: buildNamed }],
  });
  const doc = await readWorkspaceFile(rootPath);
  const clone = doc?.clonedPaths?.find(row => row.clonedFrom === notes);
  assert.ok(clone);
  assert.ok(doc?.clonedPaths?.some(row => row.clonedFrom === buildNamed && row.path !== 'artifacts'));
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const execute = (planRevision: string) => call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute',
    { workspaceId, planRevision, itemIds: [clone.path] });
  const plan = await inspect();
  const blocked = plan.categories.flatMap(category => category.items).find(row => row.id === clone.path);
  assert.deepEqual([blocked?.selectable, blocked?.defaultChecked, blocked?.reasonCode], [false, false, 'ACTIVE_SESSION']);
  assert.equal(plan.hikooManagedReclaimBytes, 0);
  assert.equal((await execute(plan.planRevision)).skipped[0]?.code, 'IN_USE');
  assert.equal(await readFile(join(rootPath, clone.path, 'keep.txt'), 'utf8'), 'original');
  busy = false;
  assert.deepEqual((await execute((await inspect()).planRevision)).trashed.map(row => row.id), [clone.path]);
  assert.equal(await readFile(join(notes, 'keep.txt'), 'utf8'), 'original');
});

test('archiving, unregistering and archive cleanup reclaim services before removing the registration', async t => {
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
  await assert.rejects(service.update({ workspaceId: 'settings', archived: true }), /Core unavailable/);
  assert.notEqual((await readWorkspaceFile(join(base, 'settings')))?.archived, true);
  assert.equal((await service.update({ workspaceId: 'settings', archived: false })).archived, false);
  assert.deepEqual(await service.unregister({ workspaceId: 'settings' }), { removed: true });
  const cleanup = new WorkspaceCleanup(service, { isRunning: () => false, suspend() {}, release() {}, forget() {} });
  const plan = await cleanup.inspect('cleanup');
  const result = await cleanup.execute({ workspaceId: 'cleanup', planRevision: plan.planRevision, itemIds: ['.hikoo'], confirmChatArchive: true });
  assert.equal(result.unregistered, true);
  for (const id of ['settings', 'cleanup']) await assert.rejects(readResource(home, 'workspace', id), { code: 'ENOENT' });
  assert.deepEqual(calls, ['settings', 'settings', 'cleanup'].map(workspaceId => ({
    capability: 'hikoo.core', params: { workspaceId, releaseAllPorts: true }, registered: true,
  })));
  assert.equal(warnings.length, 2);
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
  assert.deepEqual(stops, [{ capability: 'hikoo.core', params: { workspaceId, releaseAllPorts: true }, archived: undefined, lifecycle: 'active' }]);
  assert.equal((await readGroup(root))?.lifecycle, 'completed');
});

test('Library archives through the groups provider or stops standalone services before committing', async t => {
  for (const installed of [true, false]) {
    await t.test(installed ? 'group plugin' : 'standalone', async t => {
      const base = await realpath(await temporary(t)), home = join(base, 'home'), root = join(base, 'workspace');
      const workspaceId = 'lab';
      await mkdir(root);
      await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
      let active = true, failStop = true;
      let confirmedCalls = 0, serviceStops = 0;
      const call = await activate(t, home, { ...host,
        listCapabilityProviders: capability => installed && capability === 'groups'
          ? [{ pluginId: 'hikoo.as-ai-has-written', capability: { name: capability, version: 1 } }] : [],
        async callCapability<T>(capability: string, method: string,
        params?: Record<string, unknown>, options?: { pluginId?: string }) {
        if (method === 'sessions.activeInWorkspace') {
          return (active && params?.includePending === true ? [{ recordId: 'open', memberId: 'lead' }] : []) as T;
        }
        if (method === 'workspaces.setArchived') {
          const stopActive = params?.stopActive === true;
          assert.deepEqual([capability, params, options?.pluginId], ['groups', { workspaceId, archived: true, ...(stopActive && { stopActive }) }, 'hikoo.as-ai-has-written']);
          if (!installed) throw notFound('No provider', { capability });
          if (active && !stopActive) throw failedPrecondition('Workspace still has a pending session.', { code: 'WORKSPACE_ACTIVE_SESSIONS' });
          confirmedCalls += Number(stopActive);
          if (failStop) throw new Error('Session stop failed');
          active = false;
          await call('workspaces.updateSandbox', { workspaceId, sandbox: { allowedLocalPorts: [5432] } }, groups);
          await writeWorkspaceFile(root, { ...(await readWorkspaceFile(root))!, archived: true });
          return { workspaceId, archived: true } as T;
        }
        if (method === 'workspace.services.stop') {
          serviceStops++;
          assert.notEqual((await readWorkspaceFile(root))?.archived, true);
          if (failStop) throw new Error('Service stop failed');
        }
        return host.callCapability<T>(capability, method, params, options);
      } });
      const archive = (stopActive?: boolean) => call('workspaces.update', { workspaceId, archived: true, stopActive });
      await assert.rejects(archive(), error => isVortexError(error) && error.details?.code === 'WORKSPACE_ACTIVE_SESSIONS');
      if (!installed) active = false;
      await assert.rejects(archive(true), /stop failed/);
      assert.notEqual((await readWorkspaceFile(root))?.archived, true);
      failStop = false;
      await archive(true);
      assert.equal((await readWorkspaceFile(root))?.archived, true);
      if (installed) assert.deepEqual((await readWorkspaceFile(root))?.sandbox?.allowedLocalPorts, [5432]);
      assert.deepEqual([confirmedCalls, serviceStops], installed ? [2, 0] : [0, 2]);
      await call('workspaces.update', { workspaceId, archived: false });
      await archive();
      assert.equal((await readWorkspaceFile(root))?.archived, true);
      assert.equal(serviceStops, installed ? 0 : 3);
    });
  }
});

test('F-07 Library confirms restoration of a grouped workspace with the groups provider', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const workspaceId = 'lab', pluginId = 'hikoo.as-ai-has-written';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const group = { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed' as const,
    members: [{ id: 'lead', name: 'Lead', role: 'lead', harness: 'local' }] };
  await writeGroup(root, group);
  const workspace = { ...(await readWorkspaceFile(root))!, archived: true };
  await writeWorkspaceFile(root, workspace);
  const progressFile = join(workspacePaths(root).hikoo, 'progress.json');
  const progress = { status: 'completed', title: 'Release', summary: 'Delivered', steps: [{ title: 'Review' }] };
  await writeFile(progressFile, JSON.stringify(progress));
  let validReply = true;
  const calls: unknown[] = [];
  const call = await activate(t, home, { ...host,
    listCapabilityProviders: name => name === 'groups' ? [{ pluginId, capability: { name, version: 1 } }] : [],
    async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>, options?: { pluginId?: string }) {
      if (method !== 'workspaces.setArchived') return host.callCapability<T>(capability, method, params, options);
      calls.push([capability, params, options?.pluginId]);
      if (!validReply) return { workspaceId: 'different', archived: false } as T;
      await writeWorkspaceFile(root, { ...workspace, archived: false });
      await writeGroup(root, { ...group, lifecycle: 'active' });
      await writeFile(progressFile, JSON.stringify({ ...progress, status: 'in_progress' }));
      return { workspaceId, archived: false } as T;
    },
  });
  const input = { workspaceId, archived: false, description: 'Restored' };
  const restored = await call<WorkspaceDetailData>('workspaces.update', input);
  assert.deepEqual(calls, [['groups', { workspaceId, archived: false }, pluginId]]);
  assert.deepEqual([restored.archived, restored.group?.lifecycle, restored.workspace.description], [false, 'active', 'Restored']);
  assert.deepEqual(JSON.parse(await readFile(progressFile, 'utf8')), { ...progress, status: 'in_progress' });

  await writeGroup(root, group);
  await writeWorkspaceFile(root, workspace);
  await writeFile(progressFile, JSON.stringify(progress));
  validReply = false;
  await assert.rejects(call('workspaces.update', input), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual(await readWorkspaceFile(root), workspace);
  assert.equal((await readGroup(root))?.lifecycle, 'completed');
  assert.deepEqual(JSON.parse(await readFile(progressFile, 'utf8')), progress);
});

test('F-07 Library local restoration updates only completed progress files inside the workspace', async t => {
  const base = await realpath(await temporary(t, tmpdir())), root = join(base, 'workspace'), home = join(base, 'home');
  const workspaceId = 'lab', pluginId = 'hikoo.as-ai-has-written';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const group = { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed' as const,
    members: [{ id: 'lead', name: 'Lead', role: 'lead', harness: 'local' }] };
  const workspace = { ...(await readWorkspaceFile(root))!, archived: true };
  const rearchive = async () => {
    await writeWorkspaceFile(root, workspace);
    await writeGroup(root, group);
  };
  const call = await activate(t, home, { ...host,
    listCapabilityProviders: name => name === 'groups' ? [{ pluginId, capability: { name, version: 1 } }] : [],
    async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>, options?: { pluginId?: string }) {
      if (method === 'workspaces.setArchived') throw notFound('Provider unmounted', { capability });
      return host.callCapability<T>(capability, method, params, options);
    },
  });
  const restore = () => call('workspaces.update', { workspaceId, archived: false });
  const progressFile = join(workspacePaths(root).hikoo, 'progress.json');
  const updatedAt = new Date(0).toISOString();
  const progress = { status: 'completed', title: 'Release', summary: 'Delivered', items: [{ title: 'Review', done: true }], updatedAt };
  await rearchive();
  await writeFile(progressFile, JSON.stringify(progress));
  await restore();
  assert.deepEqual([(await readWorkspaceFile(root))?.archived, (await readGroup(root))?.lifecycle], [false, 'active']);
  const { updatedAt: restoredAt, ...restored } = JSON.parse(await readFile(progressFile, 'utf8'));
  assert.deepEqual(restored, { status: 'in_progress', title: progress.title, summary: progress.summary, items: progress.items });
  assert.ok(Date.parse(restoredAt) > Date.parse(updatedAt));

  await rearchive();
  const paused = { ...progress, status: 'paused' };
  await writeFile(progressFile, JSON.stringify(paused));
  await restore();
  assert.deepEqual(JSON.parse(await readFile(progressFile, 'utf8')), paused);
  await rm(progressFile);
  await rearchive();
  await restore();
  await assert.rejects(lstat(progressFile), { code: 'ENOENT' });

  await rearchive();
  const outside = join(base, 'outside.json');
  await writeFile(outside, JSON.stringify(progress));
  await symlink(outside, progressFile);
  await restore();
  assert.equal((await lstat(progressFile)).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(await readFile(outside, 'utf8')), progress);
});

test('B10 a failed offline restore with tags preserves all three files and can be retried', async t => {
  const base = await realpath(await temporary(t, tmpdir())), root = join(base, 'workspace'), home = join(base, 'home');
  const workspaceId = 'lab', pluginId = 'hikoo.as-ai-has-written';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  await writeWorkspaceFile(root, { ...(await readWorkspaceFile(root))!, archived: true });
  await writeGroup(root, { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed',
    members: [{ id: 'lead', name: 'Lead', role: 'lead', harness: 'local' }] });
  const { hikoo, workspace, group } = workspacePaths(root), progressFile = join(hikoo, 'progress.json');
  const progress = { status: 'completed', title: 'Release', items: [{ title: 'Review', done: true }], updatedAt: new Date(0).toISOString() };
  await writeFile(progressFile, JSON.stringify(progress));
  const readFiles = () => Promise.all([workspace, group, progressFile].map(file => readFile(file, 'utf8')));
  const archived = await readFiles();
  let tagsUnavailable = true;
  const call = await activate(t, home, { ...host,
    listCapabilityProviders: name => name === 'groups' ? [{ pluginId, capability: { name, version: 1 } }] : [],
    async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>, options?: { pluginId?: string }) {
      if (method === 'workspaces.setArchived') throw notFound('Provider unmounted', { capability });
      if (method === 'tags.set') {
        if (tagsUnavailable) throw new Error('Tag write failed');
        return params?.tags as T;
      }
      return host.callCapability<T>(capability, method, params, options);
    },
  });
  const restore = () => call<WorkspaceDetailData>('workspaces.update', { workspaceId, archived: false, userTags: ['demo'] });
  await assert.rejects(restore(), /Tag write failed/);
  assert.deepEqual(await readFiles(), archived);

  tagsUnavailable = false;
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const originalRename = rename;
  const fault = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === progressFile) throw Object.assign(new Error('Progress write failed'), { code: 'EIO' });
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(restore(), /Progress write failed/);
    assert.deepEqual(await readFiles(), archived);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }

  const restored = await restore();
  assert.deepEqual([restored.archived, restored.group?.lifecycle, restored.userTags], [false, 'active', ['demo']]);
  assert.deepEqual([(await readWorkspaceFile(root))?.archived, (await readGroup(root))?.lifecycle], [false, 'active']);
  const { updatedAt, ...saved } = JSON.parse(await readFile(progressFile, 'utf8'));
  const { updatedAt: before, ...original } = progress;
  assert.deepEqual(saved, { ...original, status: 'in_progress' });
  assert.ok(Date.parse(updatedAt) > Date.parse(before));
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
  const { id: workspaceId } = await createWorkspace(home, { name: 'Lab', rootPath: root, ownership: 'managed',
    repos: [{ id: 'app', path: repo }, { id: 'original', path: original }] });
  const selection = { workspaceId, memberId: 'subagent-dev', repoId: 'app' };
  await assert.rejects(service.branch({ ...selection, name: 'bad branch' }), {
    code: 'INVALID_ARGUMENT', message: 'Invalid Git branch name.', details: { code: 'INVALID_BRANCH_NAME', name: 'bad branch' },
  });
  await service.branch({ ...selection, name: 'feature' });
  await assert.rejects(service.branch({ ...selection, name: 'feature' }), {
    code: 'FAILED_PRECONDITION', details: { code: 'GIT_BRANCH_EXISTS', name: 'feature' },
  });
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
  let active: { memberId: string; recordId: string; cwd: string }[] = [];
  const call = await activate(t, service.home, { async callCapability(...args: unknown[]) {
    if (args[1] === 'sessions.activeInWorkspace') {
      assert.equal((args[2] as { includePending?: boolean }).includePending, true);
      return active;
    }
    forwarded.push(args); return { opened: true };
  } } as unknown as PluginHostBridge);
  await assert.rejects(call('worktrees.create', { ...selection, branch: 'feature', clonePaths: [' '] }), {
    code: 'INVALID_ARGUMENT', details: { code: 'INVALID_CLONE_PATH', path: ' ', reason: 'empty' },
  });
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
  assert.deepEqual((await service.worktrees(selection)).find(row => row.path === tree.path)?.changes, ['local-drafts/notes.txt']);
  const blockedByDraft = (error: unknown) => {
    if (!isVortexError(error)) return false;
    assert.deepEqual(error.details?.dirtyWorktrees, [{ ...worktree, path: tree.path, files: ['local-drafts/notes.txt'] }]);
    return true;
  };
  await assert.rejects(service.unregister({ workspaceId }), blockedByDraft);
  await assert.rejects(service.removeWorktree(selection), /uncommitted files/);
  await rm(untrackedDir, { recursive: true });
  for (const [file, content] of [['source.txt', 'source'], ['cache/data.bin', 'cache']]) {
    assert.equal(await readFile(join(tree.path, file), 'utf8'), content);
    await writeFile(join(tree.path, file), 'edited');
    assert.equal(await readFile(join(repo, file), 'utf8'), content);
  }
  await assert.rejects(service.unregister({ workspaceId }), /未提交的工作树/);
  await assert.rejects(service.removeWorktree(selection), /uncommitted files/);
  assert.equal(await readFile(join(tree.path, 'source.txt'), 'utf8'), 'edited');
  await assert.rejects(service.removeWorktree({ workspaceId, memberId: 'owner', repoId: 'original' }), /Registered repository/);
  const ledger = relayThreadPaths(root, 'thread'), saveRun = (status: string) => writeFile(ledger.subagents, JSON.stringify([{ id: 'run', status, worktreeMemberId: selection.memberId, repoId: selection.repoId }]));
  await mkdir(ledger.dir, { recursive: true }); await saveRun('running');
  for (const attempt of [() => service.unregister(selection), () => service.removeWorktree(selection)]) await assert.rejects(attempt, error => isVortexError(error) && error.details?.code === 'RELAY_ACTIVE');
  await saveRun('completed');
  await assert.rejects(call('worktrees.remove', { ...selection, memberId: 'dev' }, groups), { code: 'NOT_FOUND' });
  await git(tree.path, ['restore', 'source.txt']);
  active = [{ memberId: 'other-seat', recordId: 'pending-record', cwd: join(tree.path, 'nested') }];
  await assert.rejects(call('worktrees.remove', selection, groups), /工作目录占用/);
  active = [{ memberId: selection.memberId, recordId: 'at-workspace-root', cwd: root }];
  assert.deepEqual(await call('worktrees.remove', selection, groups), { removed: true });
  const disposable = await service.worktree({ ...selection, memberId: 'cleanup-check', branch: 'feature' });
  // Git for Windows writes forward slashes for every registration, including prunable worktrees.
  const disposableRegistration = 'worktree ' + disposable.path.split(sep).join('/');
  const readDisposableRegistration = async () =>
    (await git(repo, ['worktree', 'list', '--porcelain', '-z'], { requireCompleteOutput: true }))
      .split('\0\0').find(record => record.split('\0', 1)[0] === disposableRegistration);
  assert.ok(await readDisposableRegistration(), 'Expected the disposable worktree to be registered before cleanup.');

  const cleanup = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const plan = await cleanup<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const item = relative(root, disposable.path).split(sep).join('/');
  const request = { workspaceId, planRevision: plan.planRevision, itemIds: [item] };
  const unconfirmed = await cleanup<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', request);
  assert.deepEqual(unconfirmed.skipped.map(row => [row.id, row.reasonCode]), [[item, 'RISK_UNCONFIRMED']]);
  assert.ok(await readDisposableRegistration());
  assert.equal(await readFile(join(disposable.path, 'source.txt'), 'utf8'), 'source');
  const result = await cleanup<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', { ...request, confirmRiskyIds: [item] });
  assert.deepEqual(result.trashed.map(row => row.id), [item], JSON.stringify(result.skipped));
  await assert.rejects(lstat(disposable.path), { code: 'ENOENT' });
  assert.equal(await readDisposableRegistration(), undefined, 'Git still registers the disposable worktree after cleanup.');
  await assert.rejects(readFile(join(tree.path, 'source.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(base, 'trash', '0', 'source.txt'), 'utf8'), 'source');
  assert.equal(await readFile(join(original, 'source.txt'), 'utf8'), 'source');
  assert.equal(await readFile(join(repo, 'source.txt'), 'utf8'), 'source');
});

test('workspace creation and the group sandbox RPC save policy fields and clear an egress override', async t => {
  const base = await temporary(t), home = join(base, 'home'), root = join(base, 'workspace'), more = join(base, 'more');
  await Promise.all([mkdir(root), mkdir(more)]);
  const call = await activate(t, home);
  await call('workspaces.create', { id: 'scope', name: 'Workspace', rootPath: root, sandbox: {
    fileScope: 'workspace-plus', extraWritePaths: [more], localPortMode: 'all-local',
    allowedLocalPorts: [5432], egressMode: 'offline', allowedDomains: ['example.org'],
  } });
  assert.deepEqual((await readWorkspaceFile(root))?.sandbox, {
    enabled: true, fileScope: 'workspace-plus', extraWritePaths: [await realpath(more)], localPortMode: 'all-local',
    allowedLocalPorts: [5432], egressMode: 'offline', allowedDomains: ['example.org'],
  });
  await assert.rejects(call('workspaces.updateSandbox', { workspaceId: 'scope', name: 'No rename', sandbox: {} }, groups),
    { code: 'INVALID_ARGUMENT' });
  await call('workspaces.updateSandbox', { workspaceId: 'scope', sandbox: { fileScope: 'full-machine', egressMode: null } }, groups);
  const saved = await readWorkspaceFile(root);
  assert.deepEqual([saved?.name, saved?.sandbox?.fileScope, saved?.sandbox?.enabled, saved?.sandbox?.egressMode,
    saved?.sandbox?.allowedLocalPorts], ['Workspace', 'full-machine', false, undefined, [5432]]);
  await call('workspaces.update', { workspaceId: 'scope', sandbox: { enabled: true } });
  assert.equal((await readWorkspaceFile(root))?.sandbox?.enabled, true);
});

async function initFixtureRepo(path: string) {
  await mkdir(path, { recursive: true });
  await git(path, ['init', '-q', '-b', 'main']);
  await writeFile(join(path, 'tracked.txt'), 'initial');
  await git(path, ['add', 'tracked.txt']);
  await git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Initial']);
}

test('W4-02 switching file scope clears offline write paths while workspace-plus still validates them', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home');
  const root = join(base, 'workspace'), external = join(base, 'ext-drive', 'cache'), workspaceId = 'lab';
  useTrashFixtureHome(t, base);
  await mkdir(root);
  await mkdir(external, { recursive: true });
  const call = await activate(t, home);
  await call('workspaces.create', { id: workspaceId, name: 'Lab', rootPath: root, sandbox: {
    fileScope: 'workspace-plus', extraWritePaths: [external],
  } });
  await rename(dirname(external), join(base, 'offline-drive'));
  const error = { code: 'INVALID_ARGUMENT', details: { code: 'SANDBOX_WRITE_PATH_MISSING', path: external } };
  await assert.rejects(call('workspaces.update', { workspaceId, sandbox: { fileScope: 'workspace-plus', extraWritePaths: [external] } }), error);
  await call('workspaces.update', { workspaceId, sandbox: { fileScope: 'workspace', extraWritePaths: [external] } });
  const sandbox = () => readWorkspaceFile(root).then(doc => [doc?.sandbox?.fileScope, doc?.sandbox?.extraWritePaths]);
  assert.deepEqual(await sandbox(), ['workspace', []]);
  await rename(join(base, 'offline-drive'), dirname(external));
  await call('workspaces.updateSandbox', { workspaceId, sandbox: { fileScope: 'workspace-plus', extraWritePaths: [external] } }, groups);
  await rename(dirname(external), join(base, 'offline-drive'));
  await call('workspaces.updateSandbox', { workspaceId, sandbox: { fileScope: 'full-machine' } }, groups);
  assert.deepEqual(await sandbox(), ['full-machine', []]);
});

test('W4-28 a clean pushed clone is risky while it contains a stash', async t => {
  const base = await temporary(t, tmpdir()), home = join(base, 'home'), root = join(base, 'workspace');
  const source = join(base, 'source'), path = join(root, 'copy'), workspaceId = 'lab';
  useTrashFixtureHome(t, base);
  await initFixtureRepo(source);
  await git(source, ['remote', 'add', 'origin', source]);
  await git(source, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await git(source, ['branch', '--set-upstream-to=origin/main', 'main']);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const call = await activate(t, home);
  await call('workspaces.clone', { workspaceId, sourcePath: source, targetPath: 'copy' });
  await writeFile(join(path, 'draft.txt'), 'only stashed here');
  await git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'stash', 'push', '-qu']);
  assert.equal(await git(path, ['status', '--porcelain']), '');
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const item = (plan: WorkspaceCleanupInspectResponse) => plan.categories.find(row => row.id === 'clonedRepos')?.items[0];
  const risky = await inspect();
  assert.deepEqual([item(risky)?.defaultChecked, item(risky)?.requiresConfirm, item(risky)?.risk?.hasStash,
    item(risky)?.risk?.unpushedCount], [false, true, true, 0]);
  const result = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
    workspaceId, planRevision: risky.planRevision, itemIds: ['copy'],
  });
  assert.equal(result.skipped[0]?.reasonCode, 'RISK_UNCONFIRMED');
  await git(path, ['stash', 'drop', '-q']);
  const safe = await inspect();
  assert.equal(item(safe)?.defaultChecked, true);
  assert.notEqual(safe.planRevision, risky.planRevision);
});

test('W4-29 restoring a trashed linked worktree preserves its staged and untracked files', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'Lab Workspace');
  const repo = join(base, 'Repo With Spaces'), trash = join(base, 'trash'), workspaceId = 'lab';
  useTrashFixtureHome(t, base);
  const relativePath = 'worktrees/dev/app', path = join(root, relativePath), marker = join(path, '.git');
  await initFixtureRepo(repo);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
  await git(repo, ['worktree', 'add', '-qb', 'review', path]);
  await writeFile(join(path, 'staged.txt'), 'stage me');
  await git(path, ['add', 'staged.txt']);
  await writeFile(join(path, 'work.txt'), 'leave untracked');
  const head = await git(path, ['rev-parse', 'HEAD']);
  const status = await git(path, ['status', '--porcelain']);
  const diff = await git(path, ['diff', '--cached']);
  const pointer = await readFile(marker, 'utf8');
  const registrations = () => git(repo, ['worktree', 'list', '--porcelain']);
  const registered = await registrations();
  let trashAvailable = false;
  const bridge = trashBridge(home, trash);
  const call = await activate(t, home, { ...bridge, callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    if (method === 'locations.trashItem' && !trashAvailable)
      return Promise.reject(notSupported('Trash unavailable', { code: DETAIL_CODES.TRASH_UNAVAILABLE }));
    return bridge.callCapability<T>(capability, method, params);
  } });
  const execute = async () => {
    const { planRevision } = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
    return call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
      workspaceId, planRevision, itemIds: [relativePath], confirmRiskyIds: [relativePath],
    });
  };
  await assert.rejects(execute(), { details: { code: DETAIL_CODES.TRASH_UNAVAILABLE } });
  assert.equal(await readFile(marker, 'utf8'), pointer);
  assert.equal(await registrations(), registered);
  assert.equal(await git(path, ['diff', '--cached']), diff);
  assert.equal((await readdir(path)).some(name => name.startsWith('.git.hikoo-stage-')), false);
  trashAvailable = true;
  assert.deepEqual((await execute()).trashed.map(row => row.id), [relativePath]);
  assert.doesNotMatch(await registrations(), /refs\/heads\/review/);
  await git(repo, ['checkout', '-q', 'review']);
  await writeFile(join(repo, 'tracked.txt'), 'main repo advanced');
  await git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qam', 'Advance review']);
  assert.notEqual(await git(repo, ['rev-parse', 'HEAD']), head);
  await rename(join(trash, '0'), path);
  assert.equal(await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD\n');
  assert.equal(await git(path, ['rev-parse', 'HEAD']), head);
  assert.equal(await readFile(join(marker, '.hikoo-orig-head'), 'utf8'), 'ref: refs/heads/review\n');
  assert.equal(await readFile(join(marker, '.hikoo-orig-gitfile'), 'utf8'), pointer);
  assert.equal(await git(path, ['status', '--porcelain']), status);
  assert.equal(await git(path, ['diff', '--cached']), diff);
  assert.deepEqual(await call('worktrees.list', { workspaceId }), []);
  await assert.rejects(call('worktrees.openTerminal', { workspaceId, memberId: 'dev', repoId: 'app', harness: 'local' }), { code: 'NOT_FOUND' });
  await call('workspaces.update', { workspaceId, repos: [] });
  const request = { workspaceId, paths: [relativePath] };
  const error = await call('workspaces.files.trash', request).catch(error => error);
  assert.ok(isVortexError(error) && error.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
  const moved = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', {
    ...request, confirmDirtyGit: true, confirmToken: error.details.confirmToken,
  });
  assert.deepEqual(moved.trashed, [relativePath]);
});

test('BULL-01 a restored worktree keeps detached HEAD and staged blobs after the source prunes them', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'Lab Workspace');
  const repo = join(base, 'Repo With Spaces'), trash = join(base, 'trash'), workspaceId = 'lab';
  const item = 'worktrees/dev/app', path = join(root, item);
  useTrashFixtureHome(t, base);
  await initFixtureRepo(repo);
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
  await git(repo, ['worktree', 'add', '-q', '--detach', path, 'HEAD']);
  await writeFile(join(path, 'detached.txt'), 'reachable only from the detached HEAD\n');
  await git(path, ['add', 'detached.txt']);
  await git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Detached commit']);
  const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(path, 'tracked.txt'), 'only in the index\n');
  await git(path, ['add', 'tracked.txt']);
  await writeFile(join(path, 'tracked.txt'), 'worktree edits\n');
  await git(path, ['update-index', '--add', '--cacheinfo', `160000,${'f'.repeat(head.length)},gitlink`]);
  const blob = (await git(path, ['rev-parse', ':tracked.txt'])).trim();
  const diff = await git(path, ['diff', '--cached']);
  const status = await git(path, ['status', '-sb']);
  const call = await activate(t, home, trashBridge(home, trash));
  const { planRevision } = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const result = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
    workspaceId, planRevision, itemIds: [item], confirmRiskyIds: [item],
  });
  assert.deepEqual(result.trashed.map(row => row.id), [item]);
  assert.deepEqual(result.warnings, []);
  await git(repo, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all']);
  await git(repo, ['gc', '--prune=now']);
  await assert.rejects(git(repo, ['cat-file', '-e', head]));
  await assert.rejects(git(repo, ['cat-file', '-e', blob]));
  await rename(join(trash, '0'), path);
  assert.equal(await git(path, ['show', ':tracked.txt']), 'only in the index\n');
  assert.equal(await git(path, ['show', 'HEAD:detached.txt']), 'reachable only from the detached HEAD\n');
  assert.equal(await git(path, ['diff', '--cached']), diff);
  assert.equal(await git(path, ['status', '-sb']), status);
  assert.equal(await readFile(join(path, 'tracked.txt'), 'utf8'), 'worktree edits\n');
  await assert.rejects(lstat(join(path, '.git', 'commondir')), { code: 'ENOENT' });
  assert.equal(await readFile(join(path, '.git', 'objects', 'info', 'alternates'), 'utf8'), join(repo, '.git', 'objects') + '\n');
  const scope = await workspaceFileScope(new Workspaces(home, host), workspaceId);
  const restored = await scanWorkspaceGit(scope, new Map(), undefined, item);
  assert.equal(restored.find(row => row.path === path)?.kind, 'detached');
  await assert.rejects(call('workspaces.clone', { workspaceId, sourcePath: path, targetPath: 'snapshot-copy' }),
    { details: { code: 'TARGET_GIT_POINTER', path } });
});

test('BULL-05 both trash entry points release every branch when removing two worktrees from one repository', async t => {
  for (const entryPoint of ['cleanup', 'files'] as const) await t.test(entryPoint, async t => {
    const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
    const repo = join(base, 'repo'), workspaceId = 'lab';
    useTrashFixtureHome(t, base);
    await mkdir(root);
    await initFixtureRepo(repo);
    await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
    const branches = ['alpha', 'beta'], paths = branches.map(branch => `worktrees/${branch}/app`);
    for (const [index, path] of paths.entries()) await git(repo, ['worktree', 'add', '-qb', branches[index], join(root, path)]);
    const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
    if (entryPoint === 'cleanup') {
      const { planRevision } = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
      const result = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
        workspaceId, planRevision, itemIds: paths, confirmRiskyIds: paths,
      });
      assert.deepEqual(result.trashed.map(row => row.id), paths);
      assert.deepEqual(result.warnings, []);
    } else {
      const request = { workspaceId, paths };
      const confirm = await call('workspaces.files.trash', request).catch(error => error);
      assert.ok(isVortexError(confirm) && confirm.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
      const result = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', {
        ...request, confirmDirtyGit: true, confirmToken: confirm.details.confirmToken,
      });
      assert.deepEqual(result.trashed, paths);
      assert.deepEqual(result.skipped, []);
    }
    assert.doesNotMatch(await git(repo, ['worktree', 'list', '--porcelain']), /refs\/heads\/(alpha|beta)|prunable/);
    for (const branch of branches) await git(repo, ['checkout', '-q', branch]);
  });
});

test('BEAR-01 trash stages registered bare worktrees and warns for an unregistered external worktree', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repo = join(base, 'external'), bare = join(base, 'bare.git'), trash = join(base, 'trash'), workspaceId = 'lab';
  useTrashFixtureHome(t, base);
  await mkdir(root);
  await initFixtureRepo(repo);
  await git(base, ['clone', '-q', '--bare', repo, bare]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: bare }] });
  const registered = 'worktrees/dev/app', external = 'external-copy';
  await git(bare, ['worktree', 'add', '-qb', 'from-bare', join(root, registered)]);
  await git(repo, ['worktree', 'add', '-qb', 'from-external', join(root, external)]);
  const call = await activate(t, home, trashBridge(home, trash));
  const request = { workspaceId, paths: [registered, external] };
  const confirm = await call('workspaces.files.trash', request).catch(error => error);
  assert.ok(isVortexError(confirm) && confirm.details?.code === 'GIT_DIRTY_CONFIRM_REQUIRED');
  const result = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', {
    ...request, confirmDirtyGit: true, confirmToken: confirm.details.confirmToken,
  });
  assert.deepEqual(result.trashed, [external, registered]);
  assert.deepEqual(result.skipped.map(row => [row.path, row.reasonCode]), [[external, 'FAILED']]);
  assert.match(result.skipped[0]?.reason ?? '', /已移入废纸篓/);
  assert.match(await git(repo, ['worktree', 'list', '--porcelain']), /refs\/heads\/from-external/);
  assert.doesNotMatch(await git(bare, ['worktree', 'list', '--porcelain']), /refs\/heads\/from-bare/);
  assert.ok((await lstat(join(trash, '0', '.git'))).isFile());
  assert.ok((await lstat(join(trash, '1', '.git'))).isDirectory());
  await rename(join(trash, '1'), join(root, registered));
  assert.equal(await git(join(root, registered), ['status', '--porcelain']), '');
});

test('BEAR-02 a workspace occupied during service reclaim never stages its Git directory', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repo = join(base, 'repo'), workspaceId = 'lab', item = 'worktrees/dev/app', path = join(root, item);
  useTrashFixtureHome(t, base);
  await mkdir(root);
  await initFixtureRepo(repo);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
  await git(repo, ['worktree', 'add', '-qb', 'review', path]);
  const before = await readFile(join(path, '.git'));
  let occupied = false;
  const markers: boolean[] = [];
  const bridge = { ...host, async callCapability<T>(_: string, method: string) {
    if (method === 'workspace.services.stop') occupied = true;
    if (occupied && method === 'sessions.activeInWorkspace') {
      markers.push((await lstat(join(path, '.git'))).isFile());
      return [{ recordId: 'pending', cwd: path }] as T;
    }
    assert.notEqual(method, 'locations.trashItem');
    return [] as T;
  } };
  const call = await activate(t, home, bridge);
  const { planRevision } = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const result = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
    workspaceId, planRevision, itemIds: [item], confirmRiskyIds: [item],
  });
  assert.deepEqual(result.skipped.map(row => [row.id, row.reasonCode]), [[item, 'ACTIVE_SESSION']]);
  assert.deepEqual(markers, [true]);
  assert.deepEqual(await readFile(join(path, '.git')), before);
});

test('W4-30 cloning nested external Git worktrees rejects the pointer and accepts a full repository', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const source = join(base, 'source'), repo = join(base, 'repo'), nested = join(source, 'nested-wt'), workspaceId = 'lab';
  await initFixtureRepo(repo);
  await mkdir(root);
  await mkdir(source);
  await git(repo, ['worktree', 'add', '-qb', 'review', nested]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const index = (await git(nested, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  const previous = await readFile(index);
  const call = await activate(t, home);
  const clone = () => call('workspaces.clone', { workspaceId, sourcePath: source, targetPath: 'copy' });
  await assert.rejects(clone(), { code: 'FAILED_PRECONDITION', details: { code: 'TARGET_GIT_POINTER', path: nested } });
  await assert.rejects(lstat(join(root, 'copy')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(index), previous);
  await git(repo, ['worktree', 'remove', nested]);
  await mkdir(join(nested, '.git'), { recursive: true });
  await writeFile(join(nested, '.git', 'commondir'), join(repo, '.git') + '\n');
  await assert.rejects(clone(), { code: 'FAILED_PRECONDITION', details: { code: 'TARGET_GIT_POINTER', path: nested } });
  await assert.rejects(lstat(join(root, 'copy')), { code: 'ENOENT' });
  await rm(nested, { recursive: true });
  await initFixtureRepo(join(source, 'standalone'));
  await clone();
  assert.equal(await git(join(root, 'copy', 'standalone'), ['status', '--porcelain']), '');
});

test('BULL-03 clone rewrites absolute links inside .git so new branches stay in the copy', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const source = join(base, 'source'), repo = join(source, 'nested'), refs = join(source, 'my-refs'), workspaceId = 'lab';
  await initFixtureRepo(repo);
  await rename(join(repo, '.git', 'refs'), refs);
  await symlink(refs, join(repo, '.git', 'refs'), 'dir');
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [] });
  const call = await activate(t, home);
  await call('workspaces.clone', { workspaceId, sourcePath: source, targetPath: 'copy' });
  const copy = join(root, 'copy', 'nested');
  await git(copy, ['branch', 'copy-only']);
  assert.equal(await git(repo, ['branch', '--list', 'copy-only']), '');
  assert.equal(await realpath(join(copy, '.git', 'refs')), join(root, 'copy', 'my-refs'));
});

test('W4-31 attached worktrees block repo ID reassignment and refuse to open stale checkouts', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repoA = join(base, 'repo-a'), repoB = join(base, 'repo-b'), alias = join(base, 'repo-a-alias');
  const path = join(root, 'worktrees', 'dev', 'app'), workspaceId = 'lab';
  await Promise.all([initFixtureRepo(repoA), initFixtureRepo(repoB)]);
  await mkdir(root);
  await symlink(repoA, alias, 'dir');
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [{ id: 'app', path: repoA }] });
  await git(repoA, ['worktree', 'add', '-qb', 'review', path]);
  const call = await activate(t, home);
  const mismatch = { code: 'FAILED_PRECONDITION', details: { code: 'REPO_WORKTREE_COMMON_DIR_MISMATCH', repoId: 'app', memberIds: ['dev'] } };
  const update = (repos: Array<{ id: string; path: string }>) => call('workspaces.update', { workspaceId, repos });
  const initial = await readWorkspaceFile(root);
  assert.ok(initial);
  await assert.rejects(update([{ id: 'app', path: repoB }]), mismatch);
  await assert.rejects(update([]), mismatch);
  assert.deepEqual(await readWorkspaceFile(root), initial);
  await update([{ id: 'app', path: alias }]);
  assert.equal((await readWorkspaceFile(root))?.repos[0]?.path, alias);
  const open = () => call('worktrees.openTerminal', { workspaceId, memberId: 'dev', repoId: 'app', harness: 'local' });
  await open();
  await writeWorkspaceFile(root, { ...initial, repos: [{ id: 'app', path: repoB }] });
  await assert.rejects(open(), mismatch);
});

test('BULL-08 an archive with a mismatched repository fails before stopping services', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repoA = join(base, 'repo-a'), repoB = join(base, 'repo-b'), workspaceId = 'lab';
  await Promise.all([initFixtureRepo(repoA), initFixtureRepo(repoB), mkdir(root)]);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [{ id: 'app', path: repoA }] });
  await git(repoA, ['worktree', 'add', '-qb', 'review', join(root, 'worktrees', 'dev', 'app')]);
  const stops: unknown[] = [];
  const call = await activate(t, home, { ...host, async callCapability<T>(_: string, method: string, params?: Record<string, unknown>) {
    if (method === 'workspace.services.stop') stops.push(params);
    return [] as T;
  } });
  await assert.rejects(call('workspaces.update', { workspaceId, archived: true, repos: [{ id: 'app', path: repoB }] }),
    { code: 'FAILED_PRECONDITION', details: { code: 'REPO_WORKTREE_COMMON_DIR_MISMATCH', repoId: 'app', memberIds: ['dev'] } });
  assert.deepEqual(stops, []);
  assert.equal((await readWorkspaceFile(root))?.repos[0].path, repoA);
});

test('BEAR-04 an unrelated worktree index failure does not prevent saving repository metadata', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repo = join(base, 'repo'), newRepo = join(base, 'new-repo'), workspaceId = 'lab';
  const path = join(root, 'worktrees', 'dev', 'app');
  await Promise.all([initFixtureRepo(repo), initFixtureRepo(newRepo), mkdir(root)]);
  const registered = { id: 'app', path: repo };
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, repos: [registered] });
  await git(repo, ['worktree', 'add', '-qb', 'review', path]);
  const index = (await git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  await writeFile(index, 'invalid index');
  await assert.rejects(git(path, ['status', '--porcelain']));
  const call = await activate(t, home);
  const added = { id: 'extra', path: newRepo };
  await call('workspaces.update', { workspaceId, repos: [registered, added] });
  assert.deepEqual((await readWorkspaceFile(root))?.repos, [registered, added]);
});

test('BULL-02 all cleanup entry points protect a cwd whose symlink exits its worktree', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repo = join(base, 'repo'), workspaceId = 'lab', item = 'worktrees/dev/app', path = join(root, item);
  const cwd = `${item}/api`;
  useTrashFixtureHome(t, base);
  await mkdir(join(root, 'shared'), { recursive: true });
  await initFixtureRepo(repo);
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
  await git(repo, ['worktree', 'add', '-qb', 'review', path]);
  await symlink('../../../shared', join(root, cwd), 'dir');
  await git(path, ['add', 'api']);
  await git(path, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'Track workdir link']);
  await git(repo, ['remote', 'add', 'origin', repo]);
  await git(repo, ['update-ref', 'refs/remotes/origin/review', 'review']);
  await git(repo, ['branch', '--set-upstream-to=origin/review', 'review']);
  const lead = { id: 'lead', name: 'Lead', role: 'lead', harness: 'local', cwd };
  const group = { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed', members: [lead] };
  await writeGroup(root, group);
  const bridge = trashBridge(home, join(base, 'trash'));
  const call = await activate(t, home, bridge);
  const plan = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const rows = plan.categories.flatMap(row => row.items);
  const selected = rows.find(row => row.id === item);
  assert.deepEqual([selected?.selectable, selected?.defaultChecked, selected?.reasonCode], [false, false, 'MEMBER_WORKDIR']);
  assert.ok(!rows.some(row => row.id === 'worktrees' || row.id === 'worktrees/dev'));
  const ancestors = ['worktrees', 'worktrees/dev', item];
  const execute = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
    workspaceId, planRevision: plan.planRevision, itemIds: ancestors, confirmRiskyIds: ancestors,
  });
  assert.deepEqual(execute.skipped.map(row => [row.id, row.reasonCode]), ancestors.map(path => [path, 'MEMBER_WORKDIR']));
  const trash = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: ancestors });
  assert.deepEqual(trash.skipped.map(row => [row.path, row.reasonCode]), ancestors.map(path => [path, 'MEMBER_WORKDIR']));
  const service = new Workspaces(home, bridge);
  const scope = await workspaceFileScope(service, workspaceId);
  await assert.rejects(moveWorkspaceItem(service, scope, 'worktrees/dev', []), { code: 'FORBIDDEN', details: { reasonCode: 'MEMBER_WORKDIR' } });
  const remove = { workspaceId, memberId: 'dev', repoId: 'app' };
  await assert.rejects(call('worktrees.remove', remove, groups),
    { code: 'FAILED_PRECONDITION', details: { reasonCode: 'MEMBER_WORKDIR', activeSessions: [] } });
  assert.equal(await realpath(join(root, cwd)), join(root, 'shared'));

  await writeGroup(root, { ...group, members: [{ ...lead, cwd: '.' }] });
  const active = await activate(t, home, { ...bridge, async callCapability<T>(capability: string, method: string, params?: Record<string, unknown>) {
    if (method === 'sessions.activeInWorkspace') return [{ recordId: 'pending', cwd: join(root, cwd) }] as T;
    return bridge.callCapability<T>(capability, method, params);
  } });
  await assert.rejects(active('worktrees.remove', remove, groups),
    error => isVortexError(error) && error.details?.reasonCode === 'ACTIVE_SESSION');
});

test('W4-32 completed groups still protect every enabled member workdir and its ancestors', async t => {
  const base = await realpath(await temporary(t, tmpdir())), home = join(base, 'home'), root = join(base, 'workspace');
  const repo = join(base, 'repo'), alias = join(base, 'workspace-alias'), workspaceId = 'lab';
  const item = 'worktrees/backend/app', spare = 'worktrees/temp-seat/app';
  useTrashFixtureHome(t, base);
  await initFixtureRepo(repo);
  await mkdir(root);
  await symlink(root, alias, 'dir');
  await createWorkspace(home, { id: workspaceId, name: 'Lab', rootPath: root, ownership: 'managed', repos: [{ id: 'app', path: repo }] });
  await git(repo, ['worktree', 'add', '-qb', 'backend', join(root, item)]);
  await git(repo, ['worktree', 'add', '-qb', 'spare', join(root, spare)]);
  await mkdir(join(root, item, 'packages', 'api'), { recursive: true });
  await symlink(join(root, item, 'packages', 'api'), join(root, 'api-alias'), 'dir');
  const lead = { id: 'lead', name: 'Lead', role: 'lead', harness: 'local', cwd: 'api-alias' };
  const backend = { id: 'backend', name: 'Backend', role: 'backend', harness: 'local' };
  const team = { specVersion: '1', name: 'Group', leadMemberId: 'lead', rules: '', lifecycle: 'completed' };
  await writeGroup(root, { ...team, members: [lead, backend] });
  const call = await activate(t, home, trashBridge(home, join(base, 'trash')));
  const inspect = () => call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
  const before = await inspect();
  const find = (plan: WorkspaceCleanupInspectResponse, id: string) => plan.categories.flatMap(row => row.items).find(row => row.id === id);
  const protectedPaths = ['worktrees', 'worktrees/backend', item];
  const occupied = find(before, item);
  assert.deepEqual([occupied?.selectable, occupied?.defaultChecked, occupied?.reasonCode], [false, false, 'MEMBER_WORKDIR']);
  assert.equal(find(before, 'worktrees'), undefined);
  assert.equal(find(before, 'worktrees/backend'), undefined);
  assert.equal(find(before, spare)?.selectable, true);
  const result = await call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', {
    workspaceId, planRevision: before.planRevision, itemIds: protectedPaths, confirmRiskyIds: protectedPaths,
  });
  assert.deepEqual(result.skipped.map(row => [row.id, row.reasonCode]), protectedPaths.map(path => [path, 'MEMBER_WORKDIR']));
  const trashed = await call<WorkspaceFilesTrashResponse>('workspaces.files.trash', { workspaceId, paths: protectedPaths });
  assert.deepEqual(trashed.skipped.map(row => [row.path, row.reasonCode]), protectedPaths.map(path => [path, 'MEMBER_WORKDIR']));
  await assert.rejects(call('worktrees.remove', { workspaceId, memberId: 'backend', repoId: 'app' }, groups), {
    code: 'FAILED_PRECONDITION', details: { reasonCode: 'MEMBER_WORKDIR', activeSessions: [] },
  });
  await writeGroup(root, { ...team, members: [{ ...lead, cwd: '.' }, backend] });
  const after = await inspect();
  assert.notEqual(after.planRevision, before.planRevision);
  assert.equal(find(after, item)?.selectable, true);
  const active = await activate(t, home, { ...host, async callCapability<T>(_: string, method: string) {
    return (method === 'sessions.activeInWorkspace' ? [{ recordId: 'pending', cwd: join(alias, item, 'packages', 'api') }] : []) as T;
  } });
  await assert.rejects(active('worktrees.remove', { workspaceId, memberId: 'backend', repoId: 'app' }, groups),
    error => isVortexError(error) && error.code === 'FAILED_PRECONDITION' && error.details?.reasonCode === 'ACTIVE_SESSION');
});

test('an unreadable worktree index blocks unregister', async t => {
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
  let archiveGate: Promise<void> | undefined;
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
      if (archiveGate) {
        events.emit('archive-request');
        await archiveGate;
      }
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
  const completion = once(events, 'archived'), archiveRequest = once(events, 'archive-request');
  let finishArchive!: () => void;
  archiveGate = new Promise<void>(resolve => { finishArchive = resolve; });
  const job = await historian<HistorianRunStart>('run', {}, groups);
  const cleanupArchive = async () => {
    const { planRevision } = await call<WorkspaceCleanupInspectResponse>('workspaces.cleanup.inspect', { workspaceId });
    return call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute', { workspaceId, planRevision, itemIds: ['.hikoo'], confirmChatArchive: true });
  };
  try {
    await archiveRequest;
    const running = await cleanupArchive();
    assert.equal(running.unregistered, false);
    assert.deepEqual(running.skipped.map(row => row.reasonCode), ['HISTORIAN_BUSY']);
  } finally { finishArchive(); }
  assert.deepEqual((await completion)[0], { workspaceId, historianChanged: true, jobId: job.jobId, status: 'completed', entriesCount: 3 });
  const { entries } = await historian<{ entries: HistorianEntrySummary[] }>('listEntries', {}, groups);
  assert.deepEqual(entries.filter(entry => entry.relativePath !== 'note.md').map(entry => entry.tier).sort(), ['global', 'repo', 'workspace']);
  assert.equal((await call<HistorianStateResponse>('workspaces.historian.get', { scope: 'global' }, groups)).tierCounts.global, 1);
  const bound = await readGroup(root);
  assert.ok(bound);
  assert.deepEqual((await cleanupArchive()).skipped.map(row => row.reasonCode), ['GROUP_ACTIVE']);
  await writeGroup(root, { ...bound, lifecycle: 'paused' });
  assert.equal((await cleanupArchive()).unregistered, true);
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
  await assert.rejects(call('workspaces.update', { workspaceId, historian: null, userTags: ['queued'] }), unavailable);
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
