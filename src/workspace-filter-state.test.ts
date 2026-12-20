import * as assert from "node:assert/strict";
import { test } from "node:test";
import { resolveWorkspacesFilterDetailState } from "./workspace-filter-state.js";

test("R-4: preserves dirty workspace detail across 0-match filter, restores on reset, and clears when clean or discarded", () => {
  const detail = { id: "ws-alpha", name: "Alpha" };

  // 1. Dirty + 0-match filter: detail stays mounted with identical swap key so local draft is never lost.
  const dirtyZero = resolveWorkspacesFilterDetailState({
    createOpen: false,
    createToken: 0,
    hasActiveFilter: true,
    filteredCount: 0,
    editDirty: true,
    selected: "ws-alpha",
    detail,
  });
  assert.equal(dirtyZero.emptyFilteredResults, true);
  assert.equal(dirtyZero.preserveDirtyDetail, true);
  assert.equal(dirtyZero.effectiveDetail, detail);
  assert.equal(dirtyZero.effectiveSelected, "ws-alpha");
  assert.equal(dirtyZero.detailSwapKey, "ws-alpha");

  // 2. Reset filter while dirty: same swap key keeps mounted WorkspaceDetail intact and reveals editor.
  const afterReset = resolveWorkspacesFilterDetailState({
    createOpen: false,
    createToken: 0,
    hasActiveFilter: false,
    filteredCount: 1,
    editDirty: true,
    selected: "ws-alpha",
    detail,
  });
  assert.equal(afterReset.emptyFilteredResults, false);
  assert.equal(afterReset.preserveDirtyDetail, false);
  assert.equal(afterReset.effectiveDetail, detail);
  assert.equal(afterReset.detailSwapKey, "ws-alpha");

  // 3. Confirm discard while 0-match filter active (editDirty -> false): transitions cleanly to empty state.
  const afterDiscard = resolveWorkspacesFilterDetailState({
    createOpen: false,
    createToken: 0,
    hasActiveFilter: true,
    filteredCount: 0,
    editDirty: false,
    selected: "ws-alpha",
    detail,
  });
  assert.equal(afterDiscard.emptyFilteredResults, true);
  assert.equal(afterDiscard.preserveDirtyDetail, false);
  assert.equal(afterDiscard.effectiveDetail, undefined);
  assert.equal(afterDiscard.effectiveSelected, "");
  assert.equal(afterDiscard.detailSwapKey, "empty-filter");

  // 4. Clean + 0-match filter: clears unrelated detail immediately.
  const cleanZero = resolveWorkspacesFilterDetailState({
    createOpen: false,
    createToken: 0,
    hasActiveFilter: true,
    filteredCount: 0,
    editDirty: false,
    selected: "ws-alpha",
    detail,
  });
  assert.equal(cleanZero.effectiveDetail, undefined);
  assert.equal(cleanZero.detailSwapKey, "empty-filter");
});
