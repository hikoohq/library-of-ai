import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('library-of-ai slice-2 UI models (#84/#107/#113/#118/#132)', () => {
  it('workspace-relay-summary formats relay badges, unregister copy, and filters empty cleanup affected repos', async () => {
    const mod = (await import(pathToFileURL(resolve(REPO_ROOT, 'ui/src/workspace-relay-summary.ts')).href)) as {
      readWorkspaceRelayCount: (ws?: { relayThreadCount?: number } | null) => number;
      formatWorkspaceRelayBadge: (
        ws: { relayThreadCount?: number } | null | undefined,
        fmt: (n: number) => string,
      ) => string | null;
      resolveUnregisterConfirmText: (
        target: { rootMissing?: boolean; relayThreadCount?: number } | null | undefined,
        copy: { missing: string; plain: string; withRelays: (n: number) => string },
      ) => string;
      filterNamedCleanupAffectedRepos: <T extends { relativePath?: string }>(
        affected: readonly T[] | undefined,
        itemPath: string | undefined,
      ) => T[];
      isAbsoluteFilesystemPath: (v: string) => boolean;
      pathBasename: (p: string) => string;
    };

    assert.equal(mod.readWorkspaceRelayCount({ relayThreadCount: 0 }), 0);
    assert.equal(mod.readWorkspaceRelayCount({ relayThreadCount: 3 }), 3);
    assert.equal(mod.readWorkspaceRelayCount(undefined), 0);

    assert.equal(mod.formatWorkspaceRelayBadge({ relayThreadCount: 0 }, (n) => `接力 ${n}`), null);
    assert.equal(mod.formatWorkspaceRelayBadge({ relayThreadCount: 2 }, (n) => `接力 ${n}`), '接力 2');

    const copy = {
      missing: 'missing-copy',
      plain: 'plain-copy',
      withRelays: (n: number) => `relays-${n}`,
    };
    assert.equal(mod.resolveUnregisterConfirmText({ rootMissing: true, relayThreadCount: 4 }, copy), 'missing-copy');
    assert.equal(mod.resolveUnregisterConfirmText({ relayThreadCount: 0 }, copy), 'plain-copy');
    assert.equal(mod.resolveUnregisterConfirmText({ relayThreadCount: 4 }, copy), 'relays-4');

    // Empty relativePath (e.g. root .hikoo entry) must be filtered out so no blank affected repo list renders
    const filtered = mod.filterNamedCleanupAffectedRepos(
      [{ relativePath: '' }, { relativePath: '   ' }, { relativePath: 'repo-a' }, { relativePath: 'self' }],
      'self',
    );
    assert.deepEqual(filtered, [{ relativePath: 'repo-a' }]);
    assert.deepEqual(mod.filterNamedCleanupAffectedRepos([{ relativePath: '' }], '.hikoo'), []);

    assert.equal(mod.isAbsoluteFilesystemPath('/Users/demo/ws'), true);
    assert.equal(mod.isAbsoluteFilesystemPath('relative/ws'), false);
    assert.equal(mod.pathBasename('/Users/demo/ws/'), 'ws');
  });

  it('workspace-files-model classifies WORKSPACE_FILE_NOT_FOUND and FILE_CONFLICT cleanly', async () => {
    const mod = (await import(pathToFileURL(resolve(REPO_ROOT, 'ui/src/workspace-files-model.ts')).href)) as {
      classifyWorkspaceFileSaveError: (err: unknown) => { kind: string; code: string };
      splitEntryPath: (p: string) => { fileName: string; dirPath: string };
      pathMatchesDeleted: (file: string, deleted: readonly string[]) => boolean;
      isProtectedWorkspaceFilePath: (p: string | null, reason?: string) => boolean;
      gitStatusTone: (status?: string) => string;
    };

    assert.deepEqual(
      mod.classifyWorkspaceFileSaveError({ details: { code: 'WORKSPACE_FILE_NOT_FOUND', path: 'notes.md' } }),
      { kind: 'not_found', code: 'WORKSPACE_FILE_NOT_FOUND' },
    );
    assert.deepEqual(
      mod.classifyWorkspaceFileSaveError({ details: { code: 'FILE_CONFLICT' } }),
      { kind: 'conflict', code: 'FILE_CONFLICT' },
    );
    assert.deepEqual(mod.classifyWorkspaceFileSaveError(new Error('other')), { kind: 'other', code: '' });

    assert.deepEqual(mod.splitEntryPath('a/b/c.ts'), { fileName: 'c.ts', dirPath: 'a/b' });
    assert.deepEqual(mod.splitEntryPath('root.md'), { fileName: 'root.md', dirPath: '' });
    assert.equal(mod.pathMatchesDeleted('dir/a.ts', ['dir']), true);
    assert.equal(mod.pathMatchesDeleted('dir2/a.ts', ['dir']), false);
    assert.equal(mod.isProtectedWorkspaceFilePath('.hikoo/workspace.json'), true);
    assert.equal(mod.isProtectedWorkspaceFilePath('README.md'), false);
    assert.equal(mod.gitStatusTone('M'), 'waiting');
    assert.equal(mod.gitStatusTone('D'), 'error');
  });

  it('library-of-ai title uses Workspaces branding and maps structured error codes', () => {
    const html = readFileSync(resolve(REPO_ROOT, 'ui/index.html'), 'utf8');
    assert.match(html, /<title>工作区 · Workspaces<\/title>/);

    const typesSrc = readFileSync(resolve(REPO_ROOT, 'ui/src/library-types.ts'), 'utf8');
    assert.match(typesSrc, /WORKSPACE_FILE_NOT_FOUND/);
    assert.match(typesSrc, /REPO_PATH_NOT_FOUND/);
    assert.match(typesSrc, /EXPORT_DEST_ANCESTOR_OF_WORKSPACE/);
    assert.match(typesSrc, /EXPORT_DEST_INSIDE_WORKSPACE/);
  });
});
