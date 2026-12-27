/**
 * Pure validation & formatting helpers for library-of-ai UI.
 * Kept DOM-free so unit tests can exercise every branch directly under Node.
 */

export const MAX_WORKSPACE_NAME_LEN = 120;

export type TextEol = "\r\n" | "\n";

/** Detect whether a text file uses CRLF line endings so saving never silently rewrites CRLF to LF (#25). */
export function detectTextEol(content: string): TextEol {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/** Normalize text to LF for consistent `<textarea>` editing & dirty comparison. */
export function normalizeTextToLf(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

/** Restore the file's original EOL style before writing back to disk. */
export function restoreTextEol(lfContent: string, eol: TextEol): string {
  return eol === "\r\n" ? lfContent.replace(/\n/g, "\r\n") : lfContent;
}

/**
 * Pure dirty comparison for WorkspaceFilesPane (#25/#83):
 * always compares LF-normalized editor draft against LF-normalized file baseline.
 */
export function isFileDraftDirty(draftLf: string, fileRawContent: string): boolean {
  return draftLf !== normalizeTextToLf(fileRawContent);
}

export function workspaceNameCodePointLength(name: string): number {
  return Array.from(name.trim()).length;
}

export type WorkspaceNameValidationIssue = "empty" | "too_long" | null;

export function validateWorkspaceName(name: string): WorkspaceNameValidationIssue {
  const len = workspaceNameCodePointLength(name);
  if (len === 0) return "empty";
  if (len > MAX_WORKSPACE_NAME_LEN) return "too_long";
  return null;
}

/** Reconcile export selections after `detail.entries` refreshes (#32). */
export function reconcileExportSelections(
  prevSelections: readonly string[],
  nextEntries: readonly string[],
): { selections: string[]; removed: string[] } {
  const entrySet = new Set(nextEntries);
  const selections: string[] = [];
  const removed: string[] = [];
  for (const item of prevSelections) {
    if (entrySet.has(item)) selections.push(item);
    else removed.push(item);
  }
  return { selections, removed };
}

export type UnregisterGuardKind = "file" | "config" | "both";

export type UnregisterEditorGuardDecision =
  | { action: "proceed" }
  | { action: "prompt"; kind: UnregisterGuardKind; fileName: string; canSave: boolean };

/** Determines whether unregistering a workspace must first prompt for unsaved file or config edits (M-12). */
export function planUnregisterWithEditorGuard(input: {
  fileDirty: boolean;
  configDirty: boolean;
  dirtyFilePath?: string | null;
  rootMissing?: boolean;
}): UnregisterEditorGuardDecision {
  if (!input.fileDirty && !input.configDirty) return { action: "proceed" };
  const kind: UnregisterGuardKind =
    input.fileDirty && input.configDirty ? "both" : input.fileDirty ? "file" : "config";
  const raw = input.dirtyFilePath?.trim() || "";
  const fileName = raw ? raw.split(/[\\/]/).pop() || raw : "";
  return {
    action: "prompt",
    kind,
    fileName,
    canSave: input.fileDirty ? !input.rootMissing : true,
  };
}

export interface GitDrawerRepoSelection {
  repoId: string;
  targetInvalid: boolean;
}

/**
 * Resolves the initial repository when opening or switching GitActionDrawer (M-13).
 * If an explicit `requestedRepoId` was passed and is no longer present, refuses to
 * silently fall back to the first repository.
 */
export function resolveGitDrawerRepoSelection(
  repos: readonly { id: string }[],
  requestedRepoId?: string,
): GitDrawerRepoSelection {
  if (requestedRepoId) {
    if (repos.some((repo) => repo.id === requestedRepoId)) {
      return { repoId: requestedRepoId, targetInvalid: false };
    }
    return { repoId: "", targetInvalid: true };
  }
  return { repoId: repos[0]?.id ?? "", targetInvalid: false };
}

/** Formats a readable repo option ("名称 + 简路径") without prefix-truncated duplicate full paths (M-13). */
export function formatGitRepoSelectOption(repo: {
  id: string;
  name?: string;
  path: string;
}): { value: string; label: string } {
  const trimmedPath = repo.path.trim().replace(/[\\/]+$/, "");
  const parts = trimmedPath.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] ?? trimmedPath;
  const name = repo.name?.trim() || repo.id.trim() || base;
  const shortPath = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : trimmedPath;
  return {
    value: repo.id,
    label: shortPath && shortPath !== name ? `${name} · ${shortPath}` : name,
  };
}
