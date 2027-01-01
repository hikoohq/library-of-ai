import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
describe('library-of-ai file editing and export selection', () => {
  it('#25/#32 preserves file line endings and prunes removed export selections', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      detectTextEol: (text: string) => '\r\n' | '\n';
      normalizeTextToLf: (text: string) => string;
      restoreTextEol: (text: string, eol: '\r\n' | '\n') => string;
      isFileDraftDirty: (draftLf: string, fileRawContent: string) => boolean;
      reconcileExportSelections: (prevSelections: readonly string[], nextEntries: readonly string[]) => {
        selections: string[];
        removed: string[];
      };
    };

    // #25 CRLF preservation & LF-normalized dirty/discard baseline
    assert.equal(mod.detectTextEol('a\r\nb\r\n'), '\r\n');
    assert.equal(mod.detectTextEol('a\nb\n'), '\n');
    assert.equal(mod.normalizeTextToLf('a\r\nb\rc'), 'a\nb\nc');
    assert.equal(mod.restoreTextEol('a\nb\nc', '\r\n'), 'a\r\nb\r\nc');
    assert.equal(mod.restoreTextEol('a\nb', '\n'), 'a\nb');

    // Entering edit on a CRLF file with editBaseContent must NOT be dirty; editing makes it dirty; discard clears dirty
    const crlfRaw = 'line1\r\nline2\r\n';
    const baseLf = mod.normalizeTextToLf(crlfRaw);
    assert.equal(mod.isFileDraftDirty(baseLf, crlfRaw), false);
    assert.equal(mod.isFileDraftDirty(`${baseLf}line3`, crlfRaw), true);
    assert.equal(mod.isFileDraftDirty(baseLf, crlfRaw), false);

    // #24/#25/#83 Pure-subtraction save invariant: advancing baseline without overwriting editDraft
    // preserves in-flight typing ("ABC" vs saved "AB" -> still dirty) and auto-cleans untouched saves ("AB" vs "AB" -> clean)
    assert.equal(mod.isFileDraftDirty('ABC', 'AB'), true);
    assert.equal(mod.isFileDraftDirty('AB', 'AB'), false);

    // #32 Export selection reconciliation removes stale deleted IDs
    const rec = mod.reconcileExportSelections(['file:a.md', 'repo:gone', 'file:b.md'], ['file:a.md', 'file:b.md']);
    assert.deepEqual(rec.selections, ['file:a.md', 'file:b.md']);
    assert.deepEqual(rec.removed, ['repo:gone']);
  });

  it('v0.1.6 routes embedded CLI launches and history resumes to written-chat cli-groups while keeping standalone cli-workbench', () => {
    const appSrc = readFileSync(resolve(REPO_ROOT, 'ui/src/LibraryApp.tsx'), 'utf8');
    const historySrc = readFileSync(resolve(REPO_ROOT, 'ui/src/components/WorkspaceHistoryPane.tsx'), 'utf8');
    assert.doesNotMatch(appSrc, /pageId:\s*"cli-workbench"/);
    const navMatches = appSrc.match(/pageId:\s*"written-chat"[\s\S]{0,160}tab:\s*"cli-groups"/g) ?? [];
    assert.equal(navMatches.length, 2, 'both handleResumedWorkbench and handleIdentityLaunched must route to written-chat cli-groups');
    assert.match(appSrc, /result\.cwd/);
    assert.match(appSrc, /<CliWorkbench[\s\S]*surface="standalone"/);
    assert.match(historySrc, /return \{ mode: "embedded", terminalId: res\?\.session\?\.terminalId, cwd, label \};/);
  });

  it('M-12: guards unregister when either config or file editor has unsaved edits', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      planUnregisterWithEditorGuard: (input: {
        fileDirty: boolean;
        configDirty: boolean;
        dirtyFilePath?: string | null;
        rootMissing?: boolean;
      }) => { action: string; kind?: string; fileName?: string; canSave?: boolean };
    };

    assert.deepEqual(
      mod.planUnregisterWithEditorGuard({ fileDirty: false, configDirty: false }),
      { action: 'proceed' },
    );
    assert.deepEqual(
      mod.planUnregisterWithEditorGuard({ fileDirty: false, configDirty: true }),
      { action: 'prompt', kind: 'config', fileName: '', canSave: true },
    );
    assert.deepEqual(
      mod.planUnregisterWithEditorGuard({ fileDirty: true, configDirty: true, dirtyFilePath: 'docs/notes.md', rootMissing: true }),
      { action: 'prompt', kind: 'both', fileName: 'notes.md', canSave: false },
    );
  });

  it('M-13: preserves selected repo on switch, refuses silent fallback, and formats readable repo labels', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      resolveGitDrawerRepoSelection: (repos: readonly { id: string }[], requestedRepoId?: string) => {
        repoId: string;
        targetInvalid: boolean;
      };
      formatGitRepoSelectOption: (repo: { id: string; name?: string; path: string }) => {
        value: string;
        label: string;
      };
    };

    assert.deepEqual(
      mod.resolveGitDrawerRepoSelection([{ id: 'repo-a' }, { id: 'repo-b' }], 'repo-b'),
      { repoId: 'repo-b', targetInvalid: false },
    );
    assert.deepEqual(
      mod.resolveGitDrawerRepoSelection([{ id: 'repo-a' }], 'repo-b'),
      { repoId: '', targetInvalid: true },
    );
    assert.deepEqual(
      mod.formatGitRepoSelectOption({ id: 'repo-b', path: '/private/tmp/sk/6e39e568/ws/repo-b' }),
      { value: 'repo-b', label: 'repo-b · …/ws/repo-b' },
    );
  });

  it('W19 F5: preserves selectable cleanup item ids across re-inspect', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      preserveSelectableCleanupIds: (
        prevCheckedIds: ReadonlySet<string>,
        categories: readonly { readonly items: readonly { readonly id: string; readonly selectable: boolean }[] }[],
      ) => Set<string>;
    };

    assert.deepEqual(
      [
        ...mod.preserveSelectableCleanupIds(new Set(['.hikoo', 'blocked-item']), [
          {
            items: [
              { id: '.hikoo', selectable: true },
              { id: 'blocked-item', selectable: false },
            ],
          },
        ]),
      ],
      ['.hikoo'],
    );
  });

  it('preserves mixed script line endings between two edits', async () => {
    const { restoreTextEolFromOriginal: restore } = await import(pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href);
    const original = '#!/bin/sh\nif true\nthen\n# win\r\necho old\nfi\n';
    const edited = '#!/bin/sh\n# added\nif true\nthen\n# win\r\necho new\nfi\n';
    assert.equal(restore(edited.replace(/\r/g, ''), original), edited);
    assert.equal(restore(original.replace(/\r/g, ''), edited), original);
  });

  it('keeps the shell conditional on LF when a blank line is inserted and a comment changes', async () => {
    const { restoreTextEolFromOriginal: restore } = await import(pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href);
    const original = '#!/bin/sh\nif true; then\n\n# old\r\necho ok\nfi\n';
    const edited = '#!/bin/sh\n\nif true; then\n\n# new\r\necho ok\nfi\n';
    assert.equal(restore(edited.replace(/\r/g, ''), original), edited);
  });

  it('D4-01: preserves untouched LF/CRLF line endings when editing mixed-EOL scripts', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      detectTextEol: (text: string) => '\r\n' | '\n';
      normalizeTextToLf: (text: string) => string;
      restoreTextEolFromOriginal: (draftLf: string, originalRaw: string) => string;
    };

    const mixedScript = '#!/bin/sh\necho ok\n# win note\r\nexit 0\n';
    assert.equal(mod.detectTextEol(mixedScript), '\n');
    const edited = mod.normalizeTextToLf(mixedScript).replace('echo ok', 'echo hi');
    assert.equal(
      mod.restoreTextEolFromOriginal(edited, mixedScript),
      '#!/bin/sh\necho hi\n# win note\r\nexit 0\n',
    );

    // Boundaries: inserting a line uses dominant LF without corrupting untouched CRLF; pure CRLF stays CRLF;
    // adding/removing trailing newline keeps untouched lines intact.
    const inserted = mod.normalizeTextToLf(mixedScript).replace('echo ok\n', 'echo ok\necho added\n');
    assert.equal(
      mod.restoreTextEolFromOriginal(inserted, mixedScript),
      '#!/bin/sh\necho ok\necho added\n# win note\r\nexit 0\n',
    );
    assert.equal(mod.restoreTextEolFromOriginal('a\nb\nc\n', 'a\r\nb\r\n'), 'a\r\nb\r\nc\r\n');
    assert.equal(mod.restoreTextEolFromOriginal('a\nb\nc\n', 'a\r\nb\nc'), 'a\r\nb\nc\n');
  });
});
