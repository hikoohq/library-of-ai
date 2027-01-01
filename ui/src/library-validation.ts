/**
 * Pure validation & formatting helpers for library-of-ai UI.
 * Kept DOM-free so unit tests can exercise every branch directly under Node.
 */

export const MAX_WORKSPACE_NAME_LEN = 120;

export type TextEol = "\r\n" | "\n";

/** Detect the dominant EOL style (`\r\n` only when CRLF outnumbers bare LF). */
export function detectTextEol(content: string): TextEol {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch === 13 && content.charCodeAt(i + 1) === 10) {
      crlf += 1;
      i += 1;
    } else if (ch === 10) {
      lf += 1;
    }
  }
  return crlf > lf ? "\r\n" : "\n";
}

/** Normalize text to LF for consistent `<textarea>` editing & dirty comparison. */
export function normalizeTextToLf(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

/** Restore the file's original EOL style before writing back to disk. */
export function restoreTextEol(lfContent: string, eol: TextEol): string {
  return eol === "\r\n" ? lfContent.replace(/\n/g, "\r\n") : lfContent;
}

function splitLinesWithEol(raw: string): Array<{ text: string; eol: string }> {
  const parts = raw.split(/(\r\n|\n|\r)/);
  const lines: Array<{ text: string; eol: string }> = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push({ text: parts[i] ?? "", eol: parts[i + 1] ?? "" });
  }
  return lines;
}

/**
 * Restore EOLs from `originalRaw` into an LF-normalized editor draft:
 * - Pure LF or pure CRLF files stay pure LF / pure CRLF.
 * - Mixed-EOL files preserve each untouched line's original EOL and apply the
 *   dominant EOL (`detectTextEol`) only to newly inserted line breaks.
 */
export function restoreTextEolFromOriginal(draftLf: string, originalRaw: string): string {
  if (!originalRaw.includes("\r")) return draftLf;
  const orig = splitLinesWithEol(originalRaw);
  const hasNonCrlfBreak = orig.some((line) => line.eol !== "" && line.eol !== "\r\n");
  if (!hasNonCrlfBreak) return draftLf.replace(/\n/g, "\r\n");

  const draft = draftLf.split("\n");
  const fallbackEol = detectTextEol(originalRaw);
  const eols = new Array<string>(draft.length).fill("");

  let prefix = 0;
  const maxPrefix = Math.min(orig.length, draft.length);
  while (prefix < maxPrefix && orig[prefix].text === draft[prefix]) {
    eols[prefix] = orig[prefix].eol;
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(orig.length - prefix, draft.length - prefix);
  while (
    suffix < maxSuffix &&
    orig[orig.length - 1 - suffix].text === draft[draft.length - 1 - suffix]
  ) {
    eols[draft.length - 1 - suffix] = orig[orig.length - 1 - suffix].eol;
    suffix += 1;
  }

  // Hirschberg's LCS aligns the changed middle without allocating a full line-by-line matrix.
  const origEnd = orig.length - suffix, draftEnd = draft.length - suffix;
  const left = new Uint32Array(draftEnd - prefix + 1), right = new Uint32Array(left.length);
  function lengths(row: Uint32Array, start: number, stop: number, from: number, width: number, dir: 1 | -1) {
    row.fill(0, 0, width + 1);
    for (let i = start; i !== stop; i += dir) {
      let diagonal = 0;
      for (let j = 1; j <= width; j++) {
        const above = row[j];
        row[j] = orig[i].text === draft[from + (j - 1) * dir] ? diagonal + 1 : Math.max(above, row[j - 1]);
        diagonal = above;
      }
    }
  }
  let old = prefix, next = prefix;
  function matchLine(match: number, i: number) {
    // Replacements keep their previous breaks, extra lines get the dominant EOL.
    while (next < i) eols[next++] = old < match ? orig[old++].eol : fallbackEol;
    if (i < draftEnd) eols[i] = orig[match].eol;
    old = match + 1;
    next = i + 1;
  }
  function align(start: number, end: number, from: number, to: number) {
    if (start === end || from === to) return;
    if (end - start === 1) {
      for (let j = from; j < to; j++) if (orig[start].text === draft[j]) return matchLine(start, j);
      return;
    }
    const mid = Math.floor((start + end) / 2), width = to - from;
    lengths(left, start, mid, from, width, 1);
    lengths(right, end - 1, mid - 1, to - 1, width, -1);
    let best = 0, split = from;
    for (let j = 0; j <= width; j++) {
      const score = left[j] + right[width - j];
      if (score >= best) { best = score; split = from + j; }
    }
    if (!best) return;
    align(start, mid, from, split);
    align(mid, end, split, to);
  }
  align(prefix, origEnd, prefix, draftEnd);
  matchLine(origEnd, draftEnd);

  let out = "";
  for (let i = 0; i < draft.length; i += 1) {
    out += draft[i];
    if (i < draft.length - 1) out += eols[i] || fallbackEol;
  }
  return out;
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

export interface PendingExcludesResolutionError {
  target: "edit" | "batch";
  rule: string;
  issue: ExportExcludeRuleIssue | "duplicate" | "max";
}

/**
 * Commit an active inline edit (when switching to another chip) before opening `nextIndex`,
 * rejecting invalid edits instead of silently dropping the previous rule's changes.
 */
export function switchExportExcludeInlineEdit(
  rules: readonly string[],
  editingIndex: number | null,
  editingValue: string,
  nextIndex: number,
):
  | { ok: true; rules: string[]; nextIndex: number; nextValue: string }
  | { ok: false; error: PendingExcludesResolutionError } {
  if (nextIndex < 0 || nextIndex >= rules.length) {
    return { ok: false, error: { target: "edit", rule: "", issue: "invalid" } };
  }
  if (editingIndex === null) {
    return { ok: true, rules: [...rules], nextIndex, nextValue: rules[nextIndex] };
  }
  if (editingIndex === nextIndex) {
    return { ok: true, rules: [...rules], nextIndex, nextValue: editingValue };
  }
  const edited = replaceExportExcludeRule(rules, editingIndex, editingValue);
  if (!edited.ok) {
    return { ok: false, error: { target: "edit", rule: editingValue.trim(), issue: edited.issue } };
  }
  return { ok: true, rules: edited.rules, nextIndex, nextValue: edited.rules[nextIndex] };
}

/**
 * Validate and fold active inline edit + pending batch input into `rules` in one shared path
 * used by both "Add Rules" and whole-page Save.
 */
export function resolvePendingExportExcludes(params: {
  rules: readonly string[];
  editingIndex: number | null;
  editingValue: string;
  pendingBatchText: string;
  max?: number;
}):
  | { ok: true; rules: string[] }
  | { ok: false; error: PendingExcludesResolutionError } {
  const max = params.max ?? MAX_EXPORT_EXCLUDES;
  let nextRules = [...params.rules];
  if (params.editingIndex !== null) {
    const edited = replaceExportExcludeRule(nextRules, params.editingIndex, params.editingValue);
    if (!edited.ok) {
      return { ok: false, error: { target: "edit", rule: params.editingValue.trim(), issue: edited.issue } };
    }
    nextRules = edited.rules;
  }
  const candidates = parseExportExcludeBatch(params.pendingBatchText);
  if (candidates.length > 0) {
    for (const candidate of candidates) {
      const check = validateExportExcludeRule(candidate);
      if (!check.ok) {
        return { ok: false, error: { target: "batch", rule: candidate, issue: check.issue } };
      }
    }
    const merged = mergeExportExcludeRules(nextRules, candidates, max);
    if (merged.overflow > 0) {
      return { ok: false, error: { target: "batch", rule: "", issue: "max" } };
    }
    nextRules = merged.rules;
  }
  return { ok: true, rules: nextRules };
}

/** Pure Clear All state transition: clears both committed rules and pending batch/inline inputs. */
export function clearExportExcludesState(): {
  exportExcludes: string[];
  pendingExcludeText: string;
  editingExcludeIndex: null;
  editingExcludeValue: string;
} {
  return {
    exportExcludes: [],
    pendingExcludeText: "",
    editingExcludeIndex: null,
    editingExcludeValue: "",
  };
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

/** Preserves user-checked cleanup item IDs that remain selectable in a refreshed inspect snapshot. */
export function preserveSelectableCleanupIds(
  prevCheckedIds: ReadonlySet<string>,
  categories: readonly { readonly items: readonly { readonly id: string; readonly selectable: boolean }[] }[],
): Set<string> {
  const selectable = new Set<string>();
  for (const cat of categories) {
    for (const item of cat.items) {
      if (item.selectable) selectable.add(item.id);
    }
  }
  const next = new Set<string>();
  for (const id of prevCheckedIds) {
    if (selectable.has(id)) next.add(id);
  }
  return next;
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
