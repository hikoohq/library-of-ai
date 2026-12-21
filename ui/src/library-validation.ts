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
