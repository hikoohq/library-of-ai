import {
  collapseSelectedPaths,
  isDescendantPath,
  isSameOrDescendantPath,
  pruneSelectedPaths,
  toggleWorkspaceFileSelection,
  type TreeSelectionContext,
} from "../../src/workspace-files-selection.js";
import type {
  WorkspaceFileCreateResponse,
  WorkspaceFileEntry,
  WorkspaceFileReadResponse,
  WorkspaceFileReadonlyReason,
  WorkspaceRepoGitSummary,
} from "./library-types.js";

export type WorkspaceFileSaveErrorKind = "conflict" | "not_found" | "other";

function readErrorDetailCode(err: unknown): string {
  const details = (err as { details?: { code?: unknown } } | null | undefined)?.details;
  return typeof details?.code === "string" ? details.code : "";
}

export function classifyWorkspaceFileSaveError(err: unknown): {
  kind: WorkspaceFileSaveErrorKind;
  code: string;
} {
  const code = readErrorDetailCode(err);
  if (code === "FILE_CONFLICT") return { kind: "conflict", code };
  if (code === "WORKSPACE_FILE_NOT_FOUND") return { kind: "not_found", code };
  return { kind: "other", code };
}

export function splitEntryPath(relativePath: string): { fileName: string; dirPath: string } {
  const idx = relativePath.lastIndexOf("/");
  if (idx < 0) return { fileName: relativePath, dirPath: "" };
  return { fileName: relativePath.slice(idx + 1), dirPath: relativePath.slice(0, idx) };
}

export type NewWorkspaceFilePathResult =
  | { ok: true; relativePath: string; ancestorDirs: string[] }
  | { ok: false; code: "EMPTY" | "INVALID_PATH" | "INTERNAL_PATH" };

const RESERVED_INTERNAL_SEGMENTS = new Set([".git", ".hikoo", "node_modules"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validates and normalizes a relative path entered in the "New File" dialog:
 * - Rejects empty input, absolute paths, trailing slash, control chars, `.` / `..`,
 *   empty segments, and protected internal segments (`.git`, `.hikoo`, `node_modules`).
 * - Returns ancestor directories (shallowest to deepest) for automatic tree expansion.
 */
export function ancestorDirsForPath(relativePath: string): string[] {
  const segments = relativePath.split("/").filter(Boolean);
  const dirs: string[] = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    dirs.push(segments.slice(0, i + 1).join("/"));
  }
  return dirs;
}

export function normalizeNewWorkspaceFilePath(raw: string): NewWorkspaceFilePathResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: "EMPTY" };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, code: "INVALID_PATH" };
  const normalized = trimmed.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    return { ok: false, code: "INVALID_PATH" };
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, code: "INVALID_PATH" };
    }
    if (RESERVED_INTERNAL_SEGMENTS.has(seg)) {
      return { ok: false, code: "INTERNAL_PATH" };
    }
  }
  const relativePath = segments.join("/");
  return {
    ok: true,
    relativePath,
    ancestorDirs: ancestorDirsForPath(relativePath),
  };
}

export function isMarkdownRelativePath(relativePath: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(relativePath);
}

/**
 * Builds an editable `WorkspaceFileReadResponse` from a `workspaces.files.create` response
 * so the newly created file enters edit mode immediately with its server-issued `etag`.
 */
export function buildCreatedFileReadState(
  created: WorkspaceFileCreateResponse,
  content = "",
): WorkspaceFileReadResponse {
  return {
    relativePath: created.relativePath,
    name: created.name || splitEntryPath(created.relativePath).fileName,
    kind: "text",
    size: created.size,
    mtime: created.mtime,
    etag: created.etag,
    editable: true,
    tooLarge: false,
    isMarkdown: isMarkdownRelativePath(created.relativePath),
    content,
  };
}

export function pathMatchesDeleted(filePath: string, deletedPaths: readonly string[]): boolean {
  return deletedPaths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

/**
 * Evicts stale non-root directory cache entries on filter toggle or refresh:
 * - `"all-subdirs"`: removes every non-root key (keeps only root `""` if present).
 * - `"collapsed-subdirs"`: removes every non-root key not in `expandedDirs`.
 */
export function pruneDirectoryCacheForRefresh<T>(
  cache: Readonly<Record<string, T>>,
  expandedDirs: Readonly<Record<string, boolean>>,
  mode: "all-subdirs" | "collapsed-subdirs",
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (!key) {
      next[key] = value;
      continue;
    }
    if (mode === "collapsed-subdirs" && expandedDirs[key]) {
      next[key] = value;
      continue;
    }
    changed = true;
  }
  return changed ? next : (cache as Record<string, T>);
}

/**
 * Removes all non-root cache keys matching any directory in `dirPaths` or their descendants.
 */
export function removeDirectorySubtreeCache<T>(
  cache: Readonly<Record<string, T>>,
  dirPaths: readonly string[],
): Record<string, T> {
  if (dirPaths.length === 0) return cache as Record<string, T>;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key && pathMatchesDeleted(key, dirPaths)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : (cache as Record<string, T>);
}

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

export function gitStatusTone(status?: string): "ok" | "waiting" | "info" | "error" | "idle" {
  switch (status) {
    case "A":
    case "U":
      return "ok";
    case "D":
      return "error";
    case "R":
      return "info";
    case "M":
    case "dirty":
      return "waiting";
    default:
      return "idle";
  }
}

export function gitStatusTooltipSpec(status?: string): [string, string] | undefined {
  switch (status) {
    case "M":
      return ["library.files.gitStatusM", "已修改 (M)"];
    case "A":
      return ["library.files.gitStatusA", "已暂存新增 (A)"];
    case "U":
      return ["library.files.gitStatusU", "未跟踪新文件 (U)"];
    case "D":
      return ["library.files.gitStatusD", "已在工作区删除 (D)"];
    case "R":
      return ["library.files.gitStatusR", "已重命名 (R)"];
    case "dirty":
      return ["library.files.gitStatusDirty", "包含未提交改动"];
    default:
      return undefined;
  }
}

export function readonlyLabelSpec(
  reason?: WorkspaceFileReadonlyReason,
  kind?: WorkspaceFileReadResponse["kind"],
): [string, string] | null {
  switch (reason) {
    case "HIKOO_INTERNAL":
      return ["library.files.readonlyHikoo", ".hikoo 内部元数据 · 只读"];
    case "GIT_INTERNAL":
      return ["library.files.readonlyGit", ".git 内部目录 · 只读"];
    case "SYMLINK":
      return ["library.files.readonlySymlink", "符号链接 · 只读"];
    case "TOO_LARGE":
      return kind === "image"
        ? ["library.files.readonlyImageTooLarge", "超过 10 MB · 只读"]
        : ["library.files.readonlyTooLarge", "超过 512 KB · 只读"];
    case "BINARY":
      return ["library.files.readonlyBinary", "二进制 · 只读"];
    default:
      return null;
  }
}

export function isProtectedWorkspaceFilePath(
  activePath: string | null,
  readonlyReason?: WorkspaceFileReadonlyReason,
): boolean {
  if (!activePath) return true;
  return (
    readonlyReason === "HIKOO_INTERNAL" ||
    readonlyReason === "GIT_INTERNAL" ||
    activePath === ".hikoo" ||
    activePath.startsWith(".hikoo/") ||
    activePath === ".git" ||
    activePath.startsWith(".git/")
  );
}

export function filterDirtyWorkspaceRepos(
  repos: readonly WorkspaceRepoGitSummary[] | undefined,
): WorkspaceRepoGitSummary[] {
  return (repos ?? []).filter(
    (r) => r.dirtyCount > 0 || r.unpushedCount > 0 || !r.hasUpstream || r.gitStatusUnknown,
  );
}

export function getFileEntryIconHref(entry: Pick<WorkspaceFileEntry, "isGitRepo" | "kind">): string {
  if (entry.isGitRepo) return "#i-branch";
  if (entry.kind === "dir") return "#i-folder";
  if (entry.kind === "symlink") return "#i-link";
  return "#i-file";
}

export function hasFileEntryBadges(
  entry: WorkspaceFileEntry,
  onlyChanged: boolean,
  repoInfo?: WorkspaceRepoGitSummary,
): boolean {
  return Boolean(
    entry.isCloned ||
      entry.protected ||
      entry.kind === "symlink" ||
      entry.gitStatus ||
      (onlyChanged && entry.changeReason === "recent" && !entry.gitStatus) ||
      (repoInfo && (repoInfo.unpushedCount > 0 || !repoInfo.hasUpstream || repoInfo.gitStatusUnknown)),
  );
}

export function buildFileEntryRowClassName(params: {
  batchMode: boolean;
  isActive: boolean;
  checked: boolean;
  coveredByParent: boolean;
  indeterminate: boolean;
  hidden?: boolean;
  protectedEntry?: boolean;
  isDeleted: boolean;
}): string {
  return [
    "library-file-row",
    !params.batchMode && params.isActive ? "is-active" : "",
    params.batchMode && params.checked && !params.coveredByParent ? "is-batch-selected" : "",
    params.batchMode && params.coveredByParent ? "is-batch-covered" : "",
    params.batchMode && params.indeterminate ? "is-batch-partial" : "",
    params.hidden ? "is-hidden-entry" : "",
    params.protectedEntry ? "is-protected" : "",
    params.isDeleted ? "is-deleted" : "",
  ]
    .filter(Boolean)
    .join(" ");
}
