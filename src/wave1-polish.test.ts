import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_TERMS =
  /友AI之馆|万径通|AI之手|命途|AI的回响|忆庭|AI 市集|AI市集|云石市集|星河阁|Library of AI|Gate of AI|Hand of AI|Path of AI|Echoes of AI|Market of AI/;

function collectFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

describe('library-of-ai Wave 1 polish guards & validation helpers', () => {
  it('#25/#30/#32/#106/#107 pure validation and EOL preservation helpers work accurately', async () => {
    const modUrl = pathToFileURL(resolve(REPO_ROOT, 'ui/src/library-validation.ts')).href;
    const mod = (await import(modUrl)) as {
      MAX_WORKSPACE_NAME_LEN: number;
      detectTextEol: (text: string) => '\r\n' | '\n';
      normalizeTextToLf: (text: string) => string;
      restoreTextEol: (text: string, eol: '\r\n' | '\n') => string;
      isFileDraftDirty: (draftLf: string, fileRawContent: string) => boolean;
      validateWorkspaceName: (name: string) => 'empty' | 'too_long' | null;
      validateGitBranchName: (name: string) => string | null;
      validateCloneRelativePath: (path: string) => string | null;
      isProtectedSandboxPath: (path: string) => boolean;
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

    // Verify WorkspaceFilesPane never initializes editDraft with raw fileData.content, never overwrites editDraft on save,
    // skips preserveEditMode refresh when editorDirtyRef.current is true, and LibraryApp passes tab: 'general' (#27)
    const filesPaneSrc = readFileSync(resolve(REPO_ROOT, 'ui/src/components/WorkspaceFilesPane.tsx'), 'utf8');
    assert.equal(filesPaneSrc.includes('setEditDraft(fileData.content'), false);
    assert.equal(filesPaneSrc.includes('setEditDraft(normalizeTextToLf(wireContent))'), false);
    assert.match(filesPaneSrc, /if\s*\(\s*preserveEditMode\s*&&\s*editorDirtyRef\.current\s*\)/);
    const appSrc = readFileSync(resolve(REPO_ROOT, 'ui/src/LibraryApp.tsx'), 'utf8');
    assert.match(appSrc, /handleNavigateBookmark\(\s*"settings"\s*,\s*undefined\s*,\s*"general"\s*\)/);

    // #30 Workspace name length by Unicode code points
    assert.equal(mod.MAX_WORKSPACE_NAME_LEN, 120);
    assert.equal(mod.validateWorkspaceName('   '), 'empty');
    assert.equal(mod.validateWorkspaceName('🔥'.repeat(120)), null);
    assert.equal(mod.validateWorkspaceName('🔥'.repeat(121)), 'too_long');

    // #106 Git branch name validation
    assert.equal(mod.validateGitBranchName('feat/v0.1.4-polish'), null);
    assert.equal(mod.validateGitBranchName(''), 'empty');
    assert.equal(mod.validateGitBranchName('-bad'), 'invalid');
    assert.equal(mod.validateGitBranchName('a..b'), 'invalid');
    assert.equal(mod.validateGitBranchName('bad name'), 'invalid');
    assert.equal(mod.validateGitBranchName('foo.lock'), 'invalid');
    assert.equal(mod.validateGitBranchName('foo/'), 'invalid');

    // #106 Clone relative path validation
    assert.equal(mod.validateCloneRelativePath(''), 'empty');
    assert.equal(mod.validateCloneRelativePath('packages/app'), null);
    assert.equal(mod.validateCloneRelativePath('/etc/passwd'), 'absolute');
    assert.equal(mod.validateCloneRelativePath('~/secret'), 'absolute');
    assert.equal(mod.validateCloneRelativePath('../escape'), 'escape');
    assert.equal(mod.validateCloneRelativePath('.hikoo/workspace.json'), 'reserved');
    assert.equal(mod.validateCloneRelativePath('foo/.hikoo/bar'), 'reserved');

    // #107 Lightweight frontend sandbox protected path pre-check (strictly `/`, `/Volumes`, `~/.hikoo` & equivalents)
    assert.equal(mod.isProtectedSandboxPath('/'), true);
    assert.equal(mod.isProtectedSandboxPath('/Volumes'), true);
    assert.equal(mod.isProtectedSandboxPath('/Volumes/'), true);
    assert.equal(mod.isProtectedSandboxPath('C:\\'), true);
    assert.equal(mod.isProtectedSandboxPath('~/.hikoo'), true);
    assert.equal(mod.isProtectedSandboxPath('/Users/alice/.hikoo/vault'), true);
    assert.equal(mod.isProtectedSandboxPath('/Users/alice/projects/demo'), false);
    assert.equal(mod.isProtectedSandboxPath('/etc'), false);

    // #32 Export selection reconciliation removes stale deleted IDs
    const rec = mod.reconcileExportSelections(['file:a.md', 'repo:gone', 'file:b.md'], ['file:a.md', 'file:b.md']);
    assert.deepEqual(rec.selections, ['file:a.md', 'file:b.md']);
    assert.deepEqual(rec.removed, ['repo:gone']);
  });

  it('#17/#79/#84/#85 static terminology, EN table, and i18n key completeness guard', () => {
    const uiFiles = [
      resolve(REPO_ROOT, 'ui/index.html'),
      ...collectFiles(resolve(REPO_ROOT, 'ui/src'), ['.ts', '.tsx']),
    ];
    for (const file of uiFiles) {
      const content = readFileSync(file, 'utf8');
      const match = content.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in ${file}`);
      assert.equal(content.includes('概览与仓库'), false, `Stale tab label "概览与仓库" found in ${file}`);
    }

    // Backend user-facing files + manifest title/name (docs/011re)
    for (const rel of ['src/contract.ts', 'src/workspaces.ts', 'src/workspace-trash.ts', 'src/historian.ts', 'src/export.ts', 'src/git.ts', 'src/plugin.ts']) {
      const content = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      const match = content.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in ${rel}`);
    }
    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'plugin.json'), 'utf8')) as {
      name?: string;
      ui?: { title?: string };
    };
    for (const field of [manifest.name ?? '', manifest.ui?.title ?? '']) {
      const match = field.match(LEGACY_TERMS);
      assert.equal(match, null, `Legacy term "${match?.[0]}" found in plugin.json`);
    }

    // Parse i18n keys & ensure zero Han characters in English values
    const i18nText = readFileSync(resolve(REPO_ROOT, 'ui/src/i18n.ts'), 'utf8');
    const keys = new Set<string>();
    for (const m of i18nText.matchAll(/"([a-zA-Z0-9_.-]+)"\s*:\s*\{/g)) {
      keys.add(m[1]);
    }

    for (const m of i18nText.matchAll(/\ben\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
      assert.equal(
        /\p{Script=Han}/u.test(m[1]),
        false,
        `Unexpected CJK character in EN i18n string: "${m[1]}"`,
      );
    }

    // Verify #84 unregisterText includes relay session hiding guidance
    assert.match(i18nText, /"library\.confirm\.unregisterText"[\s\S]*接力会话/);
    assert.match(i18nText, /"library\.confirm\.unregisterText"[\s\S]*relay sessions/i);

    // Every literal t("library....") call in UI must exist in i18n.ts
    for (const file of uiFiles) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue;
      if (file.endsWith('/i18n.ts')) continue;
      const content = readFileSync(file, 'utf8');
      for (const m of content.matchAll(/\bt\(\s*"(library\.[a-zA-Z0-9_.-]+)"/g)) {
        assert.ok(keys.has(m[1]), `Missing i18n key "${m[1]}" referenced in ${file}`);
      }
    }
  });
});
