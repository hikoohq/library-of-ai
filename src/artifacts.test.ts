import * as assert from 'node:assert/strict';
import { readdirSync, renameSync, symlinkSync, type PathLike } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { PluginHostBridge, RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { acquireWorkspaceArtifactLock, createWorkspace, ensureWorkspaceTmpLink, inspectWorkspaceTmpLink, readWorkspaceFile,
  relayThreadPaths, workspacePaths, workspaceQuarantineName, workspaceTmpLinkBase, writeGroup, writeResource, writeWorkspaceFile,
  type WorkspaceOwnership, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID, type ActiveSession, type WorkspaceArtifactsCleanResult, type WorkspaceArtifactsInspect } from './contract.js';
import { git } from './git.js';
import { libraryOfAiPlugin } from './plugin.js';

const caller: RpcCallContext = { callerKind: 'ui', callerId: PLUGIN_ID };
const workspaceId = 'artifacts-test';
const selection = { workspaceId };
const inspect = 'workspaces.artifacts.inspect', clean = 'workspaces.artifacts.clean';
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' });

async function fixture(t: TestContext, activity: (_capability?: string, _method?: string) => Promise<unknown> = async () => []) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'library-artifacts-')));
  const root = join(base, 'workspace'), home = join(base, 'home');
  await Promise.all([root, home].map(path => mkdir(path)));
  t.after(() => rm(base, { recursive: true, force: true }));
  const host = { callCapability: activity } as unknown as PluginHostBridge;
  const plugin = await libraryOfAiPlugin.activate({
    pluginId: PLUGIN_ID, homeDir: home, dataDir: home, cacheDir: home, configDir: home, host, logger: console,
  });
  t.after(() => plugin.dispose?.());
  return {
    base, root, home, paths: workspacePaths(root),
    register: (repos: WorkspaceRepo[] = [], ownership: WorkspaceOwnership = 'managed') =>
      createWorkspace(home, { id: workspaceId, name: 'Artifact workspace', rootPath: root, repos, ownership }),
    call: async <T>(method: string, params: Record<string, unknown> = selection, context = caller) =>
      await plugin.methods![method](params, context) as T,
  };
}

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function initRepo(path: string) {
  await mkdir(path);
  await git(path, ['init', '-b', 'main']);
  await writeFile(join(path, 'source.txt'), 'source');
  await git(path, ['add', 'source.txt']);
  await git(path, ['-c', 'user.name=Sol1', '-c', 'user.email=sol1@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture']);
}

test('artifact inspection reports each bound seat using its registered adapter and effective permission', async t => {
  const harnesses = [
    { id: 'sandboxed', name: 'Sandboxed CLI', targetId: 'codex-cli', available: true, granted: true },
    { id: 'agy', name: 'Antigravity CLI', targetId: 'antigravity-cli', available: true, granted: true },
    { id: 'desktop', name: 'Desktop', targetId: 'fixture-desktop', available: true, granted: true },
  ];
  const adapters = [
    { targetId: 'codex-cli', kind: 'cli', capabilities: { workspaceSandboxLaunch: true } },
    { targetId: 'antigravity-cli', kind: 'cli', capabilities: {} },
    { targetId: 'fixture-desktop', kind: 'desktop', capabilities: {} },
  ];
  const f = await fixture(t, async (_capability, method) => method === 'harnesses.list' ? { harnesses, adapters } : []);
  await f.register();
  const specVersion = '1';
  await writeResource(f.home, 'identity', 'readonly', { specVersion, name: 'Legacy reader', harness: 'sandboxed',
    permissionMode: 'read-only', tools: [] });
  await writeGroup(f.root, { specVersion, name: 'Mixed group', leadMemberId: 'lead', rules: '', members: [
    { id: 'lead', name: 'Lead', role: 'lead', harness: 'sandboxed' },
    { id: 'reader', name: 'Reader', role: 'reader', identity: 'readonly' },
    { id: 'agy', name: 'Agy', role: 'worker', harness: 'agy' },
    { id: 'desktop', name: 'Desktop', role: 'worker', harness: 'desktop' },
    { id: 'missing', name: 'Missing', role: 'worker', harness: 'removed' },
  ] });
  const { sandbox } = await f.call<WorkspaceArtifactsInspect>(inspect);
  const enforced = sandbox.supported ? 'enforced' : 'platform_unsupported';
  assert.deepEqual(sandbox.seatCoverage, [
    { memberId: 'lead', memberName: 'Lead', engineLabel: 'Sandboxed CLI', targetId: 'codex-cli', kind: 'cli',
      writeBoundaryProtected: sandbox.supported, reasonCode: enforced },
    { memberId: 'reader', memberName: 'Reader', engineLabel: 'Sandboxed CLI', targetId: 'codex-cli', kind: 'cli',
      readOnly: true, writeBoundaryProtected: sandbox.supported, reasonCode: enforced },
    { memberId: 'agy', memberName: 'Agy', engineLabel: 'Antigravity CLI', targetId: 'antigravity-cli', kind: 'cli',
      writeBoundaryProtected: false, reasonCode: 'adapter_unadapted' },
    { memberId: 'desktop', memberName: 'Desktop', engineLabel: 'Desktop', targetId: 'fixture-desktop', kind: 'desktop',
      writeBoundaryProtected: false, reasonCode: 'desktop_app' },
    { memberId: 'missing', memberName: 'Missing', engineLabel: 'removed', kind: 'unknown',
      writeBoundaryProtected: false, reasonCode: 'unresolved' },
  ]);
  const document = await readWorkspaceFile(f.root);
  await writeWorkspaceFile(f.root, { ...document!, sandbox: { fileScope: 'full-machine' } });
  const unrestricted = (await f.call<WorkspaceArtifactsInspect>(inspect)).sandbox;
  assert.equal(unrestricted.enabled, false);
  assert.equal(unrestricted.seatCoverage?.[0].reasonCode, sandbox.supported ? 'full_machine' : 'platform_unsupported');
  assert.equal(unrestricted.seatCoverage?.[1].reasonCode, enforced);
});

test('seat coverage uses adapter display names when registered names are absent or match the ID', async t => {
  const targetId = 'codex-cli';
  const harnesses = [
    { id: 'h-codex', name: 'h-codex', targetId, available: true, granted: true },
    { id: 'unnamed', targetId, available: true, granted: true },
    { id: 'custom', name: 'Review engine', targetId, available: true, granted: true },
  ];
  const adapters = [{ targetId, displayName: 'Codex', kind: 'cli', capabilities: { workspaceSandboxLaunch: true } }];
  const f = await fixture(t, async (_capability, method) => method === 'harnesses.list' ? { harnesses, adapters } : []);
  await f.register();
  await writeGroup(f.root, { specVersion: '1', name: 'Team', leadMemberId: 'h-codex', rules: '',
    members: harnesses.map(({ id }) => ({ id, name: id, role: id === 'h-codex' ? 'lead' : 'worker', harness: id })) });

  const { sandbox } = await f.call<WorkspaceArtifactsInspect>(inspect);
  assert.deepEqual(sandbox.seatCoverage?.map(seat => seat.engineLabel), ['Codex', 'Codex', 'Review engine']);
});

test('artifact RPCs return logical totals and reclaim only explicitly selected local entries', async t => {
  const f = await fixture(t);
  await f.register();
  const log = join(f.paths.tmp, 'logs', 'out.txt'), lock = join(f.paths.tmp, 'events.lock'), run = join(f.paths.runs, 'job.json');
  const artifact = join(f.root, 'artifacts', 'report.txt'), docs = join(f.paths.docs, 'draft.md');
  const outside = join(f.base, 'outside', 'outside.txt');
  await Promise.all([write(log, 'log'), write(lock, 'lock'), write(run, 'run!'), write(artifact, 'report'),
    write(docs, 'draft'), write(outside, 'outside'), write(f.paths.group, '{"lifecycle":"completed"}')]);
  const alias = join(f.paths.tmp, 'logs', 'outside');
  await symlink(dirname(outside), alias);
  const view = await f.call<WorkspaceArtifactsInspect>(inspect);
  assert.equal(view.groupCompleted, true);
  assert.equal(view.activeSessionCount, 0);
  assert.deepEqual(view.sandbox.cacheWritePaths, []);
  assert.equal(view.sandbox.enabled, true);
  assert.ok(view.sandbox.defaultWritePaths.includes(f.paths.tmp));
  const tmp = view.categories.find(category => category.id === 'sandboxTmp')!;
  assert.deepEqual([tmp.bytes, tmp.fileCount, tmp.dirCount, tmp.reclaimable], [11, 3, 3, true]);
  assert.equal(view.totalBytes, 17);
  assert.ok(tmp.lastModified && Number.isFinite(Date.parse(tmp.lastModified)));
  for (const params of [selection, { ...selection, categories: [] }, { ...selection, itemIds: [outside] },
    { ...selection, itemIds: ['worktrees:../repo'] }]) {
    await assert.rejects(f.call(clean, params), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(f.call(inspect, selection, { callerKind: 'ui', callerId: 'some-other-plugin' }), { code: 'FORBIDDEN' });

  const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['tmp'] });
  assert.deepEqual([result.freedBytes, result.removed, result.tmpLinkRemoved], [3, ['tmp'], false]);
  assert.equal(result.skipped[0]?.id, 'tmp');
  await missing(log);
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.deepEqual(await Promise.all([lock, run, artifact, docs, outside].map(path => readFile(path, 'utf8'))),
    ['lock', 'run!', 'report', 'draft', 'outside']);
});

test('artifact cleanup preserves a build-named directory in an in-place workspace', async t => {
  const f = await fixture(t);
  await f.register([], 'in-place');
  const source = join(f.root, 'artifacts', 'docs', 'original.md');
  await write(source, 'original');
  const plan = await f.call<WorkspaceArtifactsInspect>(inspect);
  assert.equal(plan.categories.find(category => category.id === 'buildArtifacts')?.reclaimable, false);
  const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['artifacts'] });
  assert.deepEqual(result.removed, []);
  assert.equal(await readFile(source, 'utf8'), 'original');
});

test('old cleanup endpoints protect manual worktrees in in-place and legacy workspaces', async t => {
  let trashCalls = 0;
  const f = await fixture(t, async (_capability, method) => {
    if (method === 'locations.trashItem') trashCalls++;
    return [];
  });
  const repo = join(f.base, 'repo'), tree = join(f.paths.worktrees, 'alice', 'repo');
  await initRepo(repo);
  await git(repo, ['worktree', 'add', '-b', 'manual', tree]);
  await f.register([{ id: 'repo', path: repo }], 'in-place');
  const document = (await readWorkspaceFile(f.root))!;
  const item = 'worktrees:alice/repo';
  for (const ownership of ['in-place', undefined] as const) {
    await writeWorkspaceFile(f.root, { ...document, ownership });
    const view = await f.call<WorkspaceArtifactsInspect>(inspect);
    assert.equal(view.categories.find(category => category.id === 'worktrees')?.items.find(row => row.id === item)?.reclaimable, false);
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: [item] });
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped[0]?.kind, 'protected');
    await assert.rejects(f.call('workspaces.cleanup'), { code: 'FORBIDDEN' });
    assert.equal(await readFile(join(tree, 'source.txt'), 'utf8'), 'source');
    // Git for Windows prints forward slashes even when Node builds paths with backslashes.
    assert.ok((await git(repo, ['worktree', 'list', '--porcelain'])).includes(tree.split(sep).join('/')));
  }
  assert.equal(trashCalls, 0);
});

test('old build cleanup preserves a tracked artifact-named target copy', async t => {
  const f = await fixture(t);
  await f.register();
  const source = join(f.base, 'materials'), content = join(f.root, 'artifacts', 'notes.txt');
  await mkdir(source);
  await write(content, 'private copy');
  await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!,
    clonedPaths: [{ path: 'artifacts', clonedFrom: source, clonedAt: new Date().toISOString() }] });
  const view = await f.call<WorkspaceArtifactsInspect>(inspect);
  assert.equal(view.categories.find(category => category.id === 'buildArtifacts')?.reclaimable, false);
  assert.deepEqual((await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, categories: ['buildArtifacts'] })).removed, []);
  assert.equal(await readFile(content, 'utf8'), 'private copy');
});

test('clean rechecks live sessions and relay, preserves event locks and protects a directory swapped for a symlink', async t => {
  let active: ActiveSession[] = [], onActive = async () => {};
  const f = await fixture(t, async () => { await onActive(); return active; });
  await f.register();
  const sandboxFile = join(f.paths.tmp, 'sandbox', 'keep.txt');
  const lock = join(f.paths.tmp, 'events.lock');
  const artifact = join(f.root, 'artifacts', 'can-delete.txt');
  await Promise.all([write(sandboxFile, 'sandbox'), write(lock, 'lock'), write(artifact, 'report')]);

  assert.equal((await f.call<WorkspaceArtifactsInspect>(inspect)).activeSessionCount, 0);
  active = [{ memberId: 'lead', recordId: 'current', cwd: f.root }];
  const busy = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, categories: ['sandboxTmp', 'buildArtifacts'] });
  assert.deepEqual(busy.removed, ['artifacts']);
  assert.equal(busy.skipped[0]?.id, 'tmp');
  assert.equal(busy.warnings.length, 1);
  assert.equal(await readFile(sandboxFile, 'utf8'), 'sandbox');

  active = [];
  const relay = relayThreadPaths(f.root, 'running');
  await write(relay.meta, '{"id":"running","status":"active"}');
  const relaying = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['tmp'] });
  assert.equal(relaying.skipped[0]?.id, 'tmp');
  await writeFile(relay.meta, '{"id":"running","status":"completed"}');

  const moved = join(f.base, 'moved');
  let checks = 0;
  onActive = async () => {
    if (++checks !== 2) return;
    await rename(dirname(sandboxFile), moved);
    await symlink(moved, dirname(sandboxFile));
  };
  const swapped = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['tmp'] });
  assert.equal(swapped.freedBytes, 0);
  assert.equal(swapped.skipped[0]?.id, 'tmp');
  assert.equal(await readFile(join(moved, 'keep.txt'), 'utf8'), 'sandbox');
  assert.equal(await readFile(lock, 'utf8'), 'lock');
});

test('both worktree roots have distinct IDs and only clean linked worktrees are removed', async t => {
  const f = await fixture(t);
  const repo = join(f.base, 'repo'), other = join(f.base, 'registered-workspace');
  await initRepo(repo);
  await mkdir(other);
  const standard = join(f.paths.worktrees, 'member', 'repo');
  const dot = join(f.paths.hikoo, 'worktrees', 'member', 'repo');
  const dirty = join(f.paths.worktrees, 'dirty', 'repo');
  const locked = join(f.paths.worktrees, 'locked', 'repo');
  const registered = join(f.paths.worktrees, 'registered', 'repo');
  const local = join(f.paths.worktrees, 'notes', 'repo');
  const orphan = join(f.base, 'outside-orphan');
  for (const [path, branch] of [[standard, 'standard'], [dot, 'dot'], [dirty, 'dirty'], [locked, 'locked'],
    [registered, 'registered'], [orphan, 'orphan'], [join(other, 'owned'), 'owned']]) {
    await git(repo, ['worktree', 'add', '-b', branch, path]);
  }
  await git(repo, ['worktree', 'lock', locked]);
  await createWorkspace(f.home, { id: 'other', name: 'Other workspace', rootPath: other,
    repos: [{ id: 'protected', path: registered }] });
  await f.register([{ id: 'repo', path: repo }]);
  await writeFile(join(dirty, 'untracked.txt'), 'working');
  await write(join(local, 'notes.md'), 'plain folder');
  const view = await f.call<WorkspaceArtifactsInspect>(inspect);
  const rows = view.categories.find(row => row.id === 'worktrees')!.items;
  assert.equal(rows.find(row => row.id === 'worktrees:member/repo')?.path, standard);
  assert.equal(rows.find(row => row.id === 'dot-hikoo:member/repo')?.path, dot);
  for (const id of ['dirty', 'locked', 'registered', 'notes']) {
    assert.equal(rows.find(row => row.id === 'worktrees:' + id + '/repo')?.reclaimable, false);
  }
  assert.deepEqual(view.externWorktrees, [{ repoId: 'repo', branch: 'orphan', path: orphan }]);

  const removedDot = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['dot-hikoo:member/repo'] });
  assert.deepEqual(removedDot.removed, ['dot-hikoo:member/repo']);
  await missing(dot);
  assert.equal(await readFile(join(standard, 'source.txt'), 'utf8'), 'source');
  const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, categories: ['worktrees'] });
  assert.deepEqual(result.removed, ['worktrees:member/repo']);
  await missing(standard);
  assert.equal(await readFile(join(dirty, 'untracked.txt'), 'utf8'), 'working');
  for (const path of [repo, registered, orphan, locked]) assert.equal(await readFile(join(path, 'source.txt'), 'utf8'), 'source');
  assert.equal((await git(repo, ['branch', '--list', 'dot'])).trim(), 'dot');
});

test('workspace policy is persisted with canonical, unique existing write paths', async t => {
  const f = await fixture(t);
  await f.register();
  const extra = join(f.base, 'extra'), alias = join(f.base, 'alias');
  await mkdir(extra);
  await symlink(extra, alias);
  for (const path of [f.home, f.base, '/relative/../does-not-exist', 'relative', '/', extra + '\u0001']) {
    await assert.rejects(f.call('workspaces.update', { ...selection, sandbox: { extraWritePaths: [path] } }), { code: 'INVALID_ARGUMENT' });
  }
  await f.call('workspaces.update', { ...selection, sandbox: { enabled: false, extraWritePaths: [alias, extra] } });
  assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox, { enabled: false, extraWritePaths: [extra] });
  await f.call('workspaces.update', { ...selection, sandbox: { enabled: true } });
  assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox, { enabled: true, extraWritePaths: [extra] });
});

test('clean keeps a valid short link and removes its own dangling link only', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  await f.register();
  const canonical = join(await realpath(dirname(workspaceTmpLinkBase)), basename(workspaceTmpLinkBase));
  const isolated = join(f.base, 'links');
  const translate = (path: PathLike) => {
    if (typeof path !== 'string') return path;
    const base = [canonical, workspaceTmpLinkBase].find(root => path === root || path.startsWith(root + '/'));
    return base ? isolated + path.slice(base.length) : path;
  };
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const native = { mkdir, lstat, symlink, readlink, realpath, unlink };
  const pathMethods = ['mkdir', 'lstat', 'realpath', 'readlink', 'unlink'] as const;
  const mocks = [
    ...pathMethods.map(name => t.mock.method(fs, name, (path: PathLike, ...args: unknown[]) =>
      Reflect.apply(native[name], fs, [translate(path), ...args]))),
    t.mock.method(fs, 'symlink', (target: PathLike, path: PathLike, type?: string) => native.symlink(target, translate(path), type)),
  ];
  syncBuiltinESMExports();
  try {
    await ensureWorkspaceTmpLink(f.root, 'member');
    await write(join(f.paths.tmp, 'member', 'use.tmp'), 'temporary');
    const selection = { workspaceId, itemIds: ['tmp'] };
    assert.equal((await f.call<WorkspaceArtifactsCleanResult>(clean, selection)).tmpLinkRemoved, false);
    assert.equal((await inspectWorkspaceTmpLink(f.root)).valid, true);
    await rm(f.paths.tmp, { recursive: true });
    const inspection = await f.call<WorkspaceArtifactsInspect>(inspect, { workspaceId });
    const sandboxTmp = inspection.categories.find(category => category.id === 'sandboxTmp');
    assert.equal(sandboxTmp?.items.find(item => item.id === 'shortLink')?.reclaimable, true);
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { workspaceId, itemIds: ['shortLink'] });
    assert.equal(result.tmpLinkRemoved, true);
    assert.deepEqual(result.removed, ['shortLink']);
    assert.deepEqual(result.skipped, []);
    assert.equal((await inspectWorkspaceTmpLink(f.root)).exists, false);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('staged deletion survives an ancestor swap without modifying the external directory or event lock', async t => {
  const f = await fixture(t);
  await f.register();
  const foreign = join(f.base, 'foreign'), externalFile = join(foreign, 'same.txt');
  const lock = join(f.paths.tmp, 'events.lock'), originalRuns = join(f.base, 'original-runs');
  await Promise.all([write(externalFile, 'untouched'), write(join(f.paths.runs, 'same.txt'), 'runs'),
    write(join(f.paths.tmp, 'record.txt'), 'tmp')]);
  await (await open(lock, 'wx')).close();
  const before = await stat(foreign), previousFile = await stat(externalFile), priorLock = await stat(lock);
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const actualUnlink = fs.unlink, prefix = join(f.paths.hikoo, workspaceQuarantineName) + sep;
  let swapped = false;
  const override = t.mock.method(fs, 'unlink', async (path: Parameters<typeof fs.unlink>[0]) => {
    if (!swapped && typeof path === 'string' && path.startsWith(prefix)) {
      swapped = true;
      await assert.rejects(open(lock, 'wx'), { code: 'EEXIST' });
      await rename(f.paths.runs, originalRuns);
      await symlink(foreign, f.paths.runs);
    }
    await actualUnlink(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['runs'] });
    assert.deepEqual([result.removed, result.freedBytes], [['runs'], 4]);
  } finally { override.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(await readFile(externalFile, 'utf8'), 'untouched');
  assert.equal((await stat(foreign)).mtimeMs, before.mtimeMs);
  assert.equal((await stat(externalFile)).mtimeMs, previousFile.mtimeMs);
  assert.equal((await stat(lock)).ino, priorLock.ino);
  await unlink(lock);
  await (await open(lock, 'wx')).close();
});

test('the first move stops when both directory paths are replaced during validation', async t => {
  const f = await fixture(t);
  await f.register();
  const foreign = join(f.base, 'foreign'), foreignTarget = join(f.base, 'foreign-target');
  const externalFile = join(foreign, 'same.txt'), targetMarker = join(foreignTarget, 'marker.txt');
  const heldSource = join(f.base, 'held-source'), heldStage = join(f.base, 'held-stage');
  await Promise.all([write(externalFile, 'outside source'), write(targetMarker, 'outside target'),
    write(join(f.paths.runs, 'same.txt'), 'workspace file')]);
  const protectedPaths = [foreign, foreignTarget, externalFile, targetMarker];
  const mtimes = await Promise.all(protectedPaths.map(async path => (await stat(path)).mtimeMs));
  const quarantine = join(f.paths.hikoo, workspaceQuarantineName);
  let swapped = false;
  function replacePaths() {
    if (swapped) return;
    const [staging] = readdirSync(quarantine);
    assert.ok(staging);
    swapped = true;
    renameSync(f.paths.runs, heldSource);
    symlinkSync(foreign, f.paths.runs);
    renameSync(join(quarantine, staging), heldStage);
    symlinkSync(foreignTarget, join(quarantine, staging));
  }

  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const actualRealpath = fs.realpath;
  let stagingChecks = 0;
  const override = t.mock.method(fs, 'realpath', async (path: PathLike) => {
    if (typeof path === 'string' && dirname(path) === quarantine && ++stagingChecks === 2) replacePaths();
    return actualRealpath(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['runs'] });
    assert.equal(result.freedBytes, 0);
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped[0]?.id, 'runs');
  } finally { override.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.deepEqual(await Promise.all(protectedPaths.map(async path => (await stat(path)).mtimeMs)), mtimes);
  assert.equal(await readFile(externalFile, 'utf8'), 'outside source');
  assert.equal(await readFile(targetMarker, 'utf8'), 'outside target');
  assert.deepEqual(readdirSync(foreign), ['same.txt']);
  assert.deepEqual(readdirSync(foreignTarget), ['marker.txt']);
  assert.deepEqual(readdirSync(heldSource), ['same.txt']);
  assert.deepEqual(readdirSync(heldStage), []);
  assert.equal(await readFile(join(heldSource, 'same.txt'), 'utf8'), 'workspace file');
});

test('Windows artifact cleanup tolerates synthesized directory permissions and retries transient rename failures', async t => {
  const f = await fixture(t);
  await f.register();
  const source = join(f.paths.runs, 'cache.txt');
  await write(source, 'cache');
  const quarantine = join(f.paths.hikoo, workspaceQuarantineName);
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const actualRename = fs.rename, actualLstat = fs.lstat;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let attempts = 0;
  const mode = t.mock.method(fs, 'lstat', async (...args: unknown[]) => {
    const entry = await Reflect.apply(actualLstat, fs, args);
    if (args[0] === quarantine && typeof entry.mode === 'bigint') entry.mode = (entry.mode & ~0o777n) | 0o777n;
    return entry;
  });
  const busy = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (args[0] === source && ++attempts <= 2) {
      throw Object.assign(new Error('Temporary sharing violation'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
    }
    await actualRename(...args);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  syncBuiltinESMExports();
  try {
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['runs'] });
    assert.deepEqual([result.removed, result.freedBytes], [['runs'], 5], JSON.stringify(result));
  } finally {
    Object.defineProperty(process, 'platform', platform);
    mode.mock.restore();
    busy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 3);
  await missing(source);
});

test('cleanup waits for workspace startup to register activity before acting on materials', async t => {
  let active: ActiveSession[] = [];
  const f = await fixture(t, async () => active);
  await f.register();
  const unlock = await acquireWorkspaceArtifactLock(f.root);
  const material = join(f.paths.runs, 'new', 'frozen.json');
  let finished = false;
  const cleaning = f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, categories: ['sandboxTmp'] });
  void cleaning.then(() => { finished = true; }, () => { finished = true; });
  try {
    await setTimeout(120);
    assert.equal(finished, false);
    await write(material, 'frozen');
    active = [{ memberId: 'lead', recordId: 'starting', cwd: f.root }];
  } finally { await unlock(); }
  const result = await cleaning;
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped[0]?.id, 'runs');
  assert.equal(await readFile(material, 'utf8'), 'frozen');
});

test('partial cleanup reports completed deletion and restores the item refused by the filesystem', async t => {
  const f = await fixture(t);
  await f.register();
  const good = join(f.paths.runs, 'good'), denied = join(f.paths.runs, 'denied');
  await Promise.all([write(good, 'good'), write(denied, 'protected')]);
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  // The mocked unlink receives a native path, including the Windows separator.
  const actualUnlink = fs.unlink, prefix = join(f.paths.hikoo, workspaceQuarantineName) + sep;
  const override = t.mock.method(fs, 'unlink', async (path: Parameters<typeof fs.unlink>[0]) => {
    if (typeof path === 'string' && path.startsWith(prefix) && await readFile(path, 'utf8') === 'protected')
      throw Object.assign(new Error('Fixture permission denied'), { code: 'EACCES' });
    await actualUnlink(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await f.call<WorkspaceArtifactsCleanResult>(clean, { ...selection, itemIds: ['runs'] });
    assert.deepEqual(result.removed, ['runs']);
    assert.equal(result.freedBytes, 4);
    assert.equal(result.skipped[0]?.id, 'runs');
  } finally { override.mock.restore(); syncBuiltinESMExports(); }
  await missing(good);
  assert.equal(await readFile(denied, 'utf8'), 'protected');
});
