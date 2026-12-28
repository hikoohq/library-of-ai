import {
  collapseSelectedPaths,
  isDescendantPath,
  isSameOrDescendantPath,
  pruneSelectedPaths,
  toggleWorkspaceFileSelection,
  type TreeSelectionContext,
} from "../../src/workspace-files-selection.js";
import { pathMatchesDeleted } from "./workspace-files-model.js";

export interface WorkspaceBatchSelection {
  paths: string[];
  /** Auto-rolled-up parent directory -> exact user-checked paths that rolled up into it. */
  rolledUpSources: Record<string, string[]>;
}

export const EMPTY_BATCH_SELECTION: WorkspaceBatchSelection = {
  paths: [],
  rolledUpSources: {},
};

export function toggleBatchSelection(
  state: WorkspaceBatchSelection,
  targetPath: string,
  nextChecked: boolean,
  ctx: TreeSelectionContext,
): WorkspaceBatchSelection {
  const nextPaths = toggleWorkspaceFileSelection(state.paths, targetPath, nextChecked, ctx);
  const nextSet = new Set(nextPaths);
  const rolledUpSources: Record<string, string[]> = {};
  for (const [dir, sources] of Object.entries(state.rolledUpSources)) {
    if (nextSet.has(dir) && !(nextChecked && targetPath === dir)) {
      rolledUpSources[dir] = sources;
    }
  }
  if (nextChecked) {
    const rolledAncestor = nextPaths.find(
      (p) => isDescendantPath(targetPath, p) && !state.paths.includes(p),
    );
    if (rolledAncestor) {
      const sources: string[] = [];
      for (const p of state.paths) {
        if (isSameOrDescendantPath(p, rolledAncestor)) {
          sources.push(...(state.rolledUpSources[p] ?? [p]));
        }
      }
      sources.push(targetPath);
      rolledUpSources[rolledAncestor] = collapseSelectedPaths(sources);
    }
  }
  return { paths: nextPaths, rolledUpSources };
}

/**
 * Expands any auto-rolled-up parent whose directory cache was evicted back to its original user-checked paths.
 * Explicitly selected directories are never altered.
 */
export function expandEvictedRolledUpParents(
  state: WorkspaceBatchSelection,
  loadedDirs: Readonly<Record<string, unknown>>,
): WorkspaceBatchSelection {
  const rolledDirs = Object.keys(state.rolledUpSources);
  if (rolledDirs.length === 0) return state;
  let changed = false;
  const nextPaths: string[] = [];
  const nextRolled: Record<string, string[]> = {};
  for (const path of state.paths) {
    const sources = state.rolledUpSources[path];
    if (sources && !Object.hasOwn(loadedDirs, path)) {
      nextPaths.push(...sources);
      changed = true;
    } else {
      nextPaths.push(path);
      if (sources) nextRolled[path] = sources;
    }
  }
  return changed ? { paths: collapseSelectedPaths(nextPaths), rolledUpSources: nextRolled } : state;
}

/**
 * Re-validates auto-rolled-up parents against the fresh listing after refresh while preserving explicit selections.
 */
export function reconcileBatchSelection(
  state: WorkspaceBatchSelection,
  ctx: TreeSelectionContext,
): WorkspaceBatchSelection {
  if (state.paths.length === 0) return EMPTY_BATCH_SELECTION;
  if (Object.keys(state.rolledUpSources).length === 0) {
    const kept = pruneSelectedPaths(state.paths, ctx);
    return kept.length === 0 ? EMPTY_BATCH_SELECTION : { paths: kept, rolledUpSources: {} };
  }
  let next: WorkspaceBatchSelection = EMPTY_BATCH_SELECTION;
  for (const path of state.paths) {
    const sources = state.rolledUpSources[path];
    if (sources) {
      for (const src of pruneSelectedPaths(sources, ctx)) {
        next = toggleBatchSelection(next, src, true, ctx);
      }
    } else {
      const kept = pruneSelectedPaths([path], ctx);
      if (kept.length > 0) {
        next = {
          paths: collapseSelectedPaths([...next.paths, ...kept]),
          rolledUpSources: next.rolledUpSources,
        };
      }
    }
  }
  const nextSet = new Set(next.paths);
  const rolledUpSources: Record<string, string[]> = {};
  for (const [dir, sources] of Object.entries(next.rolledUpSources)) {
    if (nextSet.has(dir)) rolledUpSources[dir] = sources;
  }
  return next.paths.length === 0 ? EMPTY_BATCH_SELECTION : { paths: next.paths, rolledUpSources };
}

export function pruneBatchSelectionAfterTrash(
  state: WorkspaceBatchSelection,
  trashed: readonly string[],
): WorkspaceBatchSelection {
  const remaining = collapseSelectedPaths(state.paths).filter((p) => !pathMatchesDeleted(p, trashed));
  if (remaining.length === 0) return EMPTY_BATCH_SELECTION;
  const remSet = new Set(remaining);
  const rolledUpSources: Record<string, string[]> = {};
  for (const [dir, sources] of Object.entries(state.rolledUpSources)) {
    if (remSet.has(dir)) rolledUpSources[dir] = sources;
  }
  return { paths: remaining, rolledUpSources };
}
