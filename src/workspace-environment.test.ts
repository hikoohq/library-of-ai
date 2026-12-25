import * as assert from 'node:assert/strict';
import type { PathLike } from 'node:fs';
import { lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PluginHostBridge, RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, ensureWorkspaceTmpLink, inspectWorkspaceTmpLink, readWorkspaceFile,
  workspacePaths, workspaceTmpLinkBase, writeGroup, writeResource, writeWorkspaceFile,
  type WorkspaceOwnership, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID, type WorkspaceCleanupInspectResponse, type WorkspaceCleanupExecuteResponse } from './contract.js';
import { git } from './git.js';
import { libraryOfAiPlugin } from './plugin.js';

const caller: RpcCallContext = { callerKind: 'ui', callerId: PLUGIN_ID };
const workspaceId = 'artifacts-test';
const selection = { workspaceId };
const inspect = 'workspaces.cleanup.inspect';

async function fixture(t: TestContext, activity: (_capability?: string, _method?: string) => Promise<unknown> = async () => []) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'library-environment-')));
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

test('cleanup inspection reports each bound seat using its registered adapter and effective permission', async t => {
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
  const { sandbox } = await f.call<WorkspaceCleanupInspectResponse>(inspect);
  assert.deepEqual(sandbox.cacheWritePaths, []);
  assert.equal(sandbox.enabled, true);
  assert.ok(sandbox.defaultWritePaths.includes(f.paths.tmp));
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
  const unrestricted = (await f.call<WorkspaceCleanupInspectResponse>(inspect)).sandbox;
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

  const { sandbox } = await f.call<WorkspaceCleanupInspectResponse>(inspect);
  assert.deepEqual(sandbox.seatCoverage?.map(seat => seat.engineLabel), ['Codex', 'Codex', 'Review engine']);
});

test('cleanup inspection reports only worktrees outside registered workspace and repository paths', async t => {
  const f = await fixture(t);
  const repo = join(f.base, 'repo'), other = join(f.base, 'registered-workspace');
  await initRepo(repo);
  await mkdir(other);
  const registered = join(f.paths.worktrees, 'registered', 'repo');
  const orphan = join(f.base, 'outside-orphan');
  for (const [path, branch] of [[registered, 'registered'], [orphan, 'orphan'], [join(other, 'owned'), 'owned']]) {
    await git(repo, ['worktree', 'add', '-b', branch, path]);
  }
  await createWorkspace(f.home, { id: 'other', name: 'Other workspace', rootPath: other,
    repos: [{ id: 'protected', path: registered }] });
  await f.register([{ id: 'repo', path: repo }]);
  const view = await f.call<WorkspaceCleanupInspectResponse>(inspect);
  assert.deepEqual(view.externWorktrees, [{ repoId: 'repo', branch: 'orphan', path: orphan }]);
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

test('cleanup keeps a valid short link and removes its own dangling link only', { skip: process.platform !== 'darwin' }, async t => {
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
    const cleanShortLink = (planRevision: string) => f.call<WorkspaceCleanupExecuteResponse>('workspaces.cleanup.execute',
      { workspaceId, planRevision, itemIds: ['/short-link'] });
    const valid = await f.call<WorkspaceCleanupInspectResponse>(inspect);
    assert.equal(valid.tmpLink.valid, true);
    assert.equal((await cleanShortLink(valid.planRevision)).tmpLinkRemoved, false);
    assert.equal((await inspectWorkspaceTmpLink(f.root)).valid, true);
    await rm(f.paths.tmp, { recursive: true });
    const inspection = await f.call<WorkspaceCleanupInspectResponse>(inspect);
    assert.equal(inspection.tmpLink.exists, true);
    assert.equal(inspection.tmpLink.valid, false);
    const sandboxTmp = inspection.categories.find(category => category.id === 'tempAndBuild');
    assert.equal(sandboxTmp?.items.find(item => item.id === '/short-link')?.selectable, true);
    const result = await cleanShortLink(inspection.planRevision);
    assert.equal(result.tmpLinkRemoved, true);
    assert.deepEqual(result.skipped, []);
    assert.equal((await inspectWorkspaceTmpLink(f.root)).exists, false);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});
