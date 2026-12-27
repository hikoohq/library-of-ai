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

export const MAX_EXPORT_EXCLUDES = 64;

export type ExportExcludeRuleIssue = "empty" | "absolute" | "invalid";

/**
 * Validate a single export-exclude rule without splitting commas, matching backend
 * relative-path restrictions while preserving literal `,` / `，` inside paths.
 */
export function validateExportExcludeRule(
  raw: string,
): { ok: true; value: string } | { ok: false; issue: ExportExcludeRuleIssue } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, issue: "empty" };
  if (/^(?:[\\/]|[A-Za-z]:[\\/])/.test(trimmed)) return { ok: false, issue: "absolute" };
  const parts: string[] = [];
  for (const seg of trimmed.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return { ok: false, issue: "invalid" };
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  if (parts.length === 0) return { ok: false, issue: "invalid" };
  return { ok: true, value: parts.join("/") };
}

/** Split batch export-exclude input on EN comma, ZH full-width comma, and line breaks. */
export function parseExportExcludeBatch(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[,，\r\n]+/)) {
    const trimmed = token.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** True when a single-line input contains an EN or ZH comma (eligible for single literal add). */
export function hasBatchCommaSeparator(raw: string): boolean {
  const trimmed = raw.trim();
  return Boolean(trimmed) && !/[\r\n]/.test(trimmed) && /[,，]/.test(trimmed);
}

/** Append unique rules to existing list without re-splitting existing entries. */
export function mergeExportExcludeRules(
  existing: readonly string[],
  incoming: readonly string[],
  max = MAX_EXPORT_EXCLUDES,
): { rules: string[]; overflow: number } {
  const seen = new Set(existing);
  const rules = [...existing];
  let overflow = 0;
  for (const raw of incoming) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    if (rules.length >= max) {
      overflow += 1;
      continue;
    }
    seen.add(item);
    rules.push(item);
  }
  return { rules, overflow };
}

/** Replace one rule verbatim (commas stay literal, never auto-split). */
export function replaceExportExcludeRule(
  existing: readonly string[],
  index: number,
  nextRaw: string,
): { ok: true; rules: string[] } | { ok: false; issue: ExportExcludeRuleIssue | "duplicate" } {
  if (index < 0 || index >= existing.length) return { ok: false, issue: "invalid" };
  const check = validateExportExcludeRule(nextRaw);
  if (!check.ok) return check;
  const trimmed = nextRaw.trim();
  if (existing.some((item, i) => i !== index && item === trimmed)) {
    return { ok: false, issue: "duplicate" };
  }
  const rules = existing.map((item, i) => (i === index ? trimmed : item));
  return { ok: true, rules };
}
