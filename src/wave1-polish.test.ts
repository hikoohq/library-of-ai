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

  it('M-12: guards unregister on dirty editor (save/cancel/fail/discard) while keeping bound-group block', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      planUnregisterWithEditorGuard: (input: {
        hasBoundGroup?: boolean;
        editorDirty: boolean;
        dirtyFilePath?: string | null;
        rootMissing?: boolean;
      }) => { action: string; fileName?: string; canSave?: boolean };
      runUnregisterGuardChoice: (input: {
        choice: 'save' | 'discard' | 'cancel';
        saveFile: () => Promise<boolean>;
        proceedUnregister: () => void;
      }) => Promise<string>;
    };

    assert.deepEqual(
      mod.planUnregisterWithEditorGuard({ editorDirty: true, dirtyFilePath: 'docs/notes.md' }),
      { action: 'prompt', fileName: 'notes.md', canSave: true },
    );
    assert.deepEqual(
      mod.planUnregisterWithEditorGuard({ hasBoundGroup: true, editorDirty: true, dirtyFilePath: 'docs/notes.md' }),
      { action: 'blocked' },
    );

    let proceeded = 0;
    assert.equal(
      await mod.runUnregisterGuardChoice({ choice: 'save', saveFile: async () => true, proceedUnregister: () => { proceeded += 1; } }),
      'proceeded',
    );
    assert.equal(proceeded, 1);

    assert.equal(
      await mod.runUnregisterGuardChoice({ choice: 'save', saveFile: async () => false, proceedUnregister: () => { proceeded += 1; } }),
      'save-failed',
    );
    assert.equal(
      await mod.runUnregisterGuardChoice({ choice: 'cancel', saveFile: async () => true, proceedUnregister: () => { proceeded += 1; } }),
      'cancelled',
    );
    assert.equal(proceeded, 1);

    assert.equal(
      await mod.runUnregisterGuardChoice({ choice: 'discard', saveFile: async () => false, proceedUnregister: () => { proceeded += 1; } }),
      'proceeded',
    );
    assert.equal(proceeded, 2);
  });

  it('M-13: switching from worktree to create-branch preserves selected repo and refuses silent fallback when invalid', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      resolveGitDrawerRepoSelection: (repos: readonly { id: string }[], requestedRepoId?: string) => {
        repoId: string;
        targetInvalid: boolean;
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
  });
});
