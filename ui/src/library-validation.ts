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

export type GitBranchValidationIssue = "empty" | "invalid" | null;

/**
 * Frontend mirror of `git check-ref-format --branch` rules (#106).
 * Rejects whitespace, control chars, `..`, `@{`, leading `-`, leading/trailing `/` or `.`,
 * trailing `.lock`, empty path segments `//`, lone `@`, and Git-forbidden characters.
 */
export function validateGitBranchName(raw: string): GitBranchValidationIssue {
  const name = raw.trim();
  if (!name) return "empty";
  if (name === "@" || name === "HEAD") return "invalid";
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return "invalid";
  if (/[\x00-\x1f\x7f\s~^:?*[\\]/.test(name)) return "invalid";
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return "invalid";
  const segments = name.split("/");
  for (const seg of segments) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) return "invalid";
  }
  return null;
}

export type ClonePathValidationIssue = "empty" | "absolute" | "escape" | "reserved" | null;

/**
 * Frontend validation for workspace-relative clone target paths and cache clonePaths (#106).
 * Rejects absolute paths, `..` / `.` traversal, and reserved `.hikoo` / `.git` directories.
 */
export function validateCloneRelativePath(raw: string): ClonePathValidationIssue {
  const val = raw.trim();
  if (!val) return "empty";
  if (/[\x00\r\n]/.test(val)) return "escape";
  if (val.startsWith("/") || val.startsWith("\\") || val.startsWith("~") || /^[A-Za-z]:[\\/]/.test(val)) return "absolute";
  const normalized = val.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === ".") return "escape";
  const segments = normalized.split("/");
  if (segments.some((s) => s === "..")) return "escape";
  if (segments.some((s) => s.toLowerCase() === ".hikoo" || s.toLowerCase() === ".git")) return "reserved";
  return null;
}

/**
 * Lightweight frontend pre-check for WorkspaceSandboxCard (#107) — never touches read-only vortex-of-ai.
 * Strictly scoped to Slice-1 items: `/`, `/Volumes` (and drive roots), and `~/.hikoo` (including expanded `/Users/<user>/.hikoo`).
 */
export function isProtectedSandboxPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const slashNorm = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  const stripped = slashNorm.length > 1 ? slashNorm.replace(/\/+$/, "") : slashNorm;
  const lower = stripped.toLowerCase();

  if (lower === "/" || lower === "/volumes" || /^[a-z]:\/?$/.test(lower)) return true;
  if (/^~\/\.hikoo(?:\/|$)/.test(lower)) return true;
  if (/^(?:\/(?:users|home)|[a-z]:\/users)\/[^/]+\/\.hikoo(?:\/|$)/.test(lower)) return true;
  if (/^\/\.hikoo(?:\/|$)/.test(lower)) return true;
  return false;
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
