import type {
  CoreIdentityRef,
  SandboxEgressMode,
  SandboxFileScope,
  SandboxLocalPortMode,
  SandboxPolicy,
  SessionRecordSourceKind,
  ShellFocusPayload,
} from "@hikoo-core/ai-law-contracts";
import type { WorkspaceCowPolicy } from "@hikoo-core/ai-scroll-spec";
import {
  formatVortexError,
  supportsTuiLaunch,
  supportsTuiResume,
  tuiLaunchUnsupportedHint,
  type NoticeTone,
  type VortexErrorOverrides,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  ActiveSession,
  BranchesListResult,
  CleanupCategoryId,
  CleanupCategorySummary,
  CleanupItem,
  CleanupRiskDetail,
  CloneResult,
  CowMechanism,
  CowResult,
  CowStrategy,
  DirtyWorktreeBlocker,
  EffectiveHistorianConfig,
  GlobalHistorianConfig,
  HistorianConfigMode,
  HistorianEntryDetail,
  HistorianEntrySummary,
  HistorianIdentityChoice,
  HistorianRunResponse,
  HistorianStateResponse,
  HistorianTier,
  IdentityChoiceRef,
  LaunchIdentitiesResponse,
  LaunchIdentityCapabilities,
  LaunchIdentityItem,
  LaunchIdentityRouteMode,
  WorkspaceAdapterCapabilities,
  WorkspaceCleanupExecuteInput,
  WorkspaceCleanupExecuteResponse,
  WorkspaceCleanupInspectInput,
  WorkspaceCleanupInspectResponse,
  WorkspaceCleanupSummary,
  WorkspaceDetailData,
  WorkspaceDirtyGitConfirmation,
  WorkspaceDirtyRepoDetail,
  WorkspaceDocumentSummary,
  WorkspaceFileEntry,
  WorkspaceFileGitStatus,
  WorkspaceFileReadInput,
  WorkspaceFileReadResponse,
  WorkspaceFileReadonlyReason,
  WorkspaceFileRevealInput,
  WorkspaceFileRevealResponse,
  WorkspaceFileWriteErrorCode,
  WorkspaceFileWriteInput,
  WorkspaceFileWriteResponse,
  WorkspaceFilesListInput,
  WorkspaceFilesListResponse,
  WorkspaceFilesTrashInput,
  WorkspaceFilesTrashResponse,
  WorkspaceGroupSummary,
  WorkspaceHistorianConfig,
  WorkspaceIdentitySummary,
  WorkspaceListItem,
  WorkspaceRepoDetail,
  WorkspaceRepoGitSummary,
  WorkspaceSessionHistory,
  WorkspaceSessionItem,
  WorkspaceSessionsListResponse,
  WorkspaceSessionsResult,
  Worktree,
  WorktreeCloneSummary,
  WorktreeCreateResult,
  WorktreeLaunchResult,
  WorktreeLaunchTree,
  WorktreeSourceCloneSummary,
} from "../../src/contract.js";
import {
  filterVisibleHistoryWarnings,
  parseNativeSessionListWarning,
  resolveHistoryWarningEngineLabel,
  type WorkspaceHistoryWarning,
} from "../../src/session-display.js";
import { t } from "./i18n.js";

export type {
  ActiveSession,
  BranchesListResult,
  CleanupCategoryId,
  CleanupCategorySummary,
  CleanupItem,
  CleanupRiskDetail,
  CloneResult,
  CowMechanism,
  CowResult,
  CowStrategy,
  DirtyWorktreeBlocker,
  EffectiveHistorianConfig,
  GlobalHistorianConfig,
  HistorianConfigMode,
  HistorianEntryDetail,
  HistorianEntrySummary,
  HistorianIdentityChoice,
  HistorianRunResponse,
  HistorianStateResponse,
  HistorianTier,
  IdentityChoiceRef,
  LaunchIdentitiesResponse,
  LaunchIdentityCapabilities,
  LaunchIdentityItem,
  LaunchIdentityRouteMode,
  WorkspaceAdapterCapabilities,
  WorkspaceCleanupExecuteInput,
  WorkspaceCleanupExecuteResponse,
  WorkspaceCleanupInspectInput,
  WorkspaceCleanupInspectResponse,
  WorkspaceCleanupSummary,
  WorkspaceDetailData,
  WorkspaceDirtyGitConfirmation,
  WorkspaceDirtyRepoDetail,
  WorkspaceDocumentSummary,
  WorkspaceFileEntry,
  WorkspaceFileGitStatus,
  WorkspaceFileReadInput,
  WorkspaceFileReadResponse,
  WorkspaceFileReadonlyReason,
  WorkspaceFileRevealInput,
  WorkspaceFileRevealResponse,
  WorkspaceFileWriteErrorCode,
  WorkspaceFileWriteInput,
  WorkspaceFileWriteResponse,
  WorkspaceFilesListInput,
  WorkspaceFilesListResponse,
  WorkspaceFilesTrashInput,
  WorkspaceFilesTrashResponse,
  WorkspaceGroupSummary,
  WorkspaceHistorianConfig,
  WorkspaceIdentitySummary,
  WorkspaceListItem,
  WorkspaceRepoDetail,
  WorkspaceRepoGitSummary,
  WorkspaceSessionHistory,
  WorkspaceSessionItem,
  WorkspaceSessionsListResponse,
  WorkspaceSessionsResult,
  Worktree as Tree,
  WorktreeCloneSummary,
  WorktreeCreateResult,
  WorktreeLaunchResult,
  WorktreeLaunchTree,
  WorktreeSourceCloneSummary,
};

export type {
  CoreIdentityRef,
  SandboxEgressMode,
  SandboxFileScope,
  SandboxLocalPortMode,
  SandboxPolicy,
  SessionRecordSourceKind,
  ShellFocusPayload,
};
export type LibraryTabId = "workspaces" | "historian" | "identities" | "cli-workbench" | "settings";
export type WorkspaceSubTabId = "files" | "history" | "branches" | "services" | "overview";

// 与 src/contract.ts 及 @hikoo-core/ai-law-contracts SandboxPolicy 同步
export interface WorkspaceSandboxPolicy extends SandboxPolicy {}

export interface WorkspaceSandboxDraft {
  fileScope: SandboxFileScope;
  extraWritePaths: string[];
  localPortMode: SandboxLocalPortMode;
  allowedLocalPorts: number[];
  egressMode: SandboxEgressMode | null;
  allowedDomains: string[];
}

export type ArtifactCategoryId = "worktrees" | "sandboxTmp" | "buildArtifacts";

export const SHORT_LINK_ITEM_ID = "shortLink" as const;

export interface ArtifactItem {
  /** worktrees: `worktrees:<m>/<r>` | `dot-hikoo:<m>/<r>`; sandboxTmp: `tmp` | `runs` | `shortLink`; buildArtifacts: `artifacts` */
  id: string;
  label: string;
  path: string;
  bytes: number;
  detail?: string;
  reclaimable: boolean;
  blockedReason?: string;
  worktree?: {
    memberId: string;
    repoId: string;
    branch: string;
    dirtyCount: number;
  };
}

export interface ArtifactCategory {
  id: ArtifactCategoryId;
  bytes: number;
  fileCount: number;
  dirCount: number;
  lastModified?: string;
  reclaimable: boolean;
  blockedReason?: string;
  items: ArtifactItem[];
}

export interface WorkspaceTmpLinkStatus {
  path: string;
  exists: boolean;
  valid: boolean;
  target?: string;
}

export interface WorkspaceExternalWorktree {
  repoId: string;
  branch?: string;
  path: string;
}

export interface WorkspaceSandboxInspect {
  supported: boolean;
  platform?: string;
  proxyEnforced?: boolean;
  enabled: boolean;
  fileScope?: SandboxFileScope;
  localPortMode?: SandboxLocalPortMode;
  allowedLocalPorts?: number[];
  egressMode?: SandboxEgressMode | null;
  allowedDomains?: string[];
  defaultWritePaths: string[];
  extraWritePaths: string[];
  cacheWritePaths: string[];
  reason?: string;
}

export interface WorkspaceArtifactsInspect {
  workspaceId: string;
  categories: ArtifactCategory[];
  totalBytes: number;
  activeSessionCount: number;
  groupCompleted: boolean;
  tmpLink: WorkspaceTmpLinkStatus;
  externWorktrees: WorkspaceExternalWorktree[];
  sandbox: WorkspaceSandboxInspect;
}

export type ArtifactSkipKind = "protected" | "in_use" | "permission" | "failed";

export interface WorkspaceArtifactsCleanResult {
  freedBytes: number;
  removed: string[];
  skipped: Array<{ id: string; reason: string; kind?: ArtifactSkipKind }>;
  warnings: string[];
  tmpLinkRemoved: boolean;
}

export function readWorkspaceSandboxPolicy(workspace?: WorkspaceDetailData["workspace"]): WorkspaceSandboxPolicy | undefined {
  const raw = (workspace as (WorkspaceDetailData["workspace"] & { sandbox?: WorkspaceSandboxPolicy }) | undefined)?.sandbox;
  if (!raw || typeof raw !== "object") return undefined;
  const fileScope =
    raw.fileScope === "workspace" || raw.fileScope === "workspace-plus" || raw.fileScope === "full-machine"
      ? raw.fileScope
      : undefined;
  const localPortMode =
    raw.localPortMode === "restricted" || raw.localPortMode === "all-local"
      ? raw.localPortMode
      : undefined;
  const egressMode =
    raw.egressMode === "proxy-routed" || raw.egressMode === "proxy-only" || raw.egressMode === "offline"
      ? raw.egressMode
      : raw.egressMode === null
        ? null
        : undefined;
  return {
    ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
    ...(fileScope !== undefined ? { fileScope } : {}),
    ...(Array.isArray(raw.extraWritePaths)
      ? { extraWritePaths: raw.extraWritePaths.filter((p): p is string => typeof p === "string") }
      : {}),
    ...(localPortMode !== undefined ? { localPortMode } : {}),
    ...(Array.isArray(raw.allowedLocalPorts)
      ? {
          allowedLocalPorts: raw.allowedLocalPorts.filter(
            (p): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535,
          ),
        }
      : {}),
    ...(egressMode !== undefined ? { egressMode } : {}),
    ...(Array.isArray(raw.allowedDomains)
      ? { allowedDomains: raw.allowedDomains.filter((d): d is string => typeof d === "string") }
      : {}),
  };
}

export function resolveWorkspaceSandboxDraft(policy?: WorkspaceSandboxPolicy): WorkspaceSandboxDraft {
  const extraWritePaths = [...(policy?.extraWritePaths ?? [])];
  const fileScope: SandboxFileScope =
    policy?.fileScope ??
    (policy?.enabled === false ? "full-machine" : extraWritePaths.length > 0 ? "workspace-plus" : "workspace");
  return {
    fileScope,
    extraWritePaths,
    localPortMode: policy?.localPortMode ?? "restricted",
    allowedLocalPorts: [...new Set(policy?.allowedLocalPorts ?? [])].sort((a, b) => a - b),
    egressMode: policy?.egressMode ?? null,
    allowedDomains: [...(policy?.allowedDomains ?? [])],
  };
}

export function computeCategoryReclaimableBytes(category: ArtifactCategory): number {
  if (!category.reclaimable) return 0;
  const diskItems = category.items.filter((item) => item.id !== SHORT_LINK_ITEM_ID);
  if (diskItems.length === 0) return category.items.length > 0 ? 0 : Math.max(0, category.bytes);
  const allReclaimable = diskItems.every((item) => item.reclaimable);
  if (allReclaimable) return Math.max(0, category.bytes);
  return diskItems.reduce((sum, item) => sum + (item.reclaimable ? Math.max(0, item.bytes) : 0), 0);
}

export function computeTotalReclaimableBytes(categories: readonly ArtifactCategory[]): number {
  return categories.reduce((sum, cat) => sum + computeCategoryReclaimableBytes(cat), 0);
}

export type WorkspaceAssociatedIdentity = WorkspaceIdentitySummary;
export type WorkspaceSessionSourceKind = SessionRecordSourceKind;
export type WorkspaceSessionHistoryItem = WorkspaceSessionItem;
export type WorkspaceDocEntry = WorkspaceDocumentSummary;

export interface WorkspaceTuiResumeState {
  supported: boolean;
  hint?: string;
}

export function resolveWorkspaceTuiResumeState(
  targetId: string | undefined,
  adapterCapabilities?: Record<string, WorkspaceAdapterCapabilities>,
): WorkspaceTuiResumeState {
  if (!targetId) return { supported: true };
  const caps = adapterCapabilities?.[targetId];
  if (supportsTuiResume(caps)) return { supported: true };
  if (supportsTuiLaunch(caps)) {
    return {
      supported: false,
      hint: t("library.history.tuiResumeUnsupported", "当前引擎支持终端新开，但暂不支持直接续接历史原生会话。"),
    };
  }
  return { supported: false, hint: tuiLaunchUnsupportedHint() };
}

export interface WorkspaceDocsListResponse {
  documents: WorkspaceDocumentSummary[];
}

export interface WorkspaceDocReadResponse {
  path: string;
  text: string;
}

export function extractAssociatedIdentities(detail?: WorkspaceDetailData): WorkspaceIdentitySummary[] {
  if (!detail) return [];
  const seen = new Set<string>();
  const out: WorkspaceIdentitySummary[] = [];
  for (const item of detail.associatedIdentities ?? []) {
    if (!item || !item.ref) continue;
    const key = item.ref.identity
      ? `identity:${item.ref.identity}`
      : item.ref.harness
        ? `harness:${item.ref.harness}`
        : item.id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: item.id || item.ref.identity || item.ref.harness || key,
      name: item.name?.trim() || t("library.identity.unnamed", "未命名身份"),
      ref: item.ref,
    });
  }
  for (const rawId of detail.identityIds ?? []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const ref: CoreIdentityRef = id.startsWith("harness:")
      ? { harness: id.slice("harness:".length) }
      : { identity: id.startsWith("identity:") ? id.slice("identity:".length) : id };
    const key = ref.identity ? `identity:${ref.identity}` : `harness:${ref.harness ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: ref.identity ?? ref.harness ?? id, name: t("library.identity.unnamed", "未命名身份"), ref });
  }
  return out;
}

export function resolveHistoryIdentityRef(item: WorkspaceSessionItem): CoreIdentityRef | null {
  if (item.identityRef && (item.identityRef.identity || item.identityRef.harness)) {
    return item.identityRef;
  }
  if (item.harnessId?.trim()) return { harness: item.harnessId.trim() };
  return null;
}

export function formatHistoryIdentityLabel(item: WorkspaceSessionItem): string {
  const ref = resolveHistoryIdentityRef(item);
  if (ref?.identity) return ref.identity;
  if (ref?.harness) return ref.harness;
  return item.targetId || "—";
}

export function formatByteSize(bytes?: number, partial?: boolean): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  const prefix = partial ? "≥ " : "";
  if (bytes < 1024) return `${prefix}${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${prefix}${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${prefix}${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${prefix}${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface EffectiveCleanupSelection {
  effectiveItems: CleanupItem[];
  effectiveIds: string[];
  coveredChildIds: Set<string>;
  riskyItems: CleanupItem[];
  includesChatArchive: boolean;
  totalBytes: number;
  bytesPartial: boolean;
}

export function computeEffectiveCleanupSelection(
  inspect: WorkspaceCleanupInspectResponse | null,
  checkedIds: ReadonlySet<string>,
): EffectiveCleanupSelection {
  const empty: EffectiveCleanupSelection = {
    effectiveItems: [],
    effectiveIds: [],
    coveredChildIds: new Set(),
    riskyItems: [],
    includesChatArchive: false,
    totalBytes: 0,
    bytesPartial: false,
  };
  if (!inspect) return empty;
  const allItems = inspect.categories.flatMap((c) => c.items);
  const byId = new Map(allItems.map((item) => [item.id, item]));
  const selectableChecked = new Set<string>();
  for (const item of allItems) {
    if (item.selectable && checkedIds.has(item.id)) selectableChecked.add(item.id);
  }
  const coveredChildIds = new Set<string>();
  for (const item of allItems) {
    let ancestorId = item.parentItemId;
    const seen = new Set<string>([item.id]);
    while (ancestorId && !seen.has(ancestorId)) {
      if (selectableChecked.has(ancestorId)) {
        coveredChildIds.add(item.id);
        break;
      }
      seen.add(ancestorId);
      ancestorId = byId.get(ancestorId)?.parentItemId;
    }
  }
  const effectiveItems: CleanupItem[] = [];
  const effectiveIds: string[] = [];
  const riskyItems: CleanupItem[] = [];
  let includesChatArchive = false;
  let totalBytes = 0;
  let bytesPartial = false;
  for (const item of allItems) {
    if (!selectableChecked.has(item.id) || coveredChildIds.has(item.id)) continue;
    effectiveItems.push(item);
    effectiveIds.push(item.id);
    if (item.requiresConfirm) riskyItems.push(item);
    if (item.categoryId === "chatArchive") includesChatArchive = true;
    totalBytes += Math.max(0, item.bytes);
    if (item.bytesPartial) bytesPartial = true;
  }
  return {
    effectiveItems,
    effectiveIds,
    coveredChildIds,
    riskyItems,
    includesChatArchive,
    totalBytes,
    bytesPartial,
  };
}

const KNOWN_REASON_CODES = new Set([
  "EXTERNAL_MOUNT",
  "HAS_OTHER_WORKTREES",
  "GROUP_ACTIVE",
  "ACTIVE_SESSION",
  "RELAY_ACTIVE",
  "HISTORIAN_BUSY",
  "WORKTREE_LOCKED",
  "PROTECTED_PATH",
  "SCAN_INCOMPLETE",
  "TMP_LINK_UNSAFE",
  "RISK_UNCONFIRMED",
  "IN_USE",
  "NOT_FOUND",
  "TRASH_UNAVAILABLE",
  "FAILED",
]);

export function localizeWorkspaceReason(
  reasonCode?: string,
  fallbackCode?: string,
  fallbackReason?: string,
): string {
  const normalized =
    reasonCode && KNOWN_REASON_CODES.has(reasonCode)
      ? reasonCode
      : fallbackCode === "PROTECTED"
        ? "PROTECTED_PATH"
        : fallbackCode && KNOWN_REASON_CODES.has(fallbackCode)
          ? fallbackCode
          : "";
  if (normalized) {
    return t(`library.reason.${normalized}`, fallbackReason || normalized);
  }
  return fallbackReason || fallbackCode || "";
}

export function parseDirtyGitConfirmation(error: unknown): WorkspaceDirtyGitConfirmation | null {
  const details = (error as { details?: Record<string, unknown> } | null | undefined)?.details;
  if (!details || details.code !== "GIT_DIRTY_CONFIRM_REQUIRED") return null;
  if (!Array.isArray(details.dirtyRepos) || typeof details.confirmToken !== "string" || !details.confirmToken) {
    return null;
  }
  return {
    code: "GIT_DIRTY_CONFIRM_REQUIRED",
    dirtyRepos: details.dirtyRepos as WorkspaceDirtyRepoDetail[],
    confirmToken: details.confirmToken,
  };
}

export function getErrorDetailCode(error: unknown): string {
  const details = (error as { details?: Record<string, unknown> } | null | undefined)?.details;
  return typeof details?.code === "string" ? details.code : "";
}

export function sessionSourceLabel(kind: WorkspaceSessionSourceKind): string {
  switch (kind) {
    case "workspace":
      return t("library.history.sourceWorkspace", "项目组席位");
    case "relay":
      return t("library.history.sourceRelay", "多身份接力");
    case "standalone":
      return t("library.history.sourceStandalone", "CLI 工作台");
    case "native":
      return t("library.history.sourceNative", "本机原生");
  }
}

export { filterVisibleHistoryWarnings, type WorkspaceHistoryWarning };

export function formatHistoryWarningMessage(
  warning: WorkspaceHistoryWarning,
  catalog?: { targetNames?: Readonly<Record<string, string>> },
): string {
  const parsed = parseNativeSessionListWarning(warning);
  if (parsed) {
    const engine = resolveHistoryWarningEngineLabel(parsed.targetId, catalog);
    return engine
      ? t("library.history.warnNativeListFailed", "无法读取 {engine} 的本机原生会话。", { engine })
      : t("library.history.warnNativeListFailedGeneric", "部分本机原生会话暂时无法读取。");
  }
  return warning.message;
}

export interface NoticeMessage {
  tone: NoticeTone;
  title?: string;
  text: string;
}

export function encodeIdentityKey(ref: {
  harness?: string;
  identity?: string;
  harnessId?: string;
  identityId?: string;
}): string {
  if (ref.harness) return `harness:${ref.harness}`;
  if (ref.harnessId) return `harness:${ref.harnessId}`;
  if (ref.identity) return `identity:${ref.identity}`;
  if (ref.identityId) return `identity:${ref.identityId}`;
  return "";
}

export function decodeIdentityKey(key: string): IdentityChoiceRef | null {
  if (key.startsWith("harness:") && key.length > 8) return { harness: key.slice(8) };
  if (key.startsWith("identity:") && key.length > 9) return { identity: key.slice(9) };
  if (key.trim()) return { identity: key.trim() };
  return null;
}

export function shortTime(iso?: string): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function cowPolicyLabel(policy?: WorkspaceCowPolicy): string {
  return policy === "copy"
    ? t("library.cow.copy", "强制标准复制")
    : t("library.cow.auto", "自动零拷贝");
}

export function parsePathList(raw: string): string[] {
  return raw
    .split(/[,\n\r]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function mechanismLabel(mechanism: CloneResult["mechanism"]): string {
  if (mechanism === "apfs-clonefile") return t("library.mech.apfs", "APFS clonefile 零拷贝");
  if (mechanism === "linux-reflink") return t("library.mech.reflink", "Linux reflink 零拷贝");
  return t("library.mech.copy", "标准复制");
}

export function worktreeResultNotice(res: WorktreeCreateResult): NoticeMessage | null {
  const { sourceCloned: src, cloned: cache } = res;
  if (!src && !cache) return null;
  const parts: string[] = [];
  if (src) {
    if (src.clonedCount > 0) {
      parts.push(
        (src.checkedOutCount ?? 0) > 0
          ? `${src.clonedCount} CoW + ${src.checkedOutCount} checkout`
          : `${src.clonedCount} CoW`,
      );
    } else {
      parts.push(src.checkedOutCount !== undefined ? `Git checkout (${src.checkedOutCount})` : "Git checkout");
    }
  }
  if (cache) {
    if (cache.copied.length > 0) parts.push(`Cache: ${cache.copied.join(", ")}`);
    if (cache.skipped.length > 0) parts.push(`Skipped: ${cache.skipped.join(", ")}`);
  }
  const cacheUsedCopy = Boolean(cache && cache.copied.length > 0 && cache.strategy === "copy");
  const fallbackReason = src?.fallbackReason ?? (cacheUsedCopy ? cache?.fallbackReason : undefined);
  const degraded = Boolean(src?.fallbackReason || cacheUsedCopy);
  const detail = parts.join(" · ");
  if (degraded) {
    return {
      tone: "warn",
      title: `Worktree (${t("library.mech.copy", "标准复制")})`,
      text: [fallbackReason, detail].filter(Boolean).join(" · "),
    };
  }
  const cowMechanism =
    src?.strategy === "cow" ? src.mechanism : cache && cache.copied.length > 0 && cache.strategy === "cow" ? cache.mechanism : null;
  return {
    tone: cowMechanism ? "ok" : "info",
    title: cowMechanism ? `Worktree (${mechanismLabel(cowMechanism)})` : "Worktree",
    text: detail || res.path,
  };
}

export function cloneResultNotice(res: CloneResult): NoticeMessage {
  if (res.strategy === "cow") {
    return { tone: "ok", title: `${res.targetPath} (${mechanismLabel(res.mechanism)})`, text: res.path };
  }
  return {
    tone: "warn",
    title: `${res.targetPath} (${t("library.mech.copy", "标准复制")})`,
    text: res.fallbackReason || res.path,
  };
}

export function blockerSummaryText(details?: Record<string, unknown>): string {
  const active = details?.activeSessions as ActiveSession[] | undefined;
  const dirty = details?.dirtyWorktrees as DirtyWorktreeBlocker[] | undefined;
  const lines = [
    ...(active ?? []).map((s) => `${t("library.detail.propSessions", "活动会话")}: ${s.memberId}`),
    ...(dirty ?? []).map((row) => `${row.memberId} / ${row.repoId} (${row.files.join(", ")})`),
  ];
  return lines.length
    ? t(
        "library.err.cleanupBlocked",
        "工作区暂时无法清理，因为还有未结束的会话或未保存的改动（{items}）。请先停止相关会话、提交或处理改动后，再点「重新检查」。",
        { items: lines.join(" · ") },
      )
    : "";
}

const CODE_ERROR_KEYS: Record<string, [string, string]> = {
  ENTRY_ALREADY_EXISTS: ["library.err.entryExists", "同名笔记已存在，请换一个文件名。"],
  DOCUMENT_TOO_LARGE: ["library.err.docTooLarge", "这个文件太大，暂不支持在 Hikoo 内预览。请在访达/文件管理器中直接打开查看。"],
  WORKTREE_DIR_EXISTS: ["library.err.worktreeDirExists", "没能创建工作区副本，目标目录已存在。请换一个空目录或清理后再试。"],
  GIT_NOT_REPO: ["library.err.gitNotRepo", "所选目录不是 Git 仓库，请确认仓库路径后再试。"],
  GIT_NOT_INSTALLED: ["library.err.gitNotInstalled", "未检测到可用的 Git。macOS 请在终端运行 xcode-select --install（或安装 Git），Windows 请安装 Git for Windows，Linux 请通过系统包管理器安装 git 后重试。"],
  GIT_BRANCH_OR_DIR_CONFLICT: ["library.err.gitConflict", "没能创建工作区副本，目标目录或分支已存在冲突。请换一个空目录或新分支后再试。"],
  INVALID_BRANCH_NAME: ["library.err.invalidBranchName", "Git 分支名称不合法，请避免空格、控制字符、「..」、「@{」或以「-」/「/」/「.」开头或结尾。"],
  GIT_BRANCH_EXISTS: ["library.err.gitBranchExists", "同名 Git 分支已存在，请更换其他分支名称后再试。"],
  INVALID_CLONE_PATH: ["library.err.invalidClonePath", "目标相对路径无效：必须为工作区内的相对路径，且不能包含「..」或指向 .hikoo / .git 目录。"],
  WORKSPACE_NAME_TOO_LONG: ["library.err.nameTooLong", "工作区名称不能超过 120 个字符，请精简后再试。"],
  WORKSPACE_GROUP_BOUND: ["library.err.groupBound", "请先在如AI所书解绑项目组。"],
  RELAY_ACTIVE: ["library.err.relayActive", "存在活跃的多身份接力或子 Agent 工作树，请先停止后再操作。"],
  WORKTREE_NOT_FOUND: ["library.err.worktreeNotFound", "未找到可启动的 Git 工作树。"],
  HISTORIAN_NO_GROUP_SOURCES: ["library.err.historianNoGroup", "当前项目组暂无群聊消息或编号文档可提炼。"],
  HISTORIAN_NO_DOCS_SOURCES: ["library.err.historianNoDocs", "当前工作区暂无可提炼内容，请先在工作区 docs/ 中放入 Markdown 文档再试。"],
  HISTORIAN_BUSY: ["library.err.historianBusy", "知识库正在沉淀中，请稍后再试。"],
  HISTORIAN_UNAVAILABLE: ["library.err.historianUnavailable", "知识库沉淀当前不可启动，请稍后重试。"],
  HISTORIAN_IDENTITY_REQUIRED: ["library.err.historianIdReq", "请先在知识库配置中选择底层身份。"],
  HISTORIAN_IDENTITY_NOT_FOUND: ["library.err.historianIdMissing", "配置的知识库身份不存在，请重新选择。"],
  HISTORIAN_NO_REPOS: ["library.err.historianNoRepos", "工作区尚未登记仓库。"],
  WORKSPACE_CHANGED: ["library.err.workspaceChanged", "工作区已变更，请重新操作。"],
  FILE_CONFLICT: ["library.err.fileConflict", "文件已在外部被修改，请刷新最新内容后再保存。"],
  WORKSPACE_FILE_NOT_FOUND: ["library.err.fileNotFound", "原文件已被移动或删除，请先复制保留当前内容再刷新。"],
  REPO_PATH_NOT_FOUND: ["library.err.repoPathNotFound", "仓库目录不存在或无法访问，请检查路径后再试。"],
  EXPORT_DEST_ANCESTOR_OF_WORKSPACE: ["library.err.exportAncestor", "导出目标不能包含当前工作区。"],
  EXPORT_DEST_INSIDE_WORKSPACE: ["library.err.exportInsideWorkspace", "导出目标目录不能位于当前工作区内部，请选择工作区外的目录。"],
  FILE_TOO_LARGE: ["library.err.fileTooLarge", "文件超过 512 KiB 在线编辑上限，请在访达/文件管理器中打开编辑。"],
  READONLY_PATH: ["library.err.readonlyPath", "该路径为系统或只读目录，禁止在线修改。"],
  TRASH_UNAVAILABLE: ["library.err.trashUnavailable", "当前环境无法调用系统废纸篓，未删除任何文件；请通过桌面端运行或在访达中手动删除。"],
  REVEAL_UNAVAILABLE: ["library.err.revealUnavailable", "当前环境暂不支持在文件管理器中打开该路径。"],
  CLEANUP_PLAN_CHANGED: ["library.err.cleanupPlanChanged", "工作区文件或 Git 状态已变化，已重新盘点，请核对后再试。"],
  GIT_DIRTY_CONFIRM_REQUIRED: ["library.err.gitDirtyConfirm", "所选目录包含未提交改动或未推送提交，需确认风险后再移入废纸篓。"],
};

function formatLibraryCodeError(code: string, details?: Record<string, unknown>): string | null {
  const path = typeof details?.path === "string" ? details.path.trim() : "";
  if (code === "REPO_PATH_NOT_FOUND" && path) {
    return t("library.err.repoPathNotFoundPath", "仓库目录「{path}」不存在或无法访问，请检查路径后再试。", { path });
  }
  if (code === "EXPORT_DEST_INSIDE_WORKSPACE" && path) {
    return t("library.err.exportInsideWorkspacePath", "导出目标「{path}」位于当前工作区内部，请选择工作区外的目录。", { path });
  }
  const mapped = CODE_ERROR_KEYS[code];
  return mapped ? t(mapped[0], mapped[1]) : null;
}

export function libraryErrorOverrides(): VortexErrorOverrides {
  const out: Record<string, string | ((err: { details?: Record<string, unknown> }) => string)> = {
    ALREADY_EXISTS: t("library.err.alreadyExists", "工作区 ID 已存在"),
  };
  for (const [code, [key, fallback]] of Object.entries(CODE_ERROR_KEYS)) {
    out[code] = (err) => formatLibraryCodeError(code, err?.details) ?? t(key, fallback);
  }
  return out;
}

export function errorText(error: unknown): string {
  const err = error as { details?: Record<string, unknown> } | null | undefined;
  const code = typeof err?.details?.code === "string" ? err.details.code : "";
  const formatted = code ? formatLibraryCodeError(code, err?.details) : null;
  if (formatted) return formatted;
  return (
    blockerSummaryText(err?.details) ||
    formatVortexError(error, { ALREADY_EXISTS: t("library.err.alreadyExists", "工作区 ID 已存在") })
  );
}
