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

export type UnregisterEditorGuardDecision =
  | { action: "blocked" }
  | { action: "proceed" }
  | { action: "prompt"; fileName: string; canSave: boolean };

/** Determines whether unregistering a workspace must first prompt for unsaved file editor content (M-12). */
export function planUnregisterWithEditorGuard(input: {
  hasBoundGroup?: boolean;
  editorDirty: boolean;
  dirtyFilePath?: string | null;
  rootMissing?: boolean;
}): UnregisterEditorGuardDecision {
  if (input.hasBoundGroup) return { action: "blocked" };
  if (!input.editorDirty) return { action: "proceed" };
  const raw = input.dirtyFilePath?.trim() || "";
  const fileName = raw ? raw.split(/[\\/]/).pop() || raw : "";
  return { action: "prompt", fileName, canSave: !input.rootMissing };
}

/** Executes the user's choice when unregistering with an unsaved editor draft (M-12). */
export async function runUnregisterGuardChoice(input: {
  choice: "save" | "discard" | "cancel";
  saveFile: () => Promise<boolean>;
  proceedUnregister: () => void;
}): Promise<"proceeded" | "save-failed" | "cancelled"> {
  if (input.choice === "cancel") return "cancelled";
  if (input.choice === "save") {
    const saved = await input.saveFile();
    if (!saved) return "save-failed";
  }
  input.proceedUnregister();
  return "proceeded";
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
  const requested = requestedRepoId?.trim();
  if (requested) {
    if (repos.some((repo) => repo.id === requested)) {
      return { repoId: requested, targetInvalid: false };
    }
    return { repoId: "", targetInvalid: true };
  }
  return { repoId: repos[0]?.id ?? "", targetInvalid: false };
}
