import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, parse, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failedPrecondition, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { cowClone, FORCE_COPY_REASON, inspectSourceSymlinks } from './cow.js';
import { git } from './git.js';
import { Workspaces } from './workspaces.js';

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(process.cwd(), '.library-cow-test-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const repo = join(root, 'app');
  const sibling = join(root, 'sibling');
  const home = join(root, 'profile', 'state');
  const metadata = join(root, '.hikoo');
  const outside = join(base, 'outside');
  await Promise.all([repo, sibling, home, metadata, outside].map(path => mkdir(path, { recursive: true })));
  const host = { callCapability: async () => [] } as unknown as PluginHostBridge;
  return { base, root, repo, sibling, home, metadata, outside, service: new Workspaces(home, host) };
}

function rejectedTargets(from: string, { sibling, outside, metadata, home }: Awaited<ReturnType<typeof fixture>>) {
  return [
    ['absolute sibling link', sibling],
    ['relative escape', relative(from, outside)],
    ['workspace .hikoo', relative(from, metadata)],
    ['Hikoo home', relative(from, home)],
  ] as const;
}

const invalid = { code: 'INVALID_ARGUMENT' };

async function assertLink(path: string, target: string) {
  assert.equal((await lstat(path)).isSymbolicLink(), true);
  assert.equal(await readlink(path), target);
}

async function copyFixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'cow-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const source = join(base, 'src');
  await mkdir(source);
  return { source, srcReal: await realpath(source), targetPath: join(base, 'out', 'clone') };
}

test('fallback reports the source paths of real named pipes and Unix sockets', { skip: process.platform === 'win32' }, async t => {
  const { source, srcReal, targetPath } = await copyFixture(t);
  const pipe = join(source, 'pipe');
  execFileSync('mkfifo', [pipe]);
  const expectSpecial = (fsCode: string, relativePath: string) => assert.rejects(
    cowClone(source, targetPath, { forceCopy: true }),
    { code: 'FAILED_PRECONDITION', details: { code: 'COW_COPY_SPECIAL_FILE', fsCode, path: join(srcReal, relativePath),
      relativePath, sourcePath: srcReal, targetPath, fallbackReason: FORCE_COPY_REASON } },
  );
  await expectSpecial('ERR_FS_CP_FIFO_PIPE', 'pipe');
  await unlink(pipe);
  await t.test('Unix socket', async () => {
    const server = createServer().listen(join(source, 'socket'));
    await once(server, 'listening');
    try {
      await expectSpecial('ERR_FS_CP_SOCKET', 'socket');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  assert.deepEqual(await readdir(dirname(targetPath)), []);
});

test('single-file fallback reports a real read permission failure', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { source, srcReal, targetPath } = await copyFixture(t);
  await writeFile(join(source, 'denied'), 'data', { mode: 0o000 });
  const sourcePath = join(srcReal, 'denied');
  await assert.rejects(cowClone(sourcePath, targetPath, { forceCopy: true }), {
    code: 'FAILED_PRECONDITION',
    details: { code: 'COW_COPY_PERMISSION_DENIED', fsCode: 'EACCES', path: sourcePath,
      sourcePath, targetPath, fallbackReason: FORCE_COPY_REASON },
  });
  assert.deepEqual(await readdir(dirname(targetPath)), []);
});

test('directory fallback classifies native errors and removes partial copies', async t => {
  const { source, srcReal, targetPath } = await copyFixture(t);
  const relativePath = join('nested', 'file');
  for (const [fsCode, code, side] of [
    ['ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY', 'COW_COPY_SPECIAL_FILE', 'source'],
    ['ERR_FS_CP_EINVAL', 'COW_COPY_SPECIAL_FILE', 'source'],
    ['ENOSPC', 'COW_COPY_NO_SPACE', 'target'],
    ['EROFS', 'COW_COPY_PERMISSION_DENIED', 'target'],
    ['EIO', 'COW_COPY_FAILED', 'source'],
  ]) {
    await t.test(fsCode, async () => {
      await assert.rejects(cowClone(source, targetPath, {
        forceCopy: true,
        cp: async (_, stage) => {
          const dest = join(String(stage), relativePath);
          await mkdir(dirname(dest), { recursive: true });
          const path = fsCode === 'EROFS' ? undefined
            : fsCode.startsWith('ERR_FS_CP_') ? dest : join(srcReal, relativePath);
          throw Object.assign(new Error(fsCode), { code: fsCode, path, dest });
        },
      }), { code: 'FAILED_PRECONDITION', details: { code, fsCode, path: join(side === 'source' ? srcReal : targetPath, relativePath),
        relativePath, sourcePath: srcReal, targetPath, fallbackReason: FORCE_COPY_REASON } });
      assert.deepEqual(await readdir(dirname(targetPath)), []);
    });
  }
  const error = failedPrecondition('copy rejected');
  await assert.rejects(cowClone(source, targetPath, { forceCopy: true, cp: async () => { throw error; } }), actual => actual === error);
});

test('source inspection requires a strict ancestor to preserve relative sibling links', async t => {
  const { base, root, repo, sibling } = await fixture(t);
  await mkdir(join(repo, 'local'));
  const dependency = join(repo, 'dependency');
  await symlink(relative(repo, sibling), dependency);
  await symlink(join(repo, 'local'), join(repo, 'absolute-local'));
  await symlink('../app/local', join(repo, 'returning-local'));

  for (const allowedSymlinkRoot of [parse(repo).root, repo, sibling, join(base, 'missing')]) {
    await assert.rejects(inspectSourceSymlinks(repo, { allowedSymlinkRoot }), {
      ...invalid, details: { path: dependency },
    });
  }
  await assert.rejects(inspectSourceSymlinks(repo), invalid);
  const alias = join(base, 'workspace-alias');
  await symlink(root, alias);
  const rewrites = await inspectSourceSymlinks(repo, { allowedSymlinkRoot: alias });
  assert.deepEqual(new Map(rewrites.map(({ relLink, relTarget }) => [relLink, relTarget])), new Map([
    ['absolute-local', 'local'],
    ['returning-local', 'local'],
  ]));
  await assert.rejects(inspectSourceSymlinks(repo, { allowedSymlinkRoot: root, forbiddenRoots: [join(repo, 'local')] }), invalid);
});

test('source inspection rejects links through or across its symlink boundary', async t => {
  const setup = await fixture(t);
  const { root, repo, sibling, home, outside } = setup;
  await mkdir(join(sibling, '.hikoo'));
  await symlink(join(sibling, '.hikoo'), join(sibling, 'metadata-alias'));
  await symlink(outside, join(sibling, 'external-alias'));
  await symlink(sibling, join(home, 'sibling-alias'));
  const targetCases = [
    ...rejectedTargets(repo, setup),
    ['escape and return', '../../workspace/sibling'],
    ['allowed root itself', '..'],
    ['canonical .hikoo segment', '../sibling/metadata-alias'],
    ['ancestor of a forbidden root', relative(repo, join(home, '..'))],
    ['lexical overlap with a forbidden root', relative(repo, join(home, 'sibling-alias'))],
    ['a second hop out of the allowed root', '../sibling/external-alias'],
    ['source-side dangling link', '../sibling/missing'],
  ];
  const link = join(repo, 'dependency');
  for (const [name, target] of targetCases) {
    await t.test(name, async test => {
      await symlink(target, link);
      test.after(() => unlink(link));
      await assert.rejects(inspectSourceSymlinks(repo, {
        allowedSymlinkRoot: root, forbiddenRoots: [home],
      }), { ...invalid, details: { path: link } });
    });
  }
});

test('workspace clones keep sibling links within and across workspaces', async t => {
  const { base, root, repo, sibling, service } = await fixture(t);
  const destination = join(base, 'destination');
  await mkdir(destination);
  await service.create({ id: 'source', name: 'Source', rootPath: root });
  await service.create({ id: 'destination', name: 'Destination', rootPath: destination });
  const target = relative(repo, join(sibling, 'dep.txt'));
  await writeFile(join(sibling, 'dep.txt'), 'dependency');
  await symlink(target, join(repo, 'dependency'));

  const same = await service.clone({ workspaceId: 'source', sourcePath: repo, targetPath: 'app-copy' });
  await assertLink(join(same.path, 'dependency'), target);
  assert.equal(await readFile(join(same.path, 'dependency'), 'utf8'), 'dependency');

  const cross = await service.clone({ workspaceId: 'destination', sourcePath: repo, targetPath: 'app' });
  const dependency = join(cross.path, 'dependency');
  await assertLink(dependency, target);
  await assert.rejects(readFile(dependency), { code: 'ENOENT' });
  await service.clone({ workspaceId: 'destination', sourcePath: sibling, targetPath: 'sibling' });
  assert.equal(await readFile(dependency, 'utf8'), 'dependency');
});

test('workspace clone rejects unsafe sibling links before creating the target', async t => {
  const setup = await fixture(t);
  const { root, repo, service } = setup;
  await service.create({ id: 'source', name: 'Source', rootPath: root });
  const link = join(repo, 'dependency');
  for (const [name, target] of rejectedTargets(repo, setup)) {
    await t.test(name, async test => {
      await symlink(target, link);
      test.after(() => unlink(link));
      await assert.rejects(service.clone({ workspaceId: 'source', sourcePath: repo, targetPath: 'app-copy' }), invalid);
      await assert.rejects(lstat(join(root, 'app-copy')), { code: 'ENOENT' });
    });
  }
});

test('worktree rolls back unsafe caches and preserves shared Vortex links', async t => {
  const setup = await fixture(t);
  const { root, repo, service } = setup;
  await git(repo, ['init', '-q', '-b', 'main']);
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
  await git(repo, ['add', '.gitignore']);
  await git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'initial']);
  await git(repo, ['branch', 'feature']);
  await service.create({ id: 'source', name: 'Source', rootPath: root, repos: [{ id: 'app', path: repo }] });

  const scope = join(repo, 'node_modules', '@scope');
  await mkdir(scope, { recursive: true });
  const link = join(scope, 'dependency');
  const memberDir = join(root, 'worktrees', 'dev');
  const worktree = join(memberDir, 'app');
  const request = { workspaceId: 'source', repoId: 'app', memberId: 'dev', branch: 'feature', clonePaths: ['node_modules'] };
  for (const [name, target] of rejectedTargets(scope, setup)) {
    await symlink(target, link);
    await assert.rejects(service.worktree(request), invalid, name);
    await assert.rejects(lstat(worktree), { code: 'ENOENT' }, name);
    assert.deepEqual(await service.worktrees({ workspaceId: 'source' }), [], name);
    await unlink(link);
  }

  const sharedPackage = join(root, 'vortex-of-ai', 'packages', 'core');
  const sharedFile = join(sharedPackage, 'dep.txt');
  await mkdir(sharedPackage, { recursive: true });
  await writeFile(sharedFile, 'shared dependency');
  const target = relative(scope, sharedFile);
  await symlink(target, link);
  await symlink('../../vortex-of-ai', join(memberDir, 'vortex-of-ai'));
  const repoLocal = relative(scope, join(repo, '.gitignore'));
  await symlink(repoLocal, join(scope, 'repo-local'));
  await symlink(scope, join(scope, 'local'));
  const result = await service.worktree(request);
  assert.deepEqual(result.cloned?.copied, ['node_modules']);
  const copiedScope = join(result.path, 'node_modules', '@scope');
  await assertLink(join(copiedScope, 'dependency'), target);
  await assertLink(join(copiedScope, 'repo-local'), repoLocal);
  await assertLink(join(copiedScope, 'local'), '.');
  assert.equal(await readFile(join(copiedScope, 'dependency'), 'utf8'), 'shared dependency');
});
