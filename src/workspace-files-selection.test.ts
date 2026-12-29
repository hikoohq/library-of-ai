import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceFileEntry } from "./contract.js";
import {
  buildSelectionIndex,
  collapseSelectedPaths,
  getWorkspaceFileCheckState,
  pruneSelectedPaths,
  reconcilePendingTrashPaths,
  resolveWorkspaceFilesReloadFilter,
  selectAllRootSelectable,
  toggleWorkspaceFileSelection,
  type DirectoryListingMeta,
  type TreeSelectionContext,
} from "./workspace-files-selection.js";

function makeEntry(
  relativePath: string,
  kind: WorkspaceFileEntry["kind"] = "file",
  extra: Partial<WorkspaceFileEntry> = {},
): WorkspaceFileEntry {
  return {
    name: relativePath.split("/").at(-1) ?? relativePath,
    relativePath,
    kind,
    size: 128,
    mtime: "2026-12-17T00:00:00.000Z",
    ...extra,
  };
}

function makeFixture(): {
  dirEntries: Record<string, WorkspaceFileEntry[]>;
  dirMeta: Record<string, DirectoryListingMeta>;
  ctx: TreeSelectionContext;
} {
  const dirEntries: Record<string, WorkspaceFileEntry[]> = {
    "": [
      makeEntry("docs", "dir"),
      makeEntry("repo", "dir", { isGitRepo: true }),
      makeEntry("a", "dir"),
      makeEntry("ab", "dir"),
      makeEntry("single", "dir"),
      makeEntry("README.md", "file"),
      makeEntry(".hikoo", "dir", { protected: true, hidden: true }),
    ],
    docs: [
      makeEntry("docs/01.md"),
      makeEntry("docs/02.md"),
      makeEntry("docs/sub", "dir"),
    ],
    "docs/sub": [
      makeEntry("docs/sub/deep1.md"),
      makeEntry("docs/sub/deep2.md"),
    ],
    repo: [
      makeEntry("repo/index.ts"),
      makeEntry("repo/util.ts"),
    ],
    a: [
      makeEntry("a/b", "dir"),
      makeEntry("a/x.txt"),
    ],
    "a/b": [
      makeEntry("a/b/c1.txt"),
      makeEntry("a/b/c2.txt"),
    ],
    ab: [
      makeEntry("ab/other.txt"),
    ],
    single: [
      makeEntry("single/only.txt"),
    ],
  };
  const dirMeta: Record<string, DirectoryListingMeta> = {
    "": { hiddenCount: 0, truncated: false },
    docs: { hiddenCount: 0, truncated: false },
    "docs/sub": { hiddenCount: 0, truncated: false },
    repo: { hiddenCount: 1, truncated: false },
    a: { hiddenCount: 0, truncated: false },
    "a/b": { hiddenCount: 0, truncated: false },
    ab: { hiddenCount: 0, truncated: false },
    single: { hiddenCount: 0, truncated: false },
  };
  return {
    dirEntries,
    dirMeta,
    ctx: { dirEntries, dirMeta, showHidden: false, onlyChanged: false },
  };
}

test("W8-16 an incomplete hidden listing cannot turn one selected file into a directory", () => {
  const { ctx } = makeFixture();
  const file = "single/only.txt", current = { ...ctx, showHidden: true };
  const dirMeta = { single: { hiddenCount: 1, truncated: false } };
  assert.deepEqual(toggleWorkspaceFileSelection([], file, true, { ...current, dirMeta }), [file]);
  assert.deepEqual(toggleWorkspaceFileSelection([], file, true, { ...current, dirMeta: {} }), [file]);
});

test("parent selection cascades to loaded and newly expanded children with deduplicated count", () => {
  const { dirEntries, dirMeta } = makeFixture();
  // Initially docs/sub is NOT loaded yet (lazy tree)
  const lazyEntries: Record<string, WorkspaceFileEntry[]> = {
    "": dirEntries[""],
    docs: dirEntries.docs,
  };
  const lazyCtx: TreeSelectionContext = {
    dirEntries: lazyEntries,
    dirMeta,
    showHidden: false,
    onlyChanged: false,
  };

  // Select docs/ before expanding docs/sub
  const selected = toggleWorkspaceFileSelection([], "docs", true, lazyCtx);
  assert.deepEqual(selected, ["docs"]);

  // Later expand docs/sub -> newly loaded grandchildren inherit covered checked state immediately
  const expandedCtx: TreeSelectionContext = {
    dirEntries: { ...lazyEntries, "docs/sub": dirEntries["docs/sub"] },
    dirMeta,
    showHidden: false,
    onlyChanged: false,
  };
  const index = buildSelectionIndex(selected, expandedCtx);
  assert.deepEqual(index.effectivePaths, ["docs"]);
  assert.equal(index.dirCount, 1);
  assert.deepEqual(getWorkspaceFileCheckState(index, dirEntries[""][0], false), {
    checked: true,
    indeterminate: false,
    coveredByParent: false,
  });
  assert.deepEqual(getWorkspaceFileCheckState(index, dirEntries.docs[0], false), {
    checked: true,
    indeterminate: false,
    coveredByParent: true,
  });
  assert.deepEqual(getWorkspaceFileCheckState(index, dirEntries["docs/sub"][0], false), {
    checked: true,
    indeterminate: false,
    coveredByParent: true,
  });

  // Selecting a sibling directory with overlapping prefix ("a" vs "ab") never collides
  const selectedA = toggleWorkspaceFileSelection([], "a", true, { dirEntries, dirMeta, showHidden: false, onlyChanged: false });
  const indexA = buildSelectionIndex(selectedA, { dirEntries, onlyChanged: false });
  assert.deepEqual(getWorkspaceFileCheckState(indexA, dirEntries.ab[0], false), {
    checked: false,
    indeterminate: false,
    coveredByParent: false,
  });
});

test("checking child then parent collapses duplicates and counts only effective targets", () => {
  const { dirEntries, ctx } = makeFixture();
  let sel = toggleWorkspaceFileSelection([], "docs/sub/deep1.md", true, ctx);
  assert.deepEqual(sel, ["docs/sub/deep1.md"]);

  let idx = buildSelectionIndex(sel, ctx);
  assert.equal(getWorkspaceFileCheckState(idx, dirEntries[""][0], false).indeterminate, true);
  assert.equal(getWorkspaceFileCheckState(idx, dirEntries.docs[2], false).indeterminate, true);

  sel = toggleWorkspaceFileSelection(sel, "docs", true, ctx);
  assert.deepEqual(sel, ["docs"]);
  idx = buildSelectionIndex(sel, ctx);
  assert.equal(idx.effectivePaths.length, 1);
  assert.equal(idx.dirCount, 1);

  // Direct collapse helper also removes nested duplicates
  assert.deepEqual(
    collapseSelectedPaths(["docs/01.md", "docs/sub/deep1.md", "docs", "README.md", "docs"]),
    ["docs", "README.md"],
  );
});

test("unchecking a child splits a checked ancestor down and re-checking rolls cleanly back up", () => {
  const { dirEntries, ctx } = makeFixture();
  let sel = toggleWorkspaceFileSelection(["a"], "a/b/c1.txt", false, ctx);
  assert.deepEqual(sel, ["a/x.txt", "a/b/c2.txt"]);

  const idx = buildSelectionIndex(sel, ctx);
  assert.deepEqual(getWorkspaceFileCheckState(idx, dirEntries[""][2], false), {
    checked: false,
    indeterminate: true,
    coveredByParent: false,
  });
  assert.deepEqual(getWorkspaceFileCheckState(idx, dirEntries.a[0], false), {
    checked: false,
    indeterminate: true,
    coveredByParent: false,
  });
  assert.equal(getWorkspaceFileCheckState(idx, dirEntries.a[1], false).checked, true);
  assert.equal(getWorkspaceFileCheckState(idx, dirEntries["a/b"][0], false).checked, false);
  assert.equal(getWorkspaceFileCheckState(idx, dirEntries["a/b"][1], false).checked, true);

  // Re-check c1.txt -> rolls up through a/b all the way to a
  sel = toggleWorkspaceFileSelection(sel, "a/b/c1.txt", true, ctx);
  assert.deepEqual(sel, ["a"]);

  // Unchecking the sole child of a checked directory clears it completely
  assert.deepEqual(toggleWorkspaceFileSelection(["single"], "single/only.txt", false, ctx), []);
});

test("protected, deleted, hidden-bearing, and truncated directories respect safety boundaries", () => {
  const { dirEntries, dirMeta, ctx } = makeFixture();

  // Protected root entry cannot be selected directly or via selectAll
  assert.deepEqual(toggleWorkspaceFileSelection([], ".hikoo", true, ctx), []);
  assert.deepEqual(selectAllRootSelectable(dirEntries), [
    "docs",
    "repo",
    "a",
    "ab",
    "single",
    "README.md",
  ]);

  // Directory with hiddenCount > 0 (e.g. .git) when showHidden=false must NOT silently roll up
  let sel = toggleWorkspaceFileSelection([], "repo/index.ts", true, ctx);
  sel = toggleWorkspaceFileSelection(sel, "repo/util.ts", true, ctx);
  assert.deepEqual(sel, ["repo/index.ts", "repo/util.ts"]);
  const idxHidden = buildSelectionIndex(sel, ctx);
  assert.equal(getWorkspaceFileCheckState(idxHidden, dirEntries[""][1], false).indeterminate, true);
  assert.equal(getWorkspaceFileCheckState(idxHidden, dirEntries[""][1], false).checked, false);

  // When showHidden=true exposes protected .git, checking remaining files still must NOT roll up
  const ctxProtectedChild: TreeSelectionContext = {
    dirEntries: {
      ...dirEntries,
      repo: [...dirEntries.repo, makeEntry("repo/.git", "dir", { protected: true, hidden: true })],
    },
    dirMeta: { ...dirMeta, repo: { hiddenCount: 1, truncated: false } },
    showHidden: true,
    onlyChanged: false,
  };
  let selProt = toggleWorkspaceFileSelection([], "repo/index.ts", true, ctxProtectedChild);
  selProt = toggleWorkspaceFileSelection(selProt, "repo/util.ts", true, ctxProtectedChild);
  assert.deepEqual(selProt, ["repo/index.ts", "repo/util.ts"]);
  // Protected child stays unchecked even if parent repo is explicitly checked
  const idxRepoChecked = buildSelectionIndex(["repo"], ctxProtectedChild);
  assert.deepEqual(
    getWorkspaceFileCheckState(idxRepoChecked, ctxProtectedChild.dirEntries.repo[2], false),
    { checked: false, indeterminate: false, coveredByParent: false },
  );

  // Truncated directory must NOT roll up
  const ctxTruncated: TreeSelectionContext = {
    dirEntries,
    dirMeta: { ...dirMeta, single: { hiddenCount: 0, truncated: true } },
    showHidden: false,
    onlyChanged: false,
  };
  assert.deepEqual(
    toggleWorkspaceFileSelection([], "single/only.txt", true, ctxTruncated),
    ["single/only.txt"],
  );

  // Git deleted ("D") file in onlyChanged mode is unselectable and pruned
  const changedEntries = {
    "": [
      makeEntry("repo/src/App.tsx", "file", { gitStatus: "M" }),
      makeEntry("repo/src/old.ts", "file", { gitStatus: "D" }),
    ],
  };
  const changedCtx: TreeSelectionContext = {
    dirEntries: changedEntries,
    dirMeta: { "": { hiddenCount: 0, truncated: false } },
    showHidden: false,
    onlyChanged: true,
  };
  assert.deepEqual(toggleWorkspaceFileSelection([], "repo/src/old.ts", true, changedCtx), []);
  assert.deepEqual(selectAllRootSelectable(changedEntries), ["repo/src/App.tsx"]);
  assert.deepEqual(
    pruneSelectedPaths(["repo/src/App.tsx", "repo/src/old.ts", "repo/src/gone.ts"], changedCtx),
    ["repo/src/App.tsx"],
  );
});

test("pruneSelectedPaths drops vanished entries while keeping valid and unloaded selections", () => {
  const { ctx } = makeFixture();
  assert.deepEqual(
    pruneSelectedPaths(["docs/01.md", "docs/deleted-externally.md", "README.md", ".hikoo"], ctx),
    ["docs/01.md", "README.md"],
  );
  // Unloaded / invalidated root listing returns empty selection in both filter modes
  assert.deepEqual(pruneSelectedPaths(["docs", "README.md"], { dirEntries: {}, onlyChanged: false }), []);
  assert.deepEqual(pruneSelectedPaths(["docs", "README.md"], { dirEntries: {}, onlyChanged: true }), []);
  // In onlyChanged mode, stale ancestor folders do not shadow valid changed child entries
  const changedCtx = {
    dirEntries: {
      "": [
        makeEntry("folder/note.md", "file", { gitStatus: "M" }),
        makeEntry("folder/deleted.ts", "file", { gitStatus: "D" }),
        makeEntry(".hikoo/meta.json", "file", { protected: true }),
      ],
    },
    onlyChanged: true,
  };
  assert.deepEqual(
    pruneSelectedPaths(["empty", "folder", "folder/note.md", "folder/deleted.ts", ".hikoo/meta.json"], changedCtx),
    ["folder/note.md"],
  );

  // Filter-scoped pending trash drops stale dirtyConfirm token when paths shrink or become empty
  const dirtyPending = { paths: ["folder/note.md", "folder/deleted.ts"], dirtyConfirm: { confirmToken: "tok-1" }, filterScoped: true };
  assert.deepEqual(reconcilePendingTrashPaths(dirtyPending, changedCtx), { paths: ["folder/note.md"], filterScoped: true });
  assert.equal(reconcilePendingTrashPaths(dirtyPending, { dirEntries: {}, onlyChanged: true }), null);
  const stillValid = { paths: ["folder/note.md"], dirtyConfirm: { confirmToken: "tok-2" }, filterScoped: true };
  assert.equal(reconcilePendingTrashPaths(stillValid, changedCtx), stillValid);
  const viewerPending = { paths: ["README.md"], filterScoped: false };
  assert.equal(reconcilePendingTrashPaths(viewerPending, { dirEntries: {}, onlyChanged: true }), viewerPending);

  // Delayed refresh (e.g., post-save or 6s/7s conflict toast) inherits live onlyChanged=true instead of stale false
  const liveFilter = resolveWorkspaceFilesReloadFilter({ showHidden: false, onlyChanged: true });
  assert.deepEqual(liveFilter, { showHidden: false, onlyChanged: true });
  assert.deepEqual(
    resolveWorkspaceFilesReloadFilter({ showHidden: false, onlyChanged: true }, { showHidden: true }),
    { showHidden: true, onlyChanged: true },
  );
  assert.equal(selectAllRootSelectable(changedCtx.dirEntries).length, 1);
  assert.deepEqual(selectAllRootSelectable(changedCtx.dirEntries), ["folder/note.md"]);
});

test("external target sub-items select, roll up below root, and prune cleanly", () => {
  const dirEntries: Record<string, WorkspaceFileEntry[]> = {
    "": [makeEntry("docs", "dir")],
    "x:ext1": [makeEntry("x:ext1/src", "dir"), makeEntry("x:ext1/README.md")],
    "x:ext1/src": [makeEntry("x:ext1/src/a.ts"), makeEntry("x:ext1/src/b.ts")],
  };
  const dirMeta: Record<string, DirectoryListingMeta> = {
    "": { hiddenCount: 0, truncated: false },
    "x:ext1": { hiddenCount: 0, truncated: false },
    "x:ext1/src": { hiddenCount: 0, truncated: false },
  };
  const externalRoots = [{ relativePath: "x:ext1" }, { relativePath: "x:gone", unavailable: true }];
  const ctx: TreeSelectionContext = { dirEntries, dirMeta, showHidden: false, onlyChanged: false, externalRoots };

  // Checking all files inside a subdir rolls up to x:ext1/src, then stops strictly below x:ext1 even when all direct children are selected
  let sel = toggleWorkspaceFileSelection([], "x:ext1/src/a.ts", true, ctx);
  sel = toggleWorkspaceFileSelection(sel, "x:ext1/src/b.ts", true, ctx);
  assert.deepEqual(sel, ["x:ext1/src"]);
  sel = toggleWorkspaceFileSelection(sel, "x:ext1/README.md", true, ctx);
  assert.deepEqual(sel, ["x:ext1/src", "x:ext1/README.md"]);
  assert.deepEqual(pruneSelectedPaths(sel, ctx), ["x:ext1/src", "x:ext1/README.md"]);
});

test("external target root is unselectable, excluded from selectAll, and unavailable roots prune", () => {
  const dirEntries: Record<string, WorkspaceFileEntry[]> = {
    "": [makeEntry("docs", "dir")],
    "x:ext1": [makeEntry("x:ext1/a.ts")],
  };
  const dirMeta: Record<string, DirectoryListingMeta> = {
    "": { hiddenCount: 0, truncated: false },
    "x:ext1": { hiddenCount: 0, truncated: false },
  };
  const ctx: TreeSelectionContext = {
    dirEntries,
    dirMeta,
    showHidden: false,
    onlyChanged: false,
    externalRoots: [{ relativePath: "x:ext1" }, { relativePath: "x:missing", unavailable: true }],
  };

  // Top-level external root and children under unavailable external root cannot be selected
  assert.deepEqual(toggleWorkspaceFileSelection([], "x:ext1", true, ctx), []);
  assert.deepEqual(toggleWorkspaceFileSelection([], "x:missing/a.ts", true, ctx), []);
  // Select-all stays strictly within workspace root entries
  assert.deepEqual(selectAllRootSelectable(dirEntries), ["docs"]);
  // Pruning drops bare external root keys, unavailable roots, and unregistered external roots
  assert.deepEqual(
    pruneSelectedPaths(["x:ext1", "x:ext1/a.ts", "x:missing/a.ts", "x:removed/b.ts"], ctx),
    ["x:ext1/a.ts"],
  );
});
