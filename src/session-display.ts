import type { CoreIdentityRef, SessionRecordSourceKind, SessionRecordSummary } from "@hikoo-core/ai-law-contracts";
import type { WorkspaceIdentitySummary } from "./contract.js";

export type HistorySpeakerInput = Partial<
  Pick<SessionRecordSummary, "sourceKind" | "identityRef" | "harnessId" | "targetId" | "memberId">
>;

export interface HistorySpeakerCatalog {
  associatedIdentities?: readonly WorkspaceIdentitySummary[];
  identityNames?: Readonly<Record<string, string>>;
  harnessNames?: Readonly<Record<string, string>>;
  targetNames?: Readonly<Record<string, string>>;
}

export interface ResolveHistorySpeakerOptions {
  fallback?: string;
  includeSeat?: boolean;
}

export interface WorkspaceHistoryWarning {
  code?: string;
  message: string;
  targetId?: string;
}

const LEGACY_NATIVE_LIST_WARNING_RE = /^Could not list native sessions for ([^.\s]+)\.?$/i;

const KNOWN_ENGINE_LABELS: Readonly<Record<string, string>> = {
  aider: "Aider",
  "amp-cli": "Amp",
  antigravity: "Antigravity",
  "antigravity-cli": "Antigravity",
  "antigravity-desktop": "Antigravity",
  "auggie-cli": "Auggie",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  "claude-code-cli": "Claude Code",
  "cline-cli": "Cline",
  codebuddy: "CodeBuddy",
  "codebuddy-cn": "CodeBuddy CN",
  codex: "Codex",
  "codex-cli": "Codex",
  "copilot-cli": "GitHub Copilot",
  cursor: "Cursor",
  "cursor-cli": "Cursor",
  "cursor-desktop": "Cursor",
  "droid-cli": "Droid",
  dsh: "DSH",
  gemini: "Gemini CLI",
  "gemini-cli": "Gemini CLI",
  "goose-cli": "Goose",
  "grok-cli": "Grok",
  kimi: "Kimi",
  "kiro-cli": "Kiro",
  "kiro-desktop": "Kiro",
  "minimax-code": "MiniMax Code",
  opencode: "OpenCode",
  "openhands-cli": "OpenHands",
  "pi-cli": "Pi",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  "qwen-code": "Qwen Code",
  trae: "Trae",
  "trae-cn": "Trae CN",
  traework: "Trae Work",
  "traework-cn": "Trae Work CN",
  "vibe-cli": "Vibe",
  windsurf: "Windsurf",
  "windsurf-desktop": "Windsurf",
  workbuddy: "WorkBuddy",
  "workbuddy-ai": "WorkBuddy",
  zcode: "ZCode",
  "zed-desktop": "Zed",
};

function clean(value?: string | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function ownString(record: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  const val = record[key];
  return typeof val === "string" ? clean(val) || undefined : undefined;
}

function resolveSavedIdentity(
  ref: CoreIdentityRef | undefined,
  catalog?: HistorySpeakerCatalog,
): string | undefined {
  const id = clean(ref?.identity);
  if (!id) return undefined;
  const assoc = catalog?.associatedIdentities?.find(
    (entry) => clean(entry.ref?.identity) === id || (!entry.ref?.harness && clean(entry.id) === id),
  );
  if (assoc && clean(assoc.name)) return clean(assoc.name);
  const fromMap = ownString(catalog?.identityNames, id);
  if (fromMap) return fromMap;
  return undefined;
}

function resolveEngineName(
  input: { harnessKeys?: readonly (string | undefined)[]; targetId?: string },
  catalog?: HistorySpeakerCatalog,
): string | undefined {
  const harnessKeys = [...new Set((input.harnessKeys ?? []).map(clean).filter(Boolean))];
  const targetId = clean(input.targetId);
  if (harnessKeys.length === 0 && !targetId) return undefined;

  for (const key of harnessKeys) {
    const byHarness = ownString(catalog?.harnessNames, key);
    if (byHarness) return byHarness;
  }
  for (const key of harnessKeys) {
    const assoc = catalog?.associatedIdentities?.find((entry) => clean(entry.ref?.harness) === key);
    if (assoc && clean(assoc.name)) return clean(assoc.name);
  }

  if (targetId) {
    const byTarget = ownString(catalog?.targetNames, targetId);
    if (byTarget) return byTarget;

    const known = ownString(KNOWN_ENGINE_LABELS, targetId.toLowerCase());
    if (known) return known;

    return targetId;
  }

  return undefined;
}

export function parseNativeSessionListWarning(warning: WorkspaceHistoryWarning): { targetId?: string } | undefined {
  const legacy = LEGACY_NATIVE_LIST_WARNING_RE.exec(warning.message.trim());
  if (warning.code !== "NATIVE_SESSIONS_LIST_FAILED" && !legacy) return;
  return { targetId: clean(warning.targetId) || legacy?.[1] };
}

export function resolveHistoryWarningEngineLabel(
  targetId?: string,
  catalog?: Pick<HistorySpeakerCatalog, "targetNames">,
): string | undefined {
  const id = clean(targetId);
  const label = ownString(catalog?.targetNames, id);
  return label && label.toLowerCase() !== id.toLowerCase() ? label : resolveEngineName({ targetId: id });
}

export function filterVisibleHistoryWarnings(
  warnings: readonly WorkspaceHistoryWarning[],
  sourceFilter: "all" | SessionRecordSourceKind,
): WorkspaceHistoryWarning[] {
  if (sourceFilter === "all" || sourceFilter === "native") return [...warnings];
  return warnings.filter(warning => !parseNativeSessionListWarning(warning));
}

/**
 * Contract-aligned resolver:
 * Returns `undefined` when neither a saved identity display name nor a local engine name resolves,
 * allowing `<SessionTranscriptView>` to render its localized default ("助手"/"Assistant").
 */
export function resolveHistoryAssistantRoleLabel(
  item: HistorySpeakerInput | null | undefined,
  catalog?: HistorySpeakerCatalog,
  options: Omit<ResolveHistorySpeakerOptions, "fallback"> = {},
): string | undefined {
  if (!item) return undefined;

  const savedName = resolveSavedIdentity(item.identityRef, catalog);
  const engineName = resolveEngineName(
    {
      harnessKeys: [item.identityRef?.harness, item.harnessId],
      targetId: item.targetId,
    },
    catalog,
  );
  const baseName = savedName || engineName;
  if (!baseName) return undefined;

  if (options.includeSeat !== false && item.sourceKind === "workspace") {
    const seat = clean(item.memberId);
    if (seat && seat.toLowerCase() !== baseName.toLowerCase()) {
      return `${baseName} · ${seat}`;
    }
  }
  return baseName;
}

export function resolveHistorySpeakerLabel(
  item: HistorySpeakerInput | null | undefined,
  catalog?: HistorySpeakerCatalog,
  options: ResolveHistorySpeakerOptions = {},
): string {
  const fallback = clean(options.fallback) || "助手";
  return resolveHistoryAssistantRoleLabel(item, catalog, options) ?? fallback;
}
