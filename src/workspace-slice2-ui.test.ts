import * as assert from 'node:assert/strict';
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
      shouldRefreshOverviewOnTabChange: (
        prev: { id: string; subTab: string },
        next: { id: string; subTab: string; rootMissing?: boolean },
      ) => boolean;
      buildWorkspaceDetailValidationIssues: (input: Record<string, unknown>) => Array<{
        fieldId: string;
        tabId: string;
        label: string;
        message: string;
      }>;
    };

    // C5: switching workspace ID on overview must NOT trigger duplicate refresh; switching tab within same workspace does
    assert.equal(
      mod.shouldRefreshOverviewOnTabChange({ id: 'ws-a', subTab: 'overview' }, { id: 'ws-b', subTab: 'overview' }),
      false,
    );
    assert.equal(
      mod.shouldRefreshOverviewOnTabChange({ id: 'ws-a', subTab: 'files' }, { id: 'ws-a', subTab: 'overview' }),
      true,
    );
    assert.equal(
      mod.shouldRefreshOverviewOnTabChange(
        { id: 'ws-a', subTab: 'files' },
        { id: 'ws-a', subTab: 'overview', rootMissing: true },
      ),
      false,
    );

    // #143②: repo validation issues route to the "branches" sub-tab
    const repoIssues = mod.buildWorkspaceDetailValidationIssues({
      idPrefix: 'p',
      pageConfigDirty: true,
      basicDirty: false,
      tagsDirty: false,
      reposDirty: true,
      portRangeDirty: false,
      nameIssue: null,
      userTags: [],
      repos: [{ uid: 1, id: '', path: '' }],
      reservedRepoIds: ['worktrees', 'artifacts'],
      validateId: () => ({ valid: false, message: 'required' }),
      labels: { name: 'n', rootRebind: 'r', tags: 't', repoId: 'id', repoPath: 'path', portRange: 'port' },
      messages: { nameRequired: 'nr', nameTooLong: 'nl', tagsOverLimit: 'to', tagsTooLong: 'tl', repoPathRequired: 'rp' },
    });
    assert.equal(repoIssues.length, 2);
    assert.ok(repoIssues.every((issue) => issue.tabId === 'branches'));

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
      buildExternalRootDisplayMap: (roots: readonly { relativePath: string; name: string; path: string }[]) => Map<string, { label: string; parentDisplay: string }>;
      formatWorkspaceDisplayPath: (p: string, map: ReadonlyMap<string, { label: string; parentDisplay: string; root: { path: string } }>) => { displayPath: string; fullPath: string; isExternal: boolean };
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
    assert.equal(mod.isProtectedWorkspaceFilePath('x:ext1'), true);
    assert.equal(mod.isProtectedWorkspaceFilePath('x:ext1/.git/HEAD'), true);
    assert.equal(mod.isProtectedWorkspaceFilePath('x:ext1/src/app.ts'), false);
    assert.equal(mod.isProtectedWorkspaceFilePath('README.md'), false);
    assert.equal(mod.gitStatusTone('M'), 'waiting');
    assert.equal(mod.gitStatusTone('D'), 'error');

    const map = mod.buildExternalRootDisplayMap([
      { relativePath: 'x:1', name: 'api', path: '/Users/nako/work/team-a/api' },
      { relativePath: 'x:2', name: 'api', path: '/Users/nako/work/team-b/api' },
      { relativePath: 'x:3', name: 'docs-ext', path: '/tmp/docs-ext' },
    ]);
    assert.equal(map.get('x:1')?.label, 'team-a/api');
    assert.equal(map.get('x:2')?.label, 'team-b/api');
    assert.equal(map.get('x:3')?.label, 'docs-ext');
    assert.equal(map.get('x:3')?.parentDisplay, '/tmp');
    assert.deepEqual(mod.formatWorkspaceDisplayPath('x:1/src/index.ts', map as never), {
      displayPath: 'team-a/api/src/index.ts',
      fullPath: '/Users/nako/work/team-a/api/src/index.ts',
      isExternal: true,
      externalRoot: map.get('x:1'),
    });
  });

  it('external target rework helpers cap huge dir renders, prune oversized restores, and disambiguate confirm targets (F1/F2/F3/F4)', async () => {
    const mod = (await import(pathToFileURL(resolve(REPO_ROOT, 'ui/src/workspace-files-model.ts')).href)) as {
      MAX_RENDERED_DIR_ENTRIES: number;
      sliceRenderedDirEntries: <T>(
        entries: readonly T[],
        limit?: number,
        truncated?: boolean,
      ) => {
        visible: readonly T[];
        omittedCount: number;
        capNotice: { kind: string; shown?: number; omitted?: number };
      };
      pruneOversizedExpandedDirs: (
        expanded: Readonly<Record<string, boolean>>,
        dirEntries: Readonly<Record<string, readonly unknown[]>>,
        limit?: number,
      ) => { expandedDirs: Record<string, boolean>; droppedDirs: string[] };
      summarizeVisibleHiddenCount: (input: {
        rootHiddenCount: number;
        dirHiddenCounts: Readonly<Record<string, number>>;
        expandedDirs: Readonly<Record<string, boolean>>;
        externalRoots?: readonly { relativePath: string; name: string; path: string; unavailable?: true }[];
        onlyChanged: boolean;
      }) => { count: number; hasUnloadedExternal: boolean };
      buildExternalRootDisplayMap: (roots: readonly { relativePath: string; name: string; path: string }[]) => Map<string, { label: string; parentDisplay: string }>;
      formatWorkspaceDisplayPath: (p: string, map: ReadonlyMap<string, unknown>) => { displayPath: string; fullPath: string; isExternal: boolean };
      describeConfirmTarget: (p: string, map: ReadonlyMap<string, unknown>) => { isExternal: boolean; primaryPath: string; fullPath?: string };
    };

    // F1: render cap + auto-collapse oversized dir on refresh + honest hidden count across external roots
    const huge = Array.from({ length: mod.MAX_RENDERED_DIR_ENTRIES + 42 }, (_, i) => i);
    const sliced = mod.sliceRenderedDirEntries(huge);
    assert.equal(sliced.visible.length, mod.MAX_RENDERED_DIR_ENTRIES);
    assert.equal(sliced.omittedCount, 42);
    assert.deepEqual(sliced.capNotice, { kind: 'exact', shown: mod.MAX_RENDERED_DIR_ENTRIES, omitted: 42 });
    assert.deepEqual(mod.sliceRenderedDirEntries(huge, mod.MAX_RENDERED_DIR_ENTRIES, true).capNotice, {
      kind: 'truncated',
      shown: mod.MAX_RENDERED_DIR_ENTRIES,
    });
    assert.deepEqual(
      mod.pruneOversizedExpandedDirs(
        { 'x:1': true, 'x:1/node_modules': true, 'x:1/node_modules/pkg': true, docs: true },
        { 'x:1': [1, 2], 'x:1/node_modules': huge, docs: [1] },
      ),
      { expandedDirs: { 'x:1': true, docs: true }, droppedDirs: ['x:1/node_modules', 'x:1/node_modules/pkg'] },
    );
    const extList = [{ relativePath: 'x:1', name: 'Atlas', path: '/tmp/.acc/materials/Atlas' }];
    assert.deepEqual(
      mod.summarizeVisibleHiddenCount({ rootHiddenCount: 1, dirHiddenCounts: {}, expandedDirs: {}, externalRoots: extList, onlyChanged: false }),
      { count: 1, hasUnloadedExternal: true },
    );
    assert.deepEqual(
      mod.summarizeVisibleHiddenCount({ rootHiddenCount: 1, dirHiddenCounts: { 'x:1': 2 }, expandedDirs: { 'x:1': true }, externalRoots: extList, onlyChanged: false }),
      { count: 3, hasUnloadedExternal: false },
    );

    // F2 + F3 + F4: local docs/note.md vs external /projects/docs/note.md, trailing distinguishing parent, no raw x: fallback
    const map = mod.buildExternalRootDisplayMap([
      { relativePath: 'x:docs', name: 'docs', path: '/projects/docs' },
      { relativePath: 'x:a1', name: 'Atlas', path: '/tmp/.files-acceptance-JH8rWV/project/Atlas' },
      { relativePath: 'x:a2', name: 'Atlas', path: '/tmp/.files-acceptance-JH8rWV/materials/Atlas' },
    ]);
    assert.equal(map.get('x:a1')?.parentDisplay, '…/project');
    assert.equal(map.get('x:a2')?.parentDisplay, '…/materials');
    assert.deepEqual(mod.describeConfirmTarget('docs/note.md', map), { isExternal: false, primaryPath: 'docs/note.md' });
    assert.deepEqual(mod.describeConfirmTarget('x:docs/note.md', map), {
      isExternal: true,
      primaryPath: 'docs/note.md',
      fullPath: '/projects/docs/note.md',
    });
    assert.equal(mod.formatWorkspaceDisplayPath('x:unknown123/a.txt', new Map()).displayPath, 'a.txt');
  });
});
