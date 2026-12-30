import type {
  WorkspaceExternalRoot,
  WorkspaceFileCreateResponse,
  WorkspaceFileEntry,
  WorkspaceFileReadResponse,
  WorkspaceFileReadonlyReason,
  WorkspaceRepoGitSummary,
} from "./library-types.js";

export const MAX_RENDERED_DIR_ENTRIES = 500;

export function isExternalRootKey(relativePath: string): boolean {
  return /^x:[^/]+$/.test(relativePath);
}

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

function stripExternalRootPrefix(relativePath: string): string {
  if (!relativePath.startsWith("x:")) return relativePath;
  const idx = relativePath.indexOf("/");
  return idx < 0 ? "" : relativePath.slice(idx + 1);
}

export type DirRenderCapNotice =
  | { kind: "none" }
  | { kind: "exact"; shown: number; omitted: number }
  | { kind: "truncated"; shown: number };

export function sliceRenderedDirEntries<T>(
  entries: readonly T[],
  limit = MAX_RENDERED_DIR_ENTRIES,
  truncated = false,
): { visible: readonly T[]; omittedCount: number; capNotice: DirRenderCapNotice } {
  if (entries.length <= limit) {
    return { visible: entries, omittedCount: 0, capNotice: { kind: "none" } };
  }
  const omittedCount = entries.length - limit;
  return {
    visible: entries.slice(0, limit),
    omittedCount,
    capNotice: truncated
      ? { kind: "truncated", shown: limit }
      : { kind: "exact", shown: limit, omitted: omittedCount },
  };
}

/**
 * Collapses any expanded directory (and its descendants) whose entry count exceeded the render cap
 * so refreshes and filter toggles never automatically restore/re-render huge folders like `node_modules`.
 */
export function pruneOversizedExpandedDirs(
  expandedDirs: Readonly<Record<string, boolean>>,
  dirEntries: Readonly<Record<string, readonly unknown[]>>,
  limit = MAX_RENDERED_DIR_ENTRIES,
  rememberedOversized?: ReadonlySet<string>,
): { expandedDirs: Record<string, boolean>; droppedDirs: string[] } {
  const oversized: string[] = [];
  for (const [dir, open] of Object.entries(expandedDirs)) {
    if (!open || !dir) continue;
    const entries = dirEntries[dir];
    if ((entries && entries.length > limit) || rememberedOversized?.has(dir)) {
      oversized.push(dir);
    }
  }
  if (oversized.length === 0) {
    return { expandedDirs: expandedDirs as Record<string, boolean>, droppedDirs: [] };
  }
  const next: Record<string, boolean> = {};
  const droppedDirs: string[] = [];
  for (const [dir, open] of Object.entries(expandedDirs)) {
    if (!open) continue;
    if (pathMatchesDeleted(dir, oversized)) {
      droppedDirs.push(dir);
    } else {
      next[dir] = true;
    }
  }
  return { expandedDirs: next, droppedDirs };
}

function isDirVisiblyExpanded(
  dirPath: string,
  expandedDirs: Readonly<Record<string, boolean>>,
): boolean {
  if (!dirPath || !expandedDirs[dirPath]) return false;
  let idx = dirPath.indexOf("/");
  while (idx !== -1) {
    if (!expandedDirs[dirPath.slice(0, idx)]) return false;
    idx = dirPath.indexOf("/", idx + 1);
  }
  return true;
}

export function summarizeVisibleHiddenCount(input: {
  rootHiddenCount: number;
  dirHiddenCounts: Readonly<Record<string, number>>;
  expandedDirs: Readonly<Record<string, boolean>>;
  externalRoots?: readonly WorkspaceExternalRoot[];
  onlyChanged: boolean;
}): { count: number; hasUnloadedExternal: boolean } {
  let count = Math.max(0, input.rootHiddenCount);
  const availableExternal = (input.externalRoots ?? []).filter((root) => !root.unavailable);
  if (input.onlyChanged) {
    return { count, hasUnloadedExternal: availableExternal.length > 0 };
  }
  for (const [dir, hidden] of Object.entries(input.dirHiddenCounts)) {
    if (!dir || hidden <= 0) continue;
    if (isDirVisiblyExpanded(dir, input.expandedDirs)) {
      count += hidden;
    }
  }
  const hasUnloadedExternal = availableExternal.some(
    (root) => !(root.relativePath in input.dirHiddenCounts) || !input.expandedDirs[root.relativePath],
  );
  return { count, hasUnloadedExternal };
}

export interface ExternalRootDisplay {
  readonly root: WorkspaceExternalRoot;
  readonly label: string;
  readonly parentDisplay: string;
}

function splitFsPath(rawPath: string): {
  trimmed: string;
  parts: string[];
  sep: "/" | "\\";
  leadingSlash: boolean;
} {
  const sep: "/" | "\\" = rawPath.includes("\\") && !rawPath.includes("/") ? "\\" : "/";
  const trimmed = rawPath.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return { trimmed, parts, sep, leadingSlash: trimmed.startsWith("/") };
}

function formatCompactParent(
  parsed: ReturnType<typeof splitFsPath>,
  keepSegments: number,
): string {
  const parentParts = parsed.parts.slice(0, -1);
  if (parentParts.length === 0) return "";
  const keep = Math.max(1, keepSegments);
  if (parentParts.length <= keep) {
    return `${parsed.leadingSlash ? "/" : ""}${parentParts.join(parsed.sep)}`;
  }
  return `…${parsed.sep}${parentParts.slice(-keep).join(parsed.sep)}`;
}

/**
 * Computes readable, collision-free labels and compact parent subtitles for external target roots
 * without ever exposing internal `x:<digest>` keys to users.
 */
export function buildExternalRootDisplayMap(
  externalRoots?: readonly WorkspaceExternalRoot[],
): Map<string, ExternalRootDisplay> {
  const map = new Map<string, ExternalRootDisplay>();
  if (!externalRoots || externalRoots.length === 0) return map;

  const parsedList = externalRoots.map((root) => ({
    root,
    parsed: splitFsPath(root.path || root.name),
  }));
  const byName = new Map<string, typeof parsedList>();
  for (const item of parsedList) {
    const key = (item.root.name || item.parsed.parts.at(-1) || "").toLowerCase();
    const group = byName.get(key);
    if (group) group.push(item);
    else byName.set(key, [item]);
  }

  for (const group of byName.values()) {
    if (group.length === 1) {
      const { root, parsed } = group[0]!;
      const label = root.name || parsed.parts.at(-1) || root.path;
      map.set(root.relativePath, {
        root,
        label,
        parentDisplay: formatCompactParent(parsed, 1),
      });
      continue;
    }

    const maxDepth = Math.max(...group.map((g) => g.parsed.parts.length), 2);
    const tailFor = (parsed: ReturnType<typeof splitFsPath>, depth: number): string => {
      if (parsed.parts.length <= depth) {
        return parsed.trimmed || parsed.parts.join("/");
      }
      return parsed.parts.slice(-depth).join("/");
    };

    let chosenDepth = maxDepth;
    for (let d = 2; d <= maxDepth; d += 1) {
      const seen = new Set(group.map((g) => tailFor(g.parsed, d).toLowerCase()));
      if (seen.size === group.length) {
        chosenDepth = d;
        break;
      }
    }

    for (const { root, parsed } of group) {
      const label = tailFor(parsed, chosenDepth) || root.name || root.path;
      map.set(root.relativePath, {
        root,
        label,
        parentDisplay: formatCompactParent(parsed, Math.max(1, chosenDepth - 1)),
      });
    }
  }
  return map;
}

export function formatWorkspaceDisplayPath(
  relativePath: string,
  displayMap: ReadonlyMap<string, ExternalRootDisplay>,
): { displayPath: string; fullPath: string; isExternal: boolean; externalRoot?: ExternalRootDisplay } {
  if (!relativePath) {
    return { displayPath: relativePath, fullPath: relativePath, isExternal: false };
  }
  const direct = displayMap.get(relativePath);
  if (direct) {
    return {
      displayPath: direct.label,
      fullPath: direct.root.path || direct.label,
      isExternal: true,
      externalRoot: direct,
    };
  }
  const slashIdx = relativePath.indexOf("/");
  if (slashIdx > 0) {
    const prefix = relativePath.slice(0, slashIdx);
    const rootInfo = displayMap.get(prefix);
    if (rootInfo) {
      const inner = relativePath.slice(slashIdx + 1);
      const sep = rootInfo.root.path.includes("\\") && !rootInfo.root.path.includes("/") ? "\\" : "/";
      const base = rootInfo.root.path.replace(/[\\/]+$/, "");
      const fullPath = base
        ? `${base}${sep}${sep === "\\" ? inner.replace(/\//g, "\\") : inner}`
        : `${rootInfo.label}/${inner}`;
      return {
        displayPath: `${rootInfo.label}/${inner}`,
        fullPath,
        isExternal: true,
        externalRoot: rootInfo,
      };
    }
    if (isExternalRootKey(prefix)) {
      const inner = relativePath.slice(slashIdx + 1);
      return { displayPath: inner, fullPath: inner, isExternal: true };
    }
  }
  if (isExternalRootKey(relativePath)) {
    return { displayPath: "", fullPath: "", isExternal: true };
  }
  return { displayPath: relativePath, fullPath: relativePath, isExternal: false };
}

export interface ConfirmTargetDisplay {
  readonly isExternal: boolean;
  readonly primaryPath: string;
  readonly fullPath?: string;
}

export function describeConfirmTarget(
  relativePath: string,
  displayMap: ReadonlyMap<string, ExternalRootDisplay>,
): ConfirmTargetDisplay {
  const info = formatWorkspaceDisplayPath(relativePath, displayMap);
  if (!info.isExternal) {
    return { isExternal: false, primaryPath: info.displayPath };
  }
  return {
    isExternal: true,
    primaryPath: info.displayPath,
    fullPath: info.fullPath && info.fullPath !== info.displayPath ? info.fullPath : info.externalRoot?.root.path,
  };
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
  if (!activePath || isExternalRootKey(activePath)) return true;
  const innerPath = stripExternalRootPrefix(activePath);
  return (
    readonlyReason === "HIKOO_INTERNAL" ||
    readonlyReason === "GIT_INTERNAL" ||
    innerPath === ".hikoo" ||
    innerPath.startsWith(".hikoo/") ||
    innerPath === ".git" ||
    innerPath.startsWith(".git/")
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
  isExternal = false,
): boolean {
  return Boolean(
    entry.isCloned ||
      entry.protected ||
      entry.kind === "symlink" ||
      entry.gitStatus ||
      (onlyChanged && isExternal) ||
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
