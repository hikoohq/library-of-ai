import type { WorkspaceFileEntry } from "./contract.js";

export interface WorkspaceExternalRootRef {
  relativePath: string;
  unavailable?: boolean;
}

export interface DirectoryListingMeta {
  hiddenCount: number;
  truncated: boolean;
}

export interface TreeSelectionContext {
  dirEntries: Readonly<Record<string, readonly WorkspaceFileEntry[]>>;
  dirMeta: Readonly<Record<string, DirectoryListingMeta>>;
  showHidden: boolean;
  onlyChanged: boolean;
  externalRoots?: readonly WorkspaceExternalRootRef[];
}

export interface FileCheckState {
  checked: boolean;
  indeterminate: boolean;
  coveredByParent: boolean;
}

export interface SelectionIndex {
  effectivePaths: string[];
  selectedSet: ReadonlySet<string>;
  ancestorOfSelected: ReadonlySet<string>;
  dirCount: number;
  coveredLoadedCount: number;
}

function isExternalRootKey(relativePath: string): boolean {
  return /^x:[^/]+$/.test(relativePath);
}

function isExternalRootPath(
  relativePath: string,
  externalRoots?: readonly WorkspaceExternalRootRef[],
): boolean {
  return isExternalRootKey(relativePath) || Boolean(externalRoots?.some((root) => root.relativePath === relativePath));
}

function isUnavailableExternalDescendant(
  relativePath: string,
  externalRoots?: readonly WorkspaceExternalRootRef[],
): boolean {
  if (!externalRoots || externalRoots.length === 0) return false;
  const slashIdx = relativePath.indexOf("/");
  const rootKey = slashIdx < 0 ? relativePath : relativePath.slice(0, slashIdx);
  return externalRoots.some((root) => root.relativePath === rootKey && Boolean(root.unavailable));
}

export function isWorkspaceFileSelectable(entry: WorkspaceFileEntry): boolean {
  return !entry.protected && entry.gitStatus !== "D" && !isExternalRootKey(entry.relativePath);
}

export function parentDirPath(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx < 0 ? "" : relativePath.slice(0, idx);
}

export function isDescendantPath(path: string, ancestor: string): boolean {
  return ancestor !== "" && path.startsWith(`${ancestor}/`);
}

export function isSameOrDescendantPath(path: string, ancestor: string): boolean {
  return path === ancestor || isDescendantPath(path, ancestor);
}

/**
 * Deduplicates paths and removes any entry already covered by a selected ancestor directory.
 * Mirrors backend `collapsePaths` semantics so UI counts and trash payloads stay 1:1.
 */
export function collapseSelectedPaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    unique.push(raw);
  }
  return unique.filter((path) => {
    let cur = parentDirPath(path);
    while (cur) {
      if (seen.has(cur)) return false;
      cur = parentDirPath(cur);
    }
    return true;
  });
}

export function findEntryByPath(
  relativePath: string,
  ctx: Pick<TreeSelectionContext, "dirEntries" | "onlyChanged">,
): WorkspaceFileEntry | undefined {
  const list = ctx.onlyChanged ? ctx.dirEntries[""] : ctx.dirEntries[parentDirPath(relativePath)];
  return list?.find((entry) => entry.relativePath === relativePath);
}

function hasSelectedAncestor(path: string, selectedSet: ReadonlySet<string>): string | null {
  let cur = parentDirPath(path);
  while (cur) {
    if (selectedSet.has(cur)) return cur;
    cur = parentDirPath(cur);
  }
  return null;
}

function canRollUpDirectory(
  dirPath: string,
  selectedSet: ReadonlySet<string>,
  ctx: TreeSelectionContext,
): boolean {
  if (ctx.onlyChanged || !dirPath || isExternalRootPath(dirPath, ctx.externalRoots)) return false;
  const dirEntry = findEntryByPath(dirPath, ctx);
  if (!dirEntry || dirEntry.kind !== "dir" || !isWorkspaceFileSelectable(dirEntry)) return false;

  const children = ctx.dirEntries[dirPath];
  if (!children || children.length === 0) return false;

  const meta = ctx.dirMeta[dirPath];
  if (!meta || meta.truncated) return false;
  if (meta.hiddenCount > 0 && (!ctx.showHidden || children.filter(child => child.hidden).length < meta.hiddenCount)) return false;

  // Never silently escalate to deleting a folder if any direct child is protected/unselectable.
  return children.every(
    (child) => isWorkspaceFileSelectable(child) && selectedSet.has(child.relativePath),
  );
}

function rollUpAncestors(
  paths: readonly string[],
  startDir: string,
  ctx: TreeSelectionContext,
): string[] {
  if (ctx.onlyChanged || !startDir) return collapseSelectedPaths(paths);
  let current = collapseSelectedPaths(paths);
  let dir = startDir;
  while (dir) {
    const selectedSet = new Set(current);
    if (!canRollUpDirectory(dir, selectedSet, ctx)) break;
    current = collapseSelectedPaths([
      ...current.filter((p) => !isSameOrDescendantPath(p, dir)),
      dir,
    ]);
    dir = parentDirPath(dir);
  }
  return current;
}

/**
 * Toggles selection for a file or directory with bidirectional parent-child cascading:
 * - Checking a directory selects the whole subtree (deduplicating any previously checked descendants).
 * - Checking the last unchecked child of a complete, non-hidden/non-protected folder rolls up to the parent.
 * - Unchecking a child covered by a checked parent splits the parent down to its remaining siblings.
 * - Unchecking a directory clears it and all descendants.
 */
export function toggleWorkspaceFileSelection(
  selectedPaths: readonly string[],
  targetPath: string,
  nextChecked: boolean,
  ctx: TreeSelectionContext,
): string[] {
  const collapsed = collapseSelectedPaths(
    selectedPaths.filter((p) => !isExternalRootPath(p, ctx.externalRoots)),
  );
  if (
    !targetPath ||
    isExternalRootPath(targetPath, ctx.externalRoots) ||
    isUnavailableExternalDescendant(targetPath, ctx.externalRoots)
  ) {
    return collapsed;
  }

  const targetEntry = findEntryByPath(targetPath, ctx);
  if (targetEntry && !isWorkspaceFileSelectable(targetEntry)) {
    return collapsed;
  }

  const selectedSet = new Set(collapsed);

  if (nextChecked) {
    if (selectedSet.has(targetPath) || hasSelectedAncestor(targetPath, selectedSet)) {
      return collapsed;
    }
    const next = [...collapsed.filter((p) => !isDescendantPath(p, targetPath)), targetPath];
    return rollUpAncestors(next, parentDirPath(targetPath), ctx);
  }

  // Unchecking
  if (selectedSet.has(targetPath)) {
    return collapsed.filter((p) => !isSameOrDescendantPath(p, targetPath));
  }

  const coveringAncestor = hasSelectedAncestor(targetPath, selectedSet);
  if (coveringAncestor && !ctx.onlyChanged) {
    const chain: Array<{ dir: string; skipChild: string }> = [];
    let child = targetPath;
    while (child && child !== coveringAncestor) {
      const parent = parentDirPath(child);
      chain.push({ dir: parent, skipChild: child });
      child = parent;
    }
    chain.reverse();

    const expandedSiblings: string[] = [];
    for (const step of chain) {
      const siblings = ctx.dirEntries[step.dir] ?? [];
      for (const sibling of siblings) {
        if (sibling.relativePath !== step.skipChild && isWorkspaceFileSelectable(sibling)) {
          expandedSiblings.push(sibling.relativePath);
        }
      }
    }

    const withoutAncestor = collapsed.filter((p) => p !== coveringAncestor);
    return collapseSelectedPaths([...withoutAncestor, ...expandedSiblings]);
  }

  // Unchecking a partially selected (indeterminate) directory clears all selected descendants.
  return collapsed.filter((p) => !isSameOrDescendantPath(p, targetPath));
}

export function selectAllRootSelectable(
  dirEntries: Readonly<Record<string, readonly WorkspaceFileEntry[]>>,
): string[] {
  const rootEntries = dirEntries[""] ?? [];
  return collapseSelectedPaths(
    rootEntries.filter(isWorkspaceFileSelectable).map((entry) => entry.relativePath),
  );
}

export function buildSelectionIndex(
  selectedPaths: readonly string[],
  ctx: Pick<TreeSelectionContext, "dirEntries" | "onlyChanged">,
): SelectionIndex {
  const effectivePaths = collapseSelectedPaths(selectedPaths);
  const selectedSet = new Set(effectivePaths);
  const ancestorOfSelected = new Set<string>();

  for (const path of effectivePaths) {
    let cur = parentDirPath(path);
    while (cur) {
      ancestorOfSelected.add(cur);
      cur = parentDirPath(cur);
    }
  }

  let dirCount = 0;
  for (const path of effectivePaths) {
    const entry = findEntryByPath(path, ctx);
    if (entry?.kind === "dir") dirCount += 1;
  }

  let coveredLoadedCount = 0;
  if (!ctx.onlyChanged && dirCount > 0) {
    for (const [parent, entries] of Object.entries(ctx.dirEntries)) {
      if (!parent) continue;
      if (!selectedSet.has(parent) && !hasSelectedAncestor(parent, selectedSet)) continue;
      for (const entry of entries) {
        if (isWorkspaceFileSelectable(entry)) coveredLoadedCount += 1;
      }
    }
  }

  return {
    effectivePaths,
    selectedSet,
    ancestorOfSelected,
    dirCount,
    coveredLoadedCount,
  };
}

export function getWorkspaceFileCheckState(
  index: SelectionIndex,
  entry: WorkspaceFileEntry,
  onlyChanged: boolean,
): FileCheckState {
  if (!isWorkspaceFileSelectable(entry)) {
    return { checked: false, indeterminate: false, coveredByParent: false };
  }
  const path = entry.relativePath;
  if (index.selectedSet.has(path)) {
    return { checked: true, indeterminate: false, coveredByParent: false };
  }
  if (!onlyChanged && hasSelectedAncestor(path, index.selectedSet)) {
    return { checked: true, indeterminate: false, coveredByParent: true };
  }
  if (entry.kind === "dir" && !onlyChanged && index.ancestorOfSelected.has(path)) {
    return { checked: false, indeterminate: true, coveredByParent: false };
  }
  return { checked: false, indeterminate: false, coveredByParent: false };
}

/**
 * Removes selected paths whose loaded directory entry disappeared or became unselectable after a reload.
 */
export function pruneSelectedPaths(
  selectedPaths: readonly string[],
  ctx: Pick<TreeSelectionContext, "dirEntries" | "onlyChanged" | "externalRoots">,
): string[] {
  if (selectedPaths.length === 0) return [];

  const rootEntries = ctx.dirEntries[""];
  if (!rootEntries) return [];

  if (ctx.onlyChanged) {
    const selectable = new Set(rootEntries.filter(isWorkspaceFileSelectable).map((e) => e.relativePath));
    return collapseSelectedPaths(
      selectedPaths.filter(
        (p) =>
          !isExternalRootPath(p, ctx.externalRoots) &&
          !isUnavailableExternalDescendant(p, ctx.externalRoots) &&
          selectable.has(p),
      ),
    );
  }

  const collapsed = collapseSelectedPaths(
    selectedPaths.filter((p) => !isExternalRootPath(p, ctx.externalRoots)),
  );
  if (collapsed.length === 0) return collapsed;

  const externalRootMap = new Map<string, WorkspaceExternalRootRef>();
  for (const root of ctx.externalRoots ?? []) {
    externalRootMap.set(root.relativePath, root);
  }

  const kept: string[] = [];
  for (const path of collapsed) {
    if (isExternalRootPath(path, ctx.externalRoots)) continue;
    const parts = path.split("/");
    const firstSeg = parts[0] ?? "";
    const externalRoot = externalRootMap.get(firstSeg);
    if (!externalRoot && isExternalRootKey(firstSeg)) {
      continue;
    }
    if (externalRoot?.unavailable) {
      continue;
    }

    let dir = externalRoot ? firstSeg : "";
    let valid = true;
    for (let i = externalRoot ? 1 : 0; i < parts.length; i += 1) {
      const segPath = dir ? `${dir}/${parts[i]}` : parts[i];
      const list = ctx.dirEntries[dir];
      if (!list) break;
      const found = list.find((e) => e.relativePath === segPath);
      if (!found) {
        valid = false;
        break;
      }
      if (i === parts.length - 1 && !isWorkspaceFileSelectable(found)) {
        valid = false;
        break;
      }
      dir = segPath;
    }
    if (valid) kept.push(path);
  }
  return collapseSelectedPaths(kept);
}

/**
 * Reconciles a filter-scoped pending trash confirmation against refreshed entries.
 * Clears any stale Git dirtyConfirm token when the valid target path set shrinks.
 */
export function reconcilePendingTrashPaths<
  T extends { paths: string[]; dirtyConfirm?: unknown; filterScoped?: boolean },
>(
  pending: T | null,
  ctx: Pick<TreeSelectionContext, "dirEntries" | "onlyChanged" | "externalRoots">,
): T | null {
  if (!pending?.filterScoped) return pending;
  const nextPaths = pruneSelectedPaths(pending.paths, ctx);
  if (nextPaths.length === 0) return null;
  const unchanged =
    nextPaths.length === pending.paths.length &&
    nextPaths.every((p, idx) => p === pending.paths[idx]);
  if (unchanged) return pending;
  const { dirtyConfirm: _stale, ...rest } = pending;
  return { ...rest, paths: nextPaths } as T;
}

export interface WorkspaceFilesFilterState {
  showHidden: boolean;
  onlyChanged: boolean;
}

/**
 * Resolves the effective root reload filter against the live filter state so delayed
 * refreshes (post-save or conflict-toast actions) never overwrite "onlyChanged" with stale closures.
 */
export function resolveWorkspaceFilesReloadFilter(
  current: WorkspaceFilesFilterState,
  override?: Partial<WorkspaceFilesFilterState>,
): WorkspaceFilesFilterState {
  return {
    showHidden: override?.showHidden ?? current.showHidden,
    onlyChanged: override?.onlyChanged ?? current.onlyChanged,
  };
}
