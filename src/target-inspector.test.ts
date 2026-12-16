import { strict as assert } from 'node:assert';
import { access, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, parse, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_WORKSPACES_DIR_NAME } from '@hikoo-core/ai-law-contracts';
import { writeResource } from '@hikoo-core/ai-scroll-spec';
import { inspectTargets } from './target-inspector.js';

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(process.cwd(), '.target-inspector-test-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'profile'), userHome = join(base, 'user');
  const alpha = join(base, 'alpha'), beta = join(base, 'beta');
  const volumes = [alpha, beta];
  await mkdir(join(home, 'desktop'), { recursive: true });
  await mkdir(userHome);
  const readOnly = new Set<string>();
  const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
  const runtime = {
    userHome,
    async stat(path: string) {
      const info = await stat(path);
      info.dev = volumes.findIndex(root => within(root, path)) + 2;
      return info;
    },
    async access(path: string, mode: number) {
      if ([...readOnly].some(root => within(root, path))) throw Object.assign(new Error('Read-only volume'), { code: 'EROFS' });
      await access(path, mode);
    },
  };
  return { base, home, userHome, alpha, beta, readOnly, runtime };
}

test('target inspection compares missing storage parents and recommends the source volume in both directions', async t => {
  const { base, home, userHome, alpha, runtime } = await fixture(t);
  const external = join(alpha, 'external-project'), local = join(userHome, 'local-project');
  await mkdir(external, { recursive: true });
  await mkdir(local);
  await writeFile(join(home, 'desktop', 'ui-preferences.json'), JSON.stringify({ defaultWorkspacesDir: '~/pending/workspaces' }));

  const externalStorage = join(alpha, DEFAULT_WORKSPACES_DIR_NAME);
  const forward = await inspectTargets(home, [external], undefined, ' ', runtime);
  assert.equal(forward.normalizedTargets[0].crossVolume, true);
  assert.deepEqual(forward.crossVolume, {
    storageParentDir: join(userHome, 'pending', 'workspaces'),
    crossVolumeSourcePaths: [external],
    multipleSourceVolumes: false,
    suggestedStorageParentDir: externalStorage,
    volumes: [{ volumeRoot: alpha, sourcePaths: [external], matchesStorage: false, suggestedStorageParentDir: externalStorage }],
  });

  const alias = join(base, 'alias');
  await symlink(alpha, alias, 'junction');
  const switched = await inspectTargets(home, [external], 'isolated-copy', join(alias, DEFAULT_WORKSPACES_DIR_NAME), runtime);
  const inPlace = await inspectTargets(home, [external], 'in-place', undefined, runtime);
  const draft = await inspectTargets(home, [external], 'isolated-copy', 'relative-parent', runtime);
  for (const result of [switched, inPlace, draft]) {
    assert.equal(result.crossVolume, undefined);
    assert.equal(result.normalizedTargets[0].crossVolume, undefined);
  }

  const reverse = await inspectTargets(home, [local], 'isolated-copy', externalStorage, runtime);
  assert.equal(reverse.crossVolume?.suggestedStorageParentDir, join(userHome, DEFAULT_WORKSPACES_DIR_NAME));
});

test('target inspection ranks source volumes and skips registered, overlapping and read-only storage', async t => {
  const { base, home, userHome, alpha, beta, readOnly, runtime } = await fixture(t);
  const first = join(alpha, 'projects', 'nested', 'source'), second = join(alpha, 'projects', DEFAULT_WORKSPACES_DIR_NAME);
  const local = join(userHome, 'local'), readOnlySource = join(beta, 'project');
  for (const path of [first, second, local, readOnlySource]) await mkdir(path, { recursive: true });
  readOnly.add(beta);
  await writeResource(home, 'workspace', 'registered', { name: 'Registered', rootPath: join(alpha, DEFAULT_WORKSPACES_DIR_NAME) });

  const storage = join(userHome, 'managed');
  const result = await inspectTargets(home, [readOnlySource, local, first, second], 'isolated-copy', storage, runtime);
  const suggestion = join(alpha, 'projects', 'nested', DEFAULT_WORKSPACES_DIR_NAME);
  assert.deepEqual(result.normalizedTargets.map(row => row.crossVolume), [true, undefined, true, true]);
  assert.deepEqual(result.crossVolume?.crossVolumeSourcePaths, [readOnlySource, first, second]);
  assert.equal(result.crossVolume?.multipleSourceVolumes, true);
  assert.equal(result.crossVolume?.suggestedStorageParentDir, suggestion);
  assert.deepEqual(result.crossVolume?.volumes, [
    { volumeRoot: alpha, sourcePaths: [first, second], matchesStorage: false, suggestedStorageParentDir: suggestion },
    { volumeRoot: parse(base).root, sourcePaths: [local], matchesStorage: true, suggestedStorageParentDir: join(userHome, DEFAULT_WORKSPACES_DIR_NAME) },
    { volumeRoot: beta, sourcePaths: [readOnlySource], matchesStorage: false },
  ]);
  const reversed = await inspectTargets(home, [readOnlySource, local, second, first], 'isolated-copy', storage, runtime);
  assert.equal(reversed.crossVolume?.suggestedStorageParentDir, suggestion);
});
