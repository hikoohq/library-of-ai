import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  isHistorianFeatureEnabled,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  type WorkspacePortRange,
  type WorkspaceServicesChangedEvent,
  type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
import type { WorkspaceCowPolicy } from "@hikoo-core/ai-scroll-spec";
import {
  ActionMenu,
  ActionableErrorNotice,
  AdvancedSection,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  ConfirmDialog,
  DetailBar,
  DirectoryPickerField,
  FactList,
  Field,
  HelpTip,
  LightDialog,
  Notice,
  PageSaveBar,
  PaperSelect,
  PropList,
  ResourceIdField,
  StatusBadge,
  UserTagEditor,
  WorkspaceServicesPanel,
  focusFormField,
  summarizeWorkspaceServices,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  validateHikooIdInput,
  type ActionMenuItem,
  type AdvancedSummaryItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
  type PaperSelectOption,
  type WorkspacePortRangeDraft,
  type WorkspaceServicesSummary,
} from "@hikoo-core/ai-weaver-ui/react";

const RESERVED_REPO_IDS = ["worktrees", "artifacts"] as const;
import { t } from "../i18n.js";
import {
  MAX_EXPORT_EXCLUDES,
  clearExportExcludesState,
  parseExportExcludeBatch,
  planArchiveCleanupWithEditorGuard,
  planUnregisterWithEditorGuard,
  replaceExportExcludeRule,
  resolvePendingExportExcludes,
  switchExportExcludeInlineEdit,
  validateWorkspaceName,
  type PendingExcludesResolutionError,
  type UnregisterGuardKind,
} from "../library-validation.js";
import {
  buildWorkspaceDetailValidationIssues,
  isAbsoluteFilesystemPath,
  pathBasename,
  readWorkspaceRelayCount,
  shouldRefreshOverviewOnTabChange,
} from "../workspace-relay-summary.js";
import {
  cowPolicyLabel,
  errorText,
  extractAssociatedIdentities,
  formatByteSize,
  libraryErrorOverrides,
  parsePathList,
  readWorkspaceSandboxPolicy,
  resolveWorkspaceSandboxDraft,
  type CoreIdentityRef,
  type Tree,
  type WorkspaceCleanupExecuteResponse,
  type WorkspaceCleanupInspectResponse,
  type WorkspaceDetailData,
  type WorkspaceSubTabId,
} from "../library-types.js";
import { WorkspaceBranchesPane } from "./WorkspaceBranchesPane.js";
import { WorkspaceCleanupPanel } from "./WorkspaceCleanupPanel.js";
import { WorkspaceExportCard } from "./WorkspaceExportCard.js";
import { WorkspaceFilesPane } from "./WorkspaceFilesPane.js";
import {
  WorkspaceHistoryPane,
  type WorkspaceHistoryReaderRequest,
  type WorkspaceHistoryResumeResult,
} from "./WorkspaceHistoryPane.js";
import {
  WorkspaceSandboxCard,
  type SandboxPendingFlushResult,
  type SandboxSlice,
} from "./WorkspaceSandboxCard.js";

interface RepoDraft {
  uid: number;
  persistedId?: string;
  id: string;
  path: string;
  defaultBranch: string;
  origin?: "cloned" | "mounted";
  clonedFrom?: string;
}

interface WorkspacePageDraft {
  name: string;
  description: string;
  rootPath: string;
  cowPolicy: WorkspaceCowPolicy;
  clonePathsText: string;
  exportExcludes: string[];
  repos: RepoDraft[];
  sandbox: SandboxSlice;
  userTags: string[];
  portRange: WorkspacePortRangeDraft;
}

type DetailScrollTarget = "overview" | "repos" | "sandbox" | "basic" | "cow" | "cleanup" | "export";

export interface WorkspaceSubTabRequest {
  workspaceId?: string;
  tab: WorkspaceSubTabId;
  seq: number;
  focusTarget?: "docs" | "cleanup" | "export";
}

export interface WorkspaceDetailProps {
  detail: WorkspaceDetailData;
  allUserTags?: readonly string[];
  archiving?: boolean;
  embedded: boolean;
  justCreated?: boolean;
  requestedSubTab?: WorkspaceSubTabRequest | null;
  onConsumeSubTabRequest?: (seq: number) => void;
  filesRefreshSeq?: number;
  onDirtyChange?: (dirty: boolean, label?: string) => void;
  onBeforeSave?: (workspaceId: string) => void;
  onSaveFailed?: (workspaceId: string) => void;
  onSaved: (updated: WorkspaceDetailData) => void;
  onToggleArchive?: (workspace: { id: string; name: string; archived: boolean; hasGroup: boolean }) => Promise<void> | void;
  onBack?: () => void;
  onRefresh: () => void;
  onOpenHistorian?: () => void;
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean; relayThreadCount?: number }) => void;
  onNavigateGroup: () => void;
  onNavigateChat: () => void;
  onNavigateRelay?: (workspaceId: string) => void;
  onNavigateResumeSeat: (workspaceId: string, memberId: string, recordId?: string) => void;
  onResumedWorkbench: (result: WorkspaceHistoryResumeResult) => void;
  onOpenHistoryReader: (req: WorkspaceHistoryReaderRequest) => void;
  onLaunchWorkspace: (
    workspaceId: string,
    workspaceName: string,
    rootPath: string,
    identity?: CoreIdentityRef,
  ) => void;
  onLaunchWorktree: (workspaceId: string, workspaceName: string, tree: Tree) => void;
  onRemoveWorktree: (workspaceId: string, memberId: string, repoId: string, subagent?: boolean) => void;
  onBranch: () => void;
  onWorktree: () => void;
  onClone: () => void;
  onExported: (fileCount: number) => void;
  onBeforeArchiveCleanup?: (workspaceId: string) => void;
  onArchiveCleanupAborted?: (workspaceId: string) => void;
  onCleaned: (receipt?: { workspaceName: string; res: WorkspaceCleanupExecuteResponse }) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function sameBasic(a: Pick<WorkspacePageDraft, "name" | "description" | "rootPath">, b: Pick<WorkspacePageDraft, "name" | "description" | "rootPath">, rootMissing: boolean): boolean {
  if (a.name.trim() !== b.name.trim() || a.rootPath.trim() !== b.rootPath.trim()) return false;
  if (rootMissing) return true;
  return a.description.trim() === b.description.trim();
}

function sameCow(
  a: Pick<WorkspacePageDraft, "cowPolicy" | "clonePathsText" | "exportExcludes">,
  b: Pick<WorkspacePageDraft, "cowPolicy" | "clonePathsText" | "exportExcludes">,
): boolean {
  return (
    a.cowPolicy === b.cowPolicy &&
    sameList(parsePathList(a.clonePathsText), parsePathList(b.clonePathsText)) &&
    sameList(a.exportExcludes, b.exportExcludes)
  );
}

function sameRepoRows(a: readonly RepoDraft[], b: readonly RepoDraft[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (row, idx) =>
        row.id.trim() === b[idx].id.trim() &&
        row.path.trim() === b[idx].path.trim() &&
        row.defaultBranch.trim() === b[idx].defaultBranch.trim(),
    )
  );
}

function sameNumberList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function sameSandbox(a: SandboxSlice, b: SandboxSlice): boolean {
  return (
    a.fileScope === b.fileScope &&
    sameList(a.extraWritePaths, b.extraWritePaths) &&
    a.localPortMode === b.localPortMode &&
    sameNumberList(a.allowedLocalPorts, b.allowedLocalPorts) &&
    a.egressMode === b.egressMode &&
    sameList(
      a.allowedDomains.map((d) => d.toLowerCase()),
      b.allowedDomains.map((d) => d.toLowerCase()),
    )
  );
}

function samePortRangeDraft(a: WorkspacePortRangeDraft, b: WorkspacePortRangeDraft): boolean {
  return a.start.trim() === b.start.trim() && a.end.trim() === b.end.trim();
}

function formatPortRangeDraft(range?: WorkspacePortRange | null): WorkspacePortRangeDraft {
  return range ? { start: String(range.start), end: String(range.end) } : { start: "", end: "" };
}

function validatePortRangeDraft(
  startText: string,
  endText: string,
): { ok: true; value: WorkspacePortRange | null } | { ok: false; error: string } {
  const s = startText.trim();
  const e = endText.trim();
  if (!s && !e) return { ok: true, value: null };
  if (!s || !e) {
    return {
      ok: false,
      error: t("library.services.rangeErrBoth", "起始端口与结束端口需同时填写，或全部留空使用默认池。"),
    };
  }
  const parse = (raw: string) => {
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 1024 && n <= 65535 ? n : null;
  };
  const start = parse(s);
  const end = parse(e);
  if (start === null || end === null || start > end) {
    return {
      ok: false,
      error: t("library.services.rangeErrBounds", "端口须为 1024–65535 之间的整数，且起始端口不得大于结束端口。"),
    };
  }
  return { ok: true, value: { start, end } };
}

function sameWorkspacePageDraft(a: WorkspacePageDraft, b: WorkspacePageDraft, rootMissing: boolean): boolean {
  if (!sameBasic(a, b, rootMissing)) return false;
  if (!sameList(a.userTags, b.userTags)) return false;
  if (rootMissing) return true;
  return (
    sameCow(a, b) &&
    sameRepoRows(a.repos, b.repos) &&
    sameSandbox(a.sandbox, b.sandbox) &&
    samePortRangeDraft(a.portRange, b.portRange)
  );
}

export function WorkspaceDetail({
  detail,
  allUserTags = [],
  archiving = false,
  embedded,
  justCreated = false,
  requestedSubTab,
  onConsumeSubTabRequest,
  filesRefreshSeq = 0,
  onDirtyChange,
  onBeforeSave,
  onSaveFailed,
  onSaved,
  onToggleArchive,
  onBack,
  onRefresh,
  onOpenHistorian,
  onUnregister,
  onNavigateGroup,
  onNavigateChat,
  onNavigateRelay,
  onNavigateResumeSeat,
  onResumedWorkbench,
  onOpenHistoryReader,
  onLaunchWorkspace,
  onLaunchWorktree,
  onRemoveWorktree,
  onBranch,
  onWorktree,
  onClone,
  onExported,
  onBeforeArchiveCleanup,
  onArchiveCleanupAborted,
  onCleaned,
  onStatus,
}: WorkspaceDetailProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const uidRef = useRef(1);
  const repoUidByPersistedIdRef = useRef<Map<string, number>>(new Map());
  const overviewCardRef = useRef<HTMLDivElement | null>(null);
  const reposCardRef = useRef<HTMLDivElement | null>(null);
  const sandboxCardRef = useRef<HTMLDivElement | null>(null);
  const cowCardRef = useRef<HTMLDivElement | null>(null);
  const basicCardRef = useRef<HTMLDivElement | null>(null);
  const cleanupCardRef = useRef<HTMLDivElement | null>(null);
  const exportCardRef = useRef<HTMLDivElement | null>(null);
  const lastSubTabReqRef = useRef(0);
  const scrollReqSeqRef = useRef(1);

  const matchingInitialReq =
    requestedSubTab && (!requestedSubTab.workspaceId || requestedSubTab.workspaceId === detail.id)
      ? requestedSubTab
      : null;

  const [subTab, setSubTab] = useState<WorkspaceSubTabId>(() => matchingInitialReq?.tab ?? "files");
  const [advConfigOpen, setAdvConfigOpen] = useState<boolean>(() => Boolean(detail.rootMissing));
  const [advMetaOpen, setAdvMetaOpen] = useState(false);
  const [focusDocsSeq, setFocusDocsSeq] = useState(0);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<{
    kind: DetailScrollTarget;
    seq: number;
  } | null>(null);
  const [filesEditorDirty, setFilesEditorDirty] = useState(false);
  const [filesDirtyPath, setFilesDirtyPath] = useState<string | null>(null);
  const filesSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const [pendingUnregisterGuard, setPendingUnregisterGuard] = useState<
    | {
        mode: "unregister";
        workspace: { id: string; name: string; rootMissing?: boolean; relayThreadCount?: number };
        kind: UnregisterGuardKind;
        fileName: string;
        canSave: boolean;
      }
    | {
        mode: "archive-cleanup";
        kind: UnregisterGuardKind;
        fileName: string;
        canSave: boolean;
        onProceed: () => void;
        onPreparePreserveChecked: (preserve: boolean) => void;
      }
    | null
  >(null);
  const [savingBeforeUnregister, setSavingBeforeUnregister] = useState(false);
  const [servicesModalDirty, setServicesModalDirty] = useState(false);
  const [servicesSummary, setServicesSummary] = useState<WorkspaceServicesSummary | null>(null);
  const [loadedPortRange, setLoadedPortRange] = useState<{ workspaceId: string; range?: WorkspacePortRange } | null>(null);
  const servicesSummarySeqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [portRangeError, setPortRangeError] = useState<string | null>(null);
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const [reposSubmitAttempted, setReposSubmitAttempted] = useState(false);
  const [sandboxResetSeq, setSandboxResetSeq] = useState(0);
  const [sandboxHasPending, setSandboxHasPending] = useState(false);
  const sandboxFlushRef = useRef<(() => SandboxPendingFlushResult) | null>(null);
  const [pendingExcludeText, setPendingExcludeText] = useState("");
  const [excludeError, setExcludeError] = useState<string | null>(null);
  const [editingExcludeIndex, setEditingExcludeIndex] = useState<number | null>(null);
  const [editingExcludeValue, setEditingExcludeValue] = useState("");
  const [pendingRelaxConfirm, setPendingRelaxConfirm] = useState<{
    text: string;
    payload: Record<string, unknown>;
    snap: WorkspacePageDraft;
    flags: { rootPath: boolean; repos: boolean; sandbox: boolean; portRange: boolean };
  } | null>(null);
  const toast = usePaperToast();

  useEffect(() => {
    setBasicSubmitAttempted(false);
    setReposSubmitAttempted(false);
    setSaveError(null);
    setPortRangeError(null);
    setPendingRelaxConfirm(null);
    setAdvConfigOpen(Boolean(detail.rootMissing));
    setAdvMetaOpen(false);
    setSandboxHasPending(false);
    setPendingExcludeText("");
    setExcludeError(null);
    setEditingExcludeIndex(null);
    setEditingExcludeValue("");
  }, [detail.id, detail.rootMissing]);
  const [cleanupInspect, setCleanupInspect] = useState<WorkspaceCleanupInspectResponse | null>(null);
  const cleanupInspectRef = useRef(cleanupInspect);
  cleanupInspectRef.current = cleanupInspect;
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupError, setCleanupError] = useState<unknown>(null);
  const inspectSeqRef = useRef(0);
  const inspectLoadedWsRef = useRef<string | null>(null);

  const loadCleanupInspect = useCallback(
    async (workspaceId: string): Promise<WorkspaceCleanupInspectResponse | null> => {
      if (!bridge || !workspaceId) return null;
      const seq = ++inspectSeqRef.current;
      inspectLoadedWsRef.current = workspaceId;
      setCleanupLoading(true);
      setCleanupError(null);
      try {
        const res = await bridge.invoke<WorkspaceCleanupInspectResponse>("workspaces.cleanup.inspect", {
          workspaceId,
        });
        if (seq !== inspectSeqRef.current) return null;
        setCleanupInspect(res);
        onStatus("", false);
        return res;
      } catch (err) {
        if (seq !== inspectSeqRef.current) return null;
        const msg = errorText(err);
        if (cleanupInspectRef.current) {
          toast.push({ tone: "error", title: t("library.cleanup.loadFailed", "盘点工作区失败"), text: msg });
        } else {
          inspectLoadedWsRef.current = null;
          setCleanupError(err);
        }
        return null;
      } finally {
        if (seq === inspectSeqRef.current) setCleanupLoading(false);
      }
    },
    [bridge, onStatus, toast],
  );

  useEffect(() => {
    setFilesEditorDirty(false);
    setFilesDirtyPath(null);
    setPendingUnregisterGuard(null);
    setSavingBeforeUnregister(false);
  }, [detail.id]);

  useEffect(() => {
    inspectSeqRef.current += 1;
    inspectLoadedWsRef.current = null;
    setCleanupInspect(null);
    setCleanupError(null);
    setCleanupLoading(false);
    setServicesModalDirty(false);
    repoUidByPersistedIdRef.current.clear();
    setServicesSummary(null);
    setLoadedPortRange(null);
    servicesSummarySeqRef.current += 1;
    setPendingScrollTarget(null);
  }, [detail.id, detail.rootMissing]);

  const handlePortRangeLoaded = useCallback(
    (range: WorkspacePortRange | undefined) => {
      setLoadedPortRange({ workspaceId: detail.id, range });
    },
    [detail.id],
  );

  const loadServicesSummary = useCallback(
    async (workspaceId: string) => {
      if (!bridge || !workspaceId) return;
      const seq = ++servicesSummarySeqRef.current;
      try {
        const res = await bridge.invoke<WorkspaceServicesRpc["workspace.services.list"]["result"]>(
          "workspace.services.list",
          { workspaceId },
        );
        if (seq !== servicesSummarySeqRef.current) return;
        if (res && res.workspaceId === workspaceId) {
          setServicesSummary(summarizeWorkspaceServices(workspaceId, res.services, res.ports));
          setLoadedPortRange({ workspaceId, range: res.portRange });
        }
      } catch {
        // Silent degradation on tab counter badge; full error is surfaced inside WorkspaceServicesPanel.
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (detail.rootMissing || !detail.id || subTab === "services") return;
    void loadServicesSummary(detail.id);
    return () => {
      servicesSummarySeqRef.current += 1;
    };
  }, [detail.id, detail.rootMissing, loadServicesSummary]);

  useUiEvent<WorkspaceServicesChangedEvent>(WORKSPACE_SERVICES_CHANGED_EVENT, (ev) => {
    if (detail.rootMissing || !detail.id || subTab === "services") return;
    if (ev?.workspaceId && ev.workspaceId !== detail.id) return;
    void loadServicesSummary(detail.id);
  });

  useUiEvent("throne.reconnected", () => {
    if (detail.rootMissing || !detail.id || subTab === "services") return;
    void loadServicesSummary(detail.id);
  });

  const handleServicesSummaryChange = useCallback(
    (next: WorkspaceServicesSummary) => {
      if (next.workspaceId !== detail.id) return;
      servicesSummarySeqRef.current += 1;
      setServicesSummary(next);
    },
    [detail.id],
  );

  const needsCleanupInspect =
    !detail.rootMissing && (subTab === "overview" || subTab === "branches");

  const lastOverviewRefreshRef = useRef<{ id: string; subTab: WorkspaceSubTabId }>({ id: detail.id, subTab });
  useEffect(() => {
    const prev = lastOverviewRefreshRef.current;
    lastOverviewRefreshRef.current = { id: detail.id, subTab };
    if (shouldRefreshOverviewOnTabChange(prev, { id: detail.id, subTab, rootMissing: detail.rootMissing })) {
      onRefresh();
    }
  }, [detail.id, detail.rootMissing, onRefresh, subTab]);

  useEffect(() => {
    if (!needsCleanupInspect) return;
    if (inspectLoadedWsRef.current === detail.id) return;
    void loadCleanupInspect(detail.id);
  }, [detail.id, loadCleanupInspect, needsCleanupInspect]);

  useEffect(() => {
    if (!requestedSubTab || requestedSubTab.seq === lastSubTabReqRef.current) return;
    if (requestedSubTab.workspaceId && requestedSubTab.workspaceId !== detail.id) return;
    lastSubTabReqRef.current = requestedSubTab.seq;
    setSubTab(requestedSubTab.tab);
    if (requestedSubTab.focusTarget === "docs") {
      setPendingScrollTarget(null);
      setFocusDocsSeq((n) => n + 1);
    } else if (requestedSubTab.focusTarget === "cleanup" || requestedSubTab.focusTarget === "export") {
      setPendingScrollTarget({ kind: requestedSubTab.focusTarget, seq: requestedSubTab.seq });
    } else {
      setPendingScrollTarget(null);
    }
    onConsumeSubTabRequest?.(requestedSubTab.seq);
  }, [detail.id, onConsumeSubTabRequest, requestedSubTab]);

  useEffect(() => {
    if (!pendingScrollTarget) return;
    const expectedTab: WorkspaceSubTabId = pendingScrollTarget.kind === "repos" ? "branches" : "overview";
    if (subTab !== expectedTab) return;
    const targetKind = pendingScrollTarget.kind;
    setPendingScrollTarget(null);
    window.requestAnimationFrame(() => {
      const targetMap: Record<DetailScrollTarget, HTMLDivElement | null> = {
        overview: overviewCardRef.current,
        repos: reposCardRef.current,
        sandbox: sandboxCardRef.current,
        basic: basicCardRef.current,
        cow: cowCardRef.current,
        cleanup: cleanupCardRef.current,
        export: exportCardRef.current,
      };
      targetMap[targetKind]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [subTab, pendingScrollTarget]);

  const jumpToOverviewCard = useCallback((kind: DetailScrollTarget) => {
    if (kind === "sandbox" || kind === "cow") setAdvConfigOpen(true);
    if (kind === "overview") setAdvMetaOpen(true);
    setSubTab(kind === "repos" ? "branches" : "overview");
    setPendingScrollTarget({ kind, seq: ++scrollReqSeqRef.current });
  }, []);

  const effectiveServerPortRange =
    loadedPortRange && loadedPortRange.workspaceId === detail.id
      ? loadedPortRange.range
      : detail.workspace.portRange;

  const serverDraft = useMemo<WorkspacePageDraft>(() => {
    const policy = readWorkspaceSandboxPolicy(detail.workspace);
    return {
      name: detail.name,
      description: detail.workspace.description ?? "",
      rootPath: detail.rootPath,
      cowPolicy: detail.workspace.cowPolicy ?? "auto",
      clonePathsText: (detail.workspace.defaultClonePaths ?? []).join(", "),
      exportExcludes: [...(detail.workspace.exportExcludes ?? [])],
      repos: detail.workspace.repos.map((r) => {
        let uid = repoUidByPersistedIdRef.current.get(r.id);
        if (uid === undefined) {
          uid = uidRef.current++;
          repoUidByPersistedIdRef.current.set(r.id, uid);
        }
        return {
          uid,
          persistedId: r.id,
          id: r.id,
          path: r.path,
          defaultBranch: r.defaultBranch ?? "",
          origin: r.origin === "cloned" || r.origin === "mounted" ? r.origin : undefined,
          clonedFrom: typeof r.clonedFrom === "string" ? r.clonedFrom : undefined,
        };
      }),
      sandbox: resolveWorkspaceSandboxDraft(policy),
      userTags: [...(detail.userTags ?? [])],
      portRange: formatPortRangeDraft(effectiveServerPortRange),
    };
  }, [
    detail.id,
    detail.name,
    detail.rootPath,
    detail.userTags,
    detail.workspace,
    effectiveServerPortRange,
  ]);

  const pageDraft = usePageDraftState(serverDraft, {
    entityKey: detail.id,
    isEqual: (a, b) => sameWorkspacePageDraft(a, b, Boolean(detail.rootMissing)),
  });
  const { setDraft: setPageDraft, reset: resetPageDraft } = pageDraft;
  const latestDraftRef = useRef(pageDraft.draft);
  latestDraftRef.current = pageDraft.draft;
  const lastMissingBaselineRef = useRef<{ id: string; baseline: WorkspacePageDraft } | null>(null);
  const awaitingRecoveryPortRangeRef = useRef<string | null>(null);
  if (detail.rootMissing) {
    lastMissingBaselineRef.current = { id: detail.id, baseline: pageDraft.baseline };
    awaitingRecoveryPortRangeRef.current = null;
  } else if (lastMissingBaselineRef.current && lastMissingBaselineRef.current.id !== detail.id) {
    lastMissingBaselineRef.current = null;
    awaitingRecoveryPortRangeRef.current = null;
  }

  useEffect(() => {
    if (detail.rootMissing) return;
    const prevMissing = lastMissingBaselineRef.current;
    if (!prevMissing || prevMissing.id !== detail.id) return;
    lastMissingBaselineRef.current = null;
    const prevBase = prevMissing.baseline;
    if (detail.workspace.portRange === undefined && !(loadedPortRange && loadedPortRange.workspaceId === detail.id)) {
      awaitingRecoveryPortRangeRef.current = detail.id;
    } else {
      awaitingRecoveryPortRangeRef.current = null;
    }
    setPageDraft((prev) => ({
      ...serverDraft,
      name: prev.name !== prevBase.name ? prev.name : serverDraft.name,
      rootPath: prev.rootPath !== prevBase.rootPath ? prev.rootPath : serverDraft.rootPath,
      userTags: !sameList(prev.userTags, prevBase.userTags) ? prev.userTags : serverDraft.userTags,
    }));
  }, [detail.id, detail.rootMissing, detail.workspace.portRange, loadedPortRange, serverDraft, setPageDraft]);

  useEffect(() => {
    if (detail.rootMissing) return;
    if (awaitingRecoveryPortRangeRef.current !== detail.id) return;
    if (!loadedPortRange || loadedPortRange.workspaceId !== detail.id) return;
    awaitingRecoveryPortRangeRef.current = null;
    const nextPortRange = formatPortRangeDraft(loadedPortRange.range);
    setPageDraft((prev) =>
      samePortRangeDraft(prev.portRange, nextPortRange) ? prev : { ...prev, portRange: nextPortRange },
    );
  }, [detail.id, detail.rootMissing, loadedPortRange, setPageDraft]);

  useEffect(() => {
    setSaveError(null);
    setPortRangeError(null);
    setExcludeError(null);
  }, [pageDraft.changeToken]);

  const rootMissing = Boolean(detail.rootMissing);
  const pendingPreviewRules = useMemo(
    () => (rootMissing ? [] : parseExportExcludeBatch(pendingExcludeText)),
    [pendingExcludeText, rootMissing],
  );
  const hasInlineExcludeChange =
    editingExcludeIndex !== null &&
    editingExcludeValue.trim() !== (pageDraft.draft.exportExcludes[editingExcludeIndex] ?? "");
  const excludesPending = !rootMissing && (pendingExcludeText.trim().length > 0 || hasInlineExcludeChange);
  const basicDirty = !sameBasic(pageDraft.draft, pageDraft.baseline, rootMissing);
  const tagsDirty = !sameList(pageDraft.draft.userTags, pageDraft.baseline.userTags);
  const cowDirty = !rootMissing && (!sameCow(pageDraft.draft, pageDraft.baseline) || excludesPending);
  const excludesDirty =
    !rootMissing &&
    (!sameList(pageDraft.draft.exportExcludes, pageDraft.baseline.exportExcludes) || excludesPending);
  const reposDirty = !rootMissing && !sameRepoRows(pageDraft.draft.repos, pageDraft.baseline.repos);
  const sandboxDirty =
    !rootMissing && (!sameSandbox(pageDraft.draft.sandbox, pageDraft.baseline.sandbox) || sandboxHasPending);
  const portRangeDirty = !rootMissing && !samePortRangeDraft(pageDraft.draft.portRange, pageDraft.baseline.portRange);
  const livePortRangeError = useMemo(() => {
    if (rootMissing || !portRangeDirty) return null;
    const check = validatePortRangeDraft(pageDraft.draft.portRange.start, pageDraft.draft.portRange.end);
    return check.ok ? null : check.error;
  }, [pageDraft.draft.portRange.end, pageDraft.draft.portRange.start, portRangeDirty, rootMissing]);
  const overviewConfigDirty = basicDirty || tagsDirty || cowDirty || sandboxDirty;
  const pageConfigDirty = pageDraft.dirty || (!rootMissing && (sandboxHasPending || excludesPending));
  const anyDirty = pageConfigDirty || filesEditorDirty || servicesModalDirty;

  const formatExcludeError = useCallback((err: PendingExcludesResolutionError) => {
    if (err.issue === "max") {
      return t("library.detail.excludesErrMax", "最多支持 {max} 条导出排除规则，请先精简后再添加。", {
        max: MAX_EXPORT_EXCLUDES,
      });
    }
    if (err.issue === "empty") return t("library.detail.excludesErrEmpty", "排除规则不能为空。");
    if (err.issue === "duplicate") return t("library.detail.excludesErrDup", "该排除规则已存在。");
    if (err.issue === "absolute") {
      return t("library.detail.excludesErrAbsolute", "排除规则「{rule}」必须为工作区内的相对路径。", { rule: err.rule });
    }
    return t("library.detail.excludesErrInvalid", "排除规则「{rule}」不能指向当前目录或上级目录（. / ..）。", {
      rule: err.rule,
    });
  }, []);

  const failExcludeSave = useCallback(
    (err: PendingExcludesResolutionError) => {
      const msg = formatExcludeError(err);
      setExcludeError(msg);
      setSaveError(msg);
      toast.push({ tone: "error", text: msg });
      jumpToOverviewCard("cow");
      const focusId = err.target === "edit" ? `${idPrefix}-exclude-edit` : `${idPrefix}-excludes`;
      window.requestAnimationFrame(() => focusFormField(focusId));
    },
    [formatExcludeError, idPrefix, jumpToOverviewCard, toast],
  );

  const commitAddExcludes = useCallback(() => {
    if (!pendingExcludeText.trim()) return;
    const resolved = resolvePendingExportExcludes({
      rules: pageDraft.draft.exportExcludes,
      editingIndex: editingExcludeIndex,
      editingValue: editingExcludeValue,
      pendingBatchText: pendingExcludeText,
      max: MAX_EXPORT_EXCLUDES,
    });
    if (!resolved.ok) {
      setExcludeError(formatExcludeError(resolved.error));
      return;
    }
    setExcludeError(null);
    setPendingExcludeText("");
    setEditingExcludeIndex(null);
    setEditingExcludeValue("");
    pageDraft.patchDraft({ exportExcludes: resolved.rules });
  }, [editingExcludeIndex, editingExcludeValue, formatExcludeError, pageDraft, pendingExcludeText]);

  const commitInlineExcludeEdit = useCallback(() => {
    if (editingExcludeIndex === null) return;
    const res = replaceExportExcludeRule(pageDraft.draft.exportExcludes, editingExcludeIndex, editingExcludeValue);
    if (!res.ok) {
      setExcludeError(formatExcludeError({ target: "edit", rule: editingExcludeValue.trim(), issue: res.issue }));
      return;
    }
    setExcludeError(null);
    setEditingExcludeIndex(null);
    setEditingExcludeValue("");
    pageDraft.patchDraft({ exportExcludes: res.rules });
  }, [editingExcludeIndex, editingExcludeValue, formatExcludeError, pageDraft]);

  const handleOpenInlineExcludeEdit = useCallback(
    (nextIndex: number) => {
      const switched = switchExportExcludeInlineEdit(
        pageDraft.draft.exportExcludes,
        editingExcludeIndex,
        editingExcludeValue,
        nextIndex,
      );
      if (!switched.ok) {
        setExcludeError(formatExcludeError(switched.error));
        window.requestAnimationFrame(() => focusFormField(`${idPrefix}-exclude-edit`));
        return;
      }
      setExcludeError(null);
      if (!sameList(switched.rules, pageDraft.draft.exportExcludes)) {
        pageDraft.patchDraft({ exportExcludes: switched.rules });
      }
      setEditingExcludeIndex(switched.nextIndex);
      setEditingExcludeValue(switched.nextValue);
    },
    [editingExcludeIndex, editingExcludeValue, formatExcludeError, idPrefix, pageDraft],
  );

  const handleRemoveExclude = useCallback(
    (index: number) => {
      setExcludeError(null);
      if (editingExcludeIndex === index) {
        setEditingExcludeIndex(null);
        setEditingExcludeValue("");
      } else if (editingExcludeIndex !== null && editingExcludeIndex > index) {
        setEditingExcludeIndex(editingExcludeIndex - 1);
      }
      pageDraft.patchDraft({
        exportExcludes: pageDraft.draft.exportExcludes.filter((_, i) => i !== index),
      });
    },
    [editingExcludeIndex, pageDraft],
  );

  const handleClearExcludes = useCallback(() => {
    const cleared = clearExportExcludesState();
    setExcludeError(null);
    setPendingExcludeText(cleared.pendingExcludeText);
    setEditingExcludeIndex(cleared.editingExcludeIndex);
    setEditingExcludeValue(cleared.editingExcludeValue);
    pageDraft.patchDraft({ exportExcludes: cleared.exportExcludes });
  }, [pageDraft]);

  useEffect(() => {
    const fileBaseName = filesDirtyPath ? filesDirtyPath.split("/").pop() || filesDirtyPath : "";
    const fileLabel = fileBaseName
      ? t("library.files.dirtyLabelWithFile", "文件编辑（{name}）", { name: fileBaseName })
      : t("library.files.dirtyLabel", "文件编辑");
    const configLabel =
      (portRangeDirty || servicesModalDirty) && !overviewConfigDirty && !reposDirty
        ? t("library.dirty.services", "服务与端口配置")
        : t("library.dirty.workspaceConfig", "工作区配置");
    const label =
      filesEditorDirty && !pageConfigDirty && !servicesModalDirty
        ? fileLabel
        : filesEditorDirty && (pageConfigDirty || servicesModalDirty)
          ? t("library.dirty.configAndFile", "{config}与文件编辑（{name}）", {
              config: configLabel,
              name: fileBaseName || t("library.files.dirtyLabel", "文件编辑"),
            })
          : configLabel;
    onDirtyChange?.(anyDirty, label);
  }, [anyDirty, filesDirtyPath, filesEditorDirty, locale, overviewConfigDirty, pageConfigDirty, portRangeDirty, reposDirty, servicesModalDirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const cowOptions = useMemo<readonly PaperSelectOption[]>(
    () => [
      { value: "auto", label: t("library.cow.autoOpt", "自动零拷贝（APFS / reflink）") },
      { value: "copy", label: t("library.cow.copy", "强制标准复制") },
    ],
    [locale],
  );

  const associatedIdentities = useMemo(() => extractAssociatedIdentities(detail), [detail]);
  // Member display names aren't part of the workspace detail payload yet: show a readable count
  // instead of leaking raw memberId slugs (raw IDs stay in the title tooltip).
  const activeSessionMemberIds = [...new Set(detail.activeSessions.map((s) => s.memberId))];
  const activeMembersLabel =
    activeSessionMemberIds.length > 0
      ? t("library.detail.activeMembersCount", "{count} 个成员", { count: activeSessionMemberIds.length })
      : "";
  const dirtyCount = detail.worktrees.filter((trItem) => trItem.changes.length > 0).length;

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const list: PageSaveBarDirtySection[] = [];
    if (tagsDirty) {
      list.push({
        id: "tags",
        label: t("library.dirty.tags", "我的标签"),
        onJump: () => jumpToOverviewCard("overview"),
      });
    }
    if (reposDirty) {
      list.push({
        id: "repos",
        label: t("library.detail.reposCard", "登记 Git 仓库"),
        onJump: () => jumpToOverviewCard("repos"),
      });
    }
    if (sandboxDirty) {
      list.push({
        id: "sandbox",
        label: t("library.sandbox.shortTitle", "写边界沙箱"),
        onJump: () => jumpToOverviewCard("sandbox"),
      });
    }
    if (basicDirty) {
      list.push({
        id: "basic",
        label: t("library.detail.basicCard", "基础与根目录配置"),
        onJump: () => jumpToOverviewCard("basic"),
      });
    }
    if (cowDirty) {
      list.push({
        id: "cow",
        label: t("library.detail.cowCard", "CoW 策略与导出过滤规则"),
        onJump: () => jumpToOverviewCard("cow"),
      });
    }
    if (portRangeDirty) {
      list.push({
        id: "port-range",
        label: t("library.dirty.portRange", "工作区端口段"),
        onJump: () => setSubTab("services"),
      });
    }
    return list;
  }, [basicDirty, cowDirty, jumpToOverviewCard, locale, portRangeDirty, reposDirty, sandboxDirty, tagsDirty]);

  const rootPathIssueMessage = useMemo(() => {
    void locale;
    if (!basicDirty) return undefined;
    const trimmed = pageDraft.draft.rootPath.trim();
    if (!trimmed) {
      return t("library.detail.rootRequired", "工作区根目录不能为空，请填写或选择有效目录。");
    }
    if (trimmed !== pageDraft.baseline.rootPath.trim() && !isAbsoluteFilesystemPath(trimmed)) {
      return t("library.detail.rootMustAbsolute", "工作区根目录必须为完整绝对路径。");
    }
    return undefined;
  }, [basicDirty, locale, pageDraft.baseline.rootPath, pageDraft.draft.rootPath]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    void locale;
    const snap = pageDraft.draft;
    return buildWorkspaceDetailValidationIssues({
      idPrefix,
      pageConfigDirty,
      basicDirty,
      tagsDirty,
      reposDirty,
      portRangeDirty,
      nameIssue: basicDirty ? validateWorkspaceName(snap.name) : null,
      rootPathIssueMessage,
      userTags: snap.userTags,
      repos: snap.repos,
      livePortRangeError,
      reservedRepoIds: RESERVED_REPO_IDS,
      validateId: validateHikooIdInput,
      labels: {
        name: t("library.detail.fieldName", "工作区名称"),
        rootRebind: t("library.detail.fieldRootRebind", "工作区根目录（安全重绑）"),
        tags: t("library.dirty.tags", "我的标签"),
        repoId: t("library.detail.colRepoId", "仓库 ID"),
        repoPath: t("library.detail.colRepoPath", "仓库路径"),
        portRange: t("library.dirty.portRange", "工作区端口段"),
      },
      messages: {
        nameRequired: t("library.create.nameRequired", "请填写工作区名称。"),
        nameTooLong: t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。"),
        tagsOverLimit: t("library.ws.tagsOverLimit", "最多保存 32 个标签，请先移除多余项。"),
        tagsTooLong: t("library.ws.tagsTooLong", "存在超过 40 字的标签，请先移除后再保存。"),
        repoPathRequired: t("library.detail.repoPathRequired", "请选择原始 Git 仓库目录。"),
      },
    });
  }, [basicDirty, idPrefix, livePortRangeError, locale, pageConfigDirty, pageDraft.draft, portRangeDirty, reposDirty, rootPathIssueMessage, tagsDirty]);

  const overviewHasError = validationIssues.some((issue) => issue.tabId === "overview");
  const branchesHasError = validationIssues.some((issue) => issue.tabId === "branches");
  const servicesHasError = validationIssues.some((issue) => issue.tabId === "services");

  const rootMissingText = useMemo(
    () =>
      t(
        "library.detail.rootMissingEdit",
        "原目录不存在或无法访问（{path}），请在下方直接重绑至已迁移的新目录，或点击右上角「移除失效登记」（不删本机文件）。",
        { path: detail.rootPath },
      ),
    [detail.rootPath, locale],
  );
  const rootMissingError = useMemo(
    () => ({
      code: "FAILED_PRECONDITION",
      message: rootMissingText,
      details: { code: "LOCATION_REMOVED", path: detail.rootPath },
    }),
    [detail.rootPath, rootMissingText],
  );
  const cleanupErrorText = cleanupError ? errorText(cleanupError) : null;

  const executeUnifiedSave = async (
    payload: Record<string, unknown>,
    snap: WorkspacePageDraft,
    flags: { rootPath: boolean; repos: boolean; sandbox: boolean; portRange: boolean },
  ): Promise<boolean> => {
    if (!bridge || saving) return false;
    const workspaceId = detail.id;
    setSaving(true);
    setSaveError(null);
    onBeforeSave?.(workspaceId);
    try {
      const updated = await bridge.invoke<WorkspaceDetailData>("workspaces.update", {
        workspaceId,
        ...payload,
      });
      if (flags.portRange) {
        setLoadedPortRange({ workspaceId, range: updated.workspace.portRange });
      }
      const nextPolicy = readWorkspaceSandboxPolicy(updated.workspace);
      const committedRepos: RepoDraft[] = updated.workspace.repos.map((r, idx) => {
        const matched = snap.repos.find((row) => row.id.trim() === r.id) ?? snap.repos[idx];
        const origin: RepoDraft["origin"] = r.origin === "cloned" || r.origin === "mounted" ? r.origin : undefined;
        return {
          uid: matched?.uid ?? uidRef.current++,
          persistedId: r.id,
          id: r.id,
          path: r.path,
          defaultBranch: r.defaultBranch ?? "",
          origin,
          clonedFrom: typeof r.clonedFrom === "string" ? r.clonedFrom : undefined,
        };
      });
      const nextServer: WorkspacePageDraft = {
        name: updated.name,
        description: updated.workspace.description ?? "",
        rootPath: updated.rootPath,
        cowPolicy: updated.workspace.cowPolicy ?? "auto",
        clonePathsText: (updated.workspace.defaultClonePaths ?? []).join(", "),
        exportExcludes: [...(updated.workspace.exportExcludes ?? [])],
        repos: committedRepos,
        sandbox: nextPolicy ? resolveWorkspaceSandboxDraft(nextPolicy) : snap.sandbox,
        userTags: [...(updated.userTags ?? snap.userTags)],
        portRange: formatPortRangeDraft(
          flags.portRange ? updated.workspace.portRange : (updated.workspace.portRange ?? effectiveServerPortRange),
        ),
      };
      if (sameWorkspacePageDraft(latestDraftRef.current, snap, Boolean(updated.rootMissing))) {
        pageDraft.replace(nextServer);
      } else {
        pageDraft.commit(nextServer, workspaceId, snap);
      }
      setBasicSubmitAttempted(false);
      setReposSubmitAttempted(false);
      setPortRangeError(null);
      setPendingExcludeText("");
      setExcludeError(null);
      setEditingExcludeIndex(null);
      setEditingExcludeValue("");
      onSaved(updated);
      if (flags.rootPath || flags.repos || flags.sandbox) {
        void loadCleanupInspect(workspaceId);
      }
      return true;
    } catch (err) {
      onSaveFailed?.(workspaceId);
      const msg = errorText(err);
      setSaveError(msg);
      toast.push({
        tone: "error",
        title: t("library.detail.saveFailed", "保存工作区配置失败"),
        text: msg,
      });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAll = async (): Promise<boolean> => {
    if (!bridge || saving) return false;
    if (!pageConfigDirty) return true;
    const snap = pageDraft.draft;
    const base = pageDraft.baseline;

    setSaveError(null);
    setPortRangeError(null);

    const nameIssue = basicDirty ? validateWorkspaceName(snap.name) : null;
    if (nameIssue === "empty" || nameIssue === "too_long") {
      setBasicSubmitAttempted(true);
      const msg =
        nameIssue === "too_long"
          ? t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。")
          : t("library.create.nameRequired", "请填写工作区名称。");
      setSaveError(msg);
      toast.push({ tone: "error", text: msg });
      jumpToOverviewCard("basic");
      window.requestAnimationFrame(() => focusFormField(`${idPrefix}-name`));
      return false;
    }

    if (tagsDirty) {
      if (snap.userTags.length > 32) {
        const msg = t("library.ws.tagsOverLimit", "最多保存 32 个标签，请先移除多余项。");
        setSaveError(msg);
        toast.push({ tone: "error", text: msg });
        jumpToOverviewCard("overview");
        return false;
      }
      if (snap.userTags.some((tag) => tag.length > 40)) {
        const msg = t("library.ws.tagsTooLong", "存在超过 40 字的标签，请先移除后再保存。");
        setSaveError(msg);
        toast.push({ tone: "error", text: msg });
        jumpToOverviewCard("overview");
        return false;
      }
    }

    let normalizedRepos: Array<{ id: string; path: string; defaultBranch?: string }> | undefined;
    if (reposDirty) {
      setReposSubmitAttempted(true);
      const seenIds = new Set<string>();
      for (const row of snap.repos) {
        const isLegacySelf = row.persistedId !== undefined && row.id.trim() === row.persistedId;
        const reservedForRow = isLegacySelf ? undefined : RESERVED_REPO_IDS;
        const idCheck = validateHikooIdInput(row.id, {
          required: true,
          existingIds: seenIds,
          reservedIds: reservedForRow,
        });
        if (!idCheck.valid) {
          setSaveError(idCheck.message);
          toast.push({ tone: "error", text: idCheck.message });
          jumpToOverviewCard("repos");
          window.requestAnimationFrame(() => focusFormField(`${idPrefix}-repo-id-${row.uid}`));
          return false;
        }
        seenIds.add(row.id.trim());
        if (!row.path.trim()) {
          const msg = t("library.detail.repoPathRequired", "请选择原始 Git 仓库目录。");
          setSaveError(msg);
          toast.push({ tone: "error", text: msg });
          jumpToOverviewCard("repos");
          window.requestAnimationFrame(() => focusFormField(`${idPrefix}-repo-path-${row.uid}`));
          return false;
        }
      }
      normalizedRepos = snap.repos.map((row) => ({
        id: row.id.trim(),
        path: row.path.trim(),
        ...(row.defaultBranch.trim() ? { defaultBranch: row.defaultBranch.trim() } : {}),
      }));
    }

    let validatedPortRange: WorkspacePortRange | null | undefined;
    if (portRangeDirty) {
      const checked = validatePortRangeDraft(snap.portRange.start, snap.portRange.end);
      if (!checked.ok) {
        setPortRangeError(checked.error);
        setSaveError(checked.error);
        toast.push({ tone: "error", text: checked.error });
        setSubTab("services");
        return false;
      }
      validatedPortRange = checked.value;
    }

    const flushedSandbox = !rootMissing ? sandboxFlushRef.current?.() : undefined;
    if (flushedSandbox && !flushedSandbox.ok) {
      const msg =
        flushedSandbox.error ??
        t("library.sandbox.errInvalidPath", "请输入有效的绝对目录路径（例如 /path/to/cache）。");
      setSaveError(msg);
      toast.push({ tone: "error", text: msg });
      jumpToOverviewCard("sandbox");
      if (flushedSandbox.focusFieldId) {
        const focusId = flushedSandbox.focusFieldId;
        window.requestAnimationFrame(() => focusFormField(focusId));
      }
      return false;
    }
    let effectiveSnap: WorkspacePageDraft = flushedSandbox
      ? { ...snap, sandbox: flushedSandbox.sandbox }
      : snap;
    if (!rootMissing && (editingExcludeIndex !== null || pendingExcludeText.trim())) {
      const resolved = resolvePendingExportExcludes({
        rules: effectiveSnap.exportExcludes,
        editingIndex: editingExcludeIndex,
        editingValue: editingExcludeValue,
        pendingBatchText: pendingExcludeText,
        max: MAX_EXPORT_EXCLUDES,
      });
      if (!resolved.ok) {
        failExcludeSave(resolved.error);
        return false;
      }
      setPendingExcludeText("");
      setEditingExcludeIndex(null);
      setEditingExcludeValue("");
      setExcludeError(null);
      if (!sameList(resolved.rules, effectiveSnap.exportExcludes)) {
        pageDraft.patchDraft({ exportExcludes: resolved.rules });
        effectiveSnap = { ...effectiveSnap, exportExcludes: resolved.rules };
      }
    }
    const effectiveSandboxDirty = !rootMissing && !sameSandbox(effectiveSnap.sandbox, base.sandbox);

    const payload: Record<string, unknown> = {};
    let rootPathChanged = false;
    if (basicDirty) {
      if (effectiveSnap.name.trim() !== base.name.trim()) payload.name = effectiveSnap.name.trim();
      if (effectiveSnap.rootPath.trim() && effectiveSnap.rootPath.trim() !== base.rootPath.trim()) {
        payload.rootPath = effectiveSnap.rootPath.trim();
        rootPathChanged = true;
      }
      if (!rootMissing && effectiveSnap.description.trim() !== base.description.trim()) {
        payload.description = effectiveSnap.description.trim();
      }
    }
    if (tagsDirty) {
      payload.userTags = [...effectiveSnap.userTags];
    }
    if (normalizedRepos !== undefined) {
      payload.repos = normalizedRepos;
    }
    if (effectiveSandboxDirty) {
      payload.sandbox = {
        fileScope: effectiveSnap.sandbox.fileScope,
        extraWritePaths:
          effectiveSnap.sandbox.fileScope === "workspace-plus"
            ? [...effectiveSnap.sandbox.extraWritePaths]
            : [],
        localPortMode: effectiveSnap.sandbox.localPortMode,
        allowedLocalPorts: [...effectiveSnap.sandbox.allowedLocalPorts],
        egressMode: effectiveSnap.sandbox.egressMode,
        allowedDomains: [...effectiveSnap.sandbox.allowedDomains],
      };
    }
    if (cowDirty) {
      if (effectiveSnap.cowPolicy !== base.cowPolicy) payload.cowPolicy = effectiveSnap.cowPolicy;
      const nextClonePaths = parsePathList(effectiveSnap.clonePathsText);
      if (JSON.stringify(nextClonePaths) !== JSON.stringify(parsePathList(base.clonePathsText))) {
        payload.defaultClonePaths = nextClonePaths;
      }
      if (!sameList(effectiveSnap.exportExcludes, base.exportExcludes)) {
        payload.exportExcludes = [...effectiveSnap.exportExcludes];
      }
    }
    if (portRangeDirty) {
      payload.portRange =
        validatedPortRange && effectiveServerPortRange
          ? { ...effectiveServerPortRange, ...validatedPortRange }
          : validatedPortRange;
    }

    if (Object.keys(payload).length === 0) return true;

    const flags = {
      rootPath: rootPathChanged,
      repos: reposDirty,
      sandbox: effectiveSandboxDirty,
      portRange: portRangeDirty,
    };

    if (effectiveSandboxDirty) {
      const wideningToFullMachine =
        base.sandbox.fileScope !== "full-machine" && effectiveSnap.sandbox.fileScope === "full-machine";
      const wideningToAllLocal =
        base.sandbox.localPortMode !== "all-local" && effectiveSnap.sandbox.localPortMode === "all-local";
      const addedExtraCount =
        effectiveSnap.sandbox.fileScope === "workspace-plus"
          ? effectiveSnap.sandbox.extraWritePaths.filter((p) => !base.sandbox.extraWritePaths.includes(p)).length
          : 0;
      const addedPortCount =
        effectiveSnap.sandbox.localPortMode === "restricted"
          ? effectiveSnap.sandbox.allowedLocalPorts.filter((p) => !base.sandbox.allowedLocalPorts.includes(p)).length
          : 0;
      if (wideningToFullMachine || wideningToAllLocal || addedExtraCount > 0 || addedPortCount > 0) {
        const parts: string[] = [];
        if (wideningToFullMachine) {
          parts.push(t("library.sandbox.relaxPartFullMachine", "放开整机文件访问"));
        }
        if (wideningToAllLocal) {
          parts.push(t("library.sandbox.relaxPartAllLocal", "放开全部本机端口"));
        }
        if (addedExtraCount > 0) {
          parts.push(t("library.sandbox.relaxPartExtraPaths", "新增 {count} 个额外写目录", { count: addedExtraCount }));
        }
        if (addedPortCount > 0) {
          parts.push(t("library.sandbox.relaxPartPorts", "新增 {count} 个本机端口白名单", { count: addedPortCount }));
        }
        const relaxDialogText = t(
          "library.sandbox.relaxUnifiedText",
          "即将{actions}，之后新启动或重绑的会话将按新边界生效（密钥库仍受底线保护）。确认保存吗？",
          { actions: parts.join("、") },
        );
        setPendingRelaxConfirm({ text: relaxDialogText, payload, snap: effectiveSnap, flags });
        return false;
      }
    }

    return await executeUnifiedSave(payload, effectiveSnap, flags);
  };

  const handleResetAll = useCallback(() => {
    setSaveError(null);
    setPortRangeError(null);
    setBasicSubmitAttempted(false);
    setReposSubmitAttempted(false);
    setSandboxResetSeq((n) => n + 1);
    setSandboxHasPending(false);
    setPendingExcludeText("");
    setExcludeError(null);
    setEditingExcludeIndex(null);
    setEditingExcludeValue("");
    resetPageDraft();
  }, [resetPageDraft]);

  const handleRefreshAll = useCallback(() => {
    onRefresh();
    if (!detail.rootMissing) {
      if (inspectLoadedWsRef.current === detail.id || needsCleanupInspect) {
        void loadCleanupInspect(detail.id);
      } else {
        inspectLoadedWsRef.current = null;
      }
    }
  }, [detail.id, detail.rootMissing, loadCleanupInspect, needsCleanupInspect, onRefresh]);

  const handleGoRebindRoot = useCallback(() => {
    setAdvConfigOpen(true);
    jumpToOverviewCard("sandbox");
  }, [jumpToOverviewCard]);

  const handleQuickAddRepo = useCallback(() => {
    if (detail.rootMissing) {
      jumpToOverviewCard("basic");
      return;
    }
    jumpToOverviewCard("repos");
    window.requestAnimationFrame(() => {
      reposCardRef.current?.querySelector<HTMLButtonElement>('[data-action="add-workspace-repo"]')?.focus();
    });
  }, [detail.rootMissing, jumpToOverviewCard]);

  const reclaimableBytes = cleanupInspect?.hikooManagedReclaimBytes ?? 0;
  const showOverviewCleanupBadge = Boolean(
    cleanupInspect?.groupCompleted && reclaimableBytes > 0,
  );

  const subtitleParts = [
    detail.rootPath,
    ...(detail.archived ? [t("library.ws.archivedBadge", "已归档")] : []),
    detail.group ? detail.group.name : t("library.filter.plain", "纯工作区"),
    t("library.ws.reposCount", "{count} 仓", { count: detail.workspace.repos.length }),
    cowPolicyLabel(detail.workspace.cowPolicy),
  ];

  const historianSummary = (() => {
    const eff = detail.historianEffective;
    const cfg = eff?.config ?? detail.workspace.historian;
    const actor = cfg?.overrideName || cfg?.identityId || cfg?.harnessId || "";
    const statusLabel = eff
      ? eff.mode === "disabled"
        ? t("library.ws.historianDisabled", "已关闭（工作区覆写）")
        : eff.config.enabled
          ? eff.mode === "inherit"
            ? t("library.ws.historianInheritOn", "继承全局 · 已开启")
            : t("library.ws.historianOverrideOn", "已开启（工作区覆写）")
          : eff.mode === "inherit"
            ? t("library.ws.historianInheritOff", "未开启（继承全局）")
            : t("library.ws.historianOverrideOff", "未开启（工作区覆写）")
      : cfg?.enabled
        ? t("library.ws.historianOn", "知识库已开启")
        : t("library.detail.unset", "未设置");
    return cfg?.enabled && actor ? `${statusLabel} · ${actor}` : statusLabel;
  })();

  const handleGuardedUnregister = useCallback(
    (workspace: { id: string; name: string; rootMissing?: boolean; relayThreadCount?: number }) => {
      if (!workspace.rootMissing && detail.group) return;
      const decision = planUnregisterWithEditorGuard({
        fileDirty: filesEditorDirty,
        configDirty: pageConfigDirty,
        dirtyFilePath: filesDirtyPath,
        rootMissing: Boolean(workspace.rootMissing || detail.rootMissing),
      });
      if (decision.action === "proceed") {
        onUnregister(workspace);
        return;
      }
      setPendingUnregisterGuard({
        mode: "unregister",
        workspace,
        kind: decision.kind,
        fileName: decision.fileName,
        canSave: decision.canSave,
      });
    },
    [detail.group, detail.rootMissing, filesDirtyPath, filesEditorDirty, onUnregister, pageConfigDirty],
  );

  const handleGuardArchiveCleanup = useCallback(
    (onProceed: () => void, onPreparePreserveChecked: (preserve: boolean) => void) => {
      const decision = planArchiveCleanupWithEditorGuard({
        includesChatArchive: true,
        fileDirty: filesEditorDirty,
        configDirty: pageConfigDirty,
        dirtyFilePath: filesDirtyPath,
        rootMissing: Boolean(detail.rootMissing),
      });
      if (decision.action === "proceed") {
        onProceed();
        return;
      }
      setPendingUnregisterGuard({
        mode: "archive-cleanup",
        kind: decision.kind,
        fileName: decision.fileName,
        canSave: decision.canSave,
        onProceed,
        onPreparePreserveChecked,
      });
    },
    [detail.rootMissing, filesDirtyPath, filesEditorDirty, pageConfigDirty],
  );

  const panelClass = `spc-panel library-detail-cards${justCreated ? " spc-unlock-enter" : ""}`;
  const workspaceMoreItems: ActionMenuItem[] = [
    {
      id: "unregister",
      label: t("library.action.unregisterOnly", "仅取消登记…"),
      icon: (
        <svg className="icon" aria-hidden="true">
          <use href="#i-trash" />
        </svg>
      ),
      danger: true,
      disabled: Boolean(detail.group),
      description: detail.group
        ? t(
            "library.cleanup.unregisterBoundHint",
            "当前工作区绑定了项目组，请先在项目组中解绑后再取消登记。",
          )
        : undefined,
      onSelect: () => {
        if (detail.group) return;
        handleGuardedUnregister({ id: detail.id, name: detail.name, rootMissing: false });
      },
    },
  ];

  return (
    <div className="sp-inspector library-workspace-detail" key={detail.id}>
      <DetailBar
        leading={
          <span
            className={`library-leading-badge ${detail.rootMissing ? "library-leading-badge--danger" : "library-leading-badge--workspace"}`}
            aria-hidden="true"
          >
            <svg className="icon"><use href="#i-folder" /></svg>
          </span>
        }
        title={detail.name}
        subtitle={subtitleParts.join(" · ")}
        onBack={onBack}
        actions={
          <>
            {detail.rootMissing ? (
              <Button
                size="small"
                variant="danger"
                onClick={() => handleGuardedUnregister({ id: detail.id, name: detail.name, rootMissing: true })}
              >
                {t("library.action.removeInvalid", "移除失效登记")}
              </Button>
            ) : (
              <>
                {!detail.archived && detail.workspace.repos.length === 0 && (
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={saving}
                    data-action="quick-link-repo"
                    onClick={handleQuickAddRepo}
                  >
                    {t("library.action.linkRepo", "+ 关联代码仓")}
                  </Button>
                )}
                {onToggleArchive && (
                  <Button
                    size="small"
                    variant={detail.archived ? "primary" : "quiet"}
                    busy={archiving}
                    disabled={saving}
                    data-action="toggle-archive-workspace"
                    onClick={() =>
                      void onToggleArchive({
                        id: detail.id,
                        name: detail.name,
                        archived: Boolean(detail.archived),
                        hasGroup: Boolean(detail.group),
                      })
                    }
                  >
                    {detail.archived
                      ? t("library.action.unarchiveWorkspace", "取消归档")
                      : t("library.action.archiveWorkspace", "归档工作区")}
                  </Button>
                )}
                <Button
                  size="small"
                  variant={detail.archived ? "quiet" : "primary"}
                  data-action="launch-workspace"
                  onClick={() => onLaunchWorkspace(detail.id, detail.name, detail.rootPath)}
                >
                  {t("library.action.launchIdentity", "启动身份…")}
                </Button>
                <ActionMenu
                  ariaLabel={t("library.action.moreWorkspaceActions", "更多工作区操作")}
                  items={workspaceMoreItems}
                />
              </>
            )}
          </>
        }
      />

      <ConfigSubTabs<WorkspaceSubTabId>
        idPrefix={`${idPrefix}-sub`}
        ariaLabel={t("library.subtab.aria", "工作区详情分区")}
        value={subTab}
        onChange={setSubTab}
        items={[
          {
            id: "files",
            label: t("library.subtab.files", "文件"),
            dirty: filesEditorDirty,
          },
          { id: "history", label: t("library.subtab.history", "历史会话") },
          {
            id: "branches",
            label: t("library.subtab.branches", "分支与仓库"),
            dirty: reposDirty,
            badge: branchesHasError
              ? "!"
              : detail.worktrees.length > 0
                ? detail.worktrees.length
                : undefined,
            badgeTone: branchesHasError ? "error" : undefined,
          },
          {
            id: "services",
            label: t("library.subtab.services", "服务与端口"),
            dirty: portRangeDirty || servicesModalDirty,
            badge: servicesHasError
              ? "!"
              : servicesSummary && servicesSummary.runningCount > 0
                ? servicesSummary.runningCount
                : servicesSummary && servicesSummary.errorCount > 0
                  ? servicesSummary.errorCount
                  : undefined,
            badgeTone: servicesHasError
              ? "error"
              : servicesSummary && servicesSummary.runningCount === 0 && servicesSummary.errorCount > 0
                ? "error"
                : "default",
          },
          {
            id: "overview",
            label: t("library.subtab.overview", "概览与清理"),
            dirty: overviewConfigDirty,
            badge: overviewHasError
              ? "!"
              : showOverviewCleanupBadge
                ? formatByteSize(reclaimableBytes)
                : undefined,
            badgeTone: overviewHasError ? "error" : showOverviewCleanupBadge ? "warn" : undefined,
          },
        ]}
      />

      <div className={panelClass}>
        {detail.rootMissing && subTab !== "files" && (
          <ActionableErrorNotice
            error={rootMissingError}
            title={t("library.detail.rootMissingTitle", "工作区根目录异常")}
            overrides={{ ...libraryErrorOverrides(), LOCATION_REMOVED: rootMissingText }}
            onPickDirectory={handleGoRebindRoot}
          />
        )}
        {detail.activeSessions.length > 0 && subTab !== "files" && (
          <div title={activeSessionMemberIds.join(", ")}>
            <Notice
              tone="info"
              title={t("library.detail.activeSessionsTitle", "当前有 {count} 个运行中的成员会话", {
                count: detail.activeSessions.length,
              })}
              text={t("library.detail.activeSessionsText", "活动成员：{members}。重绑根目录或清理工作区前需先停止相关会话。", {
                members: activeMembersLabel,
              })}
            />
          </div>
        )}

        <ConfigSubTabPanel id="files" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <WorkspaceFilesPane
            active={subTab === "files"}
            detail={detail}
            focusDocsSeq={focusDocsSeq}
            refreshSignal={filesRefreshSeq}
            onDirtyChange={(dirty, filePath) => {
              setFilesEditorDirty(dirty);
              setFilesDirtyPath(dirty ? (filePath ?? null) : null);
            }}
            saveEditorRef={filesSaveRef}
            onGoRebindRoot={handleGoRebindRoot}
            onUnregister={handleGuardedUnregister}
            onWorkspaceChanged={handleRefreshAll}
            onRefreshEntries={onRefresh}
            onStatus={onStatus}
          />
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="overview" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          {(() => {
            const rootPathDirty = pageDraft.draft.rootPath.trim() !== pageDraft.baseline.rootPath.trim();
            const nameOrDescDirty =
              pageDraft.draft.name.trim() !== pageDraft.baseline.name.trim() ||
              (!detail.rootMissing && pageDraft.draft.description.trim() !== pageDraft.baseline.description.trim());
            const advConfigDirty = rootPathDirty || sandboxDirty || cowDirty;
            const advConfigHasError = Boolean(detail.rootMissing || rootPathIssueMessage);
            const unprotectedSeatCount = (cleanupInspect?.sandbox?.seatCoverage ?? []).filter(
              (seat) => !seat.writeBoundaryProtected,
            ).length;
            const advConfigSummary: AdvancedSummaryItem[] = [
              ...(detail.rootMissing
                ? [{ key: "missing", label: t("library.adv.sum.rootMissing", "需重绑"), tone: "warn" as const }]
                : []),
              ...(!detail.rootMissing && pageDraft.draft.sandbox.fileScope === "full-machine"
                ? [{ key: "sandboxFull", label: t("library.adv.sum.sandboxFull", "整机文件"), tone: "warn" as const }]
                : !detail.rootMissing && unprotectedSeatCount > 0
                  ? [
                      {
                        key: "sandboxUnprotected",
                        label: t("library.adv.sum.sandboxUnprotected", "{count} 位未受写边界保护", {
                          count: unprotectedSeatCount,
                        }),
                        tone: "warn" as const,
                      },
                    ]
                  : []),
              ...(!detail.rootMissing &&
              pageDraft.draft.sandbox.fileScope === "workspace-plus" &&
              pageDraft.draft.sandbox.extraWritePaths.length > 0
                ? [{ key: "extraPaths", label: t("library.adv.sum.extraPaths", "目录 +{count}", { count: pageDraft.draft.sandbox.extraWritePaths.length }) }]
                : []),
              ...(!detail.rootMissing && pageDraft.draft.sandbox.localPortMode === "all-local"
                ? [{ key: "allLocalPorts", label: t("library.adv.sum.allLocalPorts", "全本机端口"), tone: "warn" as const }]
                : []),
              ...(!detail.rootMissing && pageDraft.draft.sandbox.egressMode === "offline"
                ? [{ key: "egressOffline", label: t("library.adv.sum.egressOffline", "断外网") }]
                : !detail.rootMissing && pageDraft.draft.sandbox.egressMode === "proxy-only"
                  ? [{ key: "egressProxyOnly", label: t("library.adv.sum.egressProxyOnly", "仅代理") }]
                  : []),
              ...(!detail.rootMissing && pageDraft.draft.cowPolicy === "copy"
                ? [{ key: "cowCopy", label: t("library.adv.sum.cowCopy", "标准复制") }]
                : []),
              ...(!detail.rootMissing && parsePathList(pageDraft.draft.clonePathsText).length > 0
                ? [
                    {
                      key: "clonePaths",
                      label: t("library.adv.sum.clonePaths", "缓存 {count}", {
                        count: parsePathList(pageDraft.draft.clonePathsText).length,
                      }),
                    },
                  ]
                : []),
              ...(!detail.rootMissing && pageDraft.draft.exportExcludes.length > 0
                ? [{ key: "excludes", label: t("library.adv.sum.excludes", "过滤 {count}项", { count: pageDraft.draft.exportExcludes.length }) }]
                : []),
            ];
            const advMetaSummary: AdvancedSummaryItem[] = [
              ...(pageDraft.draft.userTags.length > 0
                ? [{ key: "tags", label: t("library.adv.sum.tags", "标签 {count}", { count: pageDraft.draft.userTags.length }) }]
                : []),
              ...(detail.group ? [{ key: "group", label: t("library.adv.sum.boundGroup", "已绑组") }] : []),
              ...(associatedIdentities.length > 0
                ? [{ key: "assoc", label: t("library.adv.sum.assoc", "身份 {count}", { count: associatedIdentities.length }) }]
                : []),
            ];
            const advMetaHasError = validationIssues.some((issue) => issue.fieldId === `${idPrefix}-tags`);

            return (
              <>
                <div ref={basicCardRef}>
                  <ConfigSectionCard
                    dirty={nameOrDescDirty}
                    tone={detail.rootMissing ? "danger" : "default"}
                    title={t("library.detail.basicCardShort", "基本信息")}
                  >
                    <div className="library-config-form">
                      <div className="sp-form-row">
                        <Field
                          label={t("library.detail.fieldName", "工作区名称")}
                          htmlFor={`${idPrefix}-name`}
                          fieldId={`${idPrefix}-name`}
                          required
                          reserveMessageSlot
                          error={
                            validateWorkspaceName(pageDraft.draft.name) === "too_long"
                              ? t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。")
                              : basicSubmitAttempted && !pageDraft.draft.name.trim()
                                ? t("library.create.nameRequired", "请填写工作区名称。")
                                : undefined
                          }
                        >
                          <input
                            id={`${idPrefix}-name`}
                            className="sp-input"
                            value={pageDraft.draft.name}
                            required
                            aria-invalid={
                              validateWorkspaceName(pageDraft.draft.name) === "too_long" ||
                              (basicSubmitAttempted && !pageDraft.draft.name.trim())
                                ? "true"
                                : undefined
                            }
                            onChange={(e) => pageDraft.patchDraft({ name: e.target.value })}
                          />
                        </Field>
                        {!detail.rootMissing && (
                          <Field label={t("library.detail.fieldDescShort", "工作区简介")} htmlFor={`${idPrefix}-desc`} reserveMessageSlot>
                            <input
                              id={`${idPrefix}-desc`}
                              className="sp-input"
                              value={pageDraft.draft.description}
                              maxLength={500}
                              placeholder={t("library.detail.fieldDescPh", "简要说明该工作区用途")}
                              onChange={(e) => pageDraft.patchDraft({ description: e.target.value })}
                            />
                          </Field>
                        )}
                      </div>
                    </div>
                  </ConfigSectionCard>
                </div>

                <div ref={cleanupCardRef}>
                  <WorkspaceCleanupPanel
                    detail={detail}
                    inspect={cleanupInspect}
                    loading={cleanupLoading}
                    error={cleanupError}
                    onRefreshInspect={() => {
                      onRefresh();
                      void loadCleanupInspect(detail.id);
                    }}
                    onAfterCleanup={handleRefreshAll}
                    onBeforeArchiveCleanup={onBeforeArchiveCleanup}
                    onArchiveCleanupAborted={onArchiveCleanupAborted}
                    onGuardArchiveCleanup={handleGuardArchiveCleanup}
                    onCleaned={onCleaned}
                    onUnregister={handleGuardedUnregister}
                    onStatus={onStatus}
                  />
                </div>

                <div ref={sandboxCardRef}>
                  <AdvancedSection
                    id={`ws-detail-adv-policy-${detail.id}`}
                    title={t("library.adv.rootSandboxCow", "根目录重绑、写边界沙箱、导出与零拷贝")}
                    summaryItems={advConfigSummary}
                    dirty={advConfigDirty}
                    open={advConfigOpen}
                    onOpenChange={setAdvConfigOpen}
                    hasError={advConfigHasError}
                  >
                    <div className="library-config-form">
                      <Field
                        label={t("library.detail.fieldRootRebind", "工作区根目录（安全重绑）")}
                        helpTip={
                          <HelpTip
                            fieldLabel={t("library.detail.fieldRootRebind", "工作区根目录（安全重绑）")}
                            content={t(
                              "library.detail.fieldRootRebindHint",
                              "仅重绑已迁移且包含匹配 .hikoo/workspace.json 的目录，不搬移本机文件；有活动会话时不可修改。",
                            )}
                          />
                        }
                        htmlFor={`${idPrefix}-root-path`}
                        fieldId={`${idPrefix}-root-path`}
                        error={rootPathIssueMessage}
                        reserveMessageSlot
                      >
                        <DirectoryPickerField
                          id={`${idPrefix}-root-path`}
                          value={pageDraft.draft.rootPath}
                          title={t("library.create.rootTitle", "选择工作区根目录")}
                          placeholder={t("library.create.rootPh", "请选择存放工作区资料与工作树的本地目录")}
                          chooseLabel={t("library.action.chooseDir", "选择目录…")}
                          disabled={detail.activeSessions.length > 0}
                          onChange={(rootPath) => pageDraft.patchDraft({ rootPath })}
                        />
                      </Field>
                      {detail.rootMissing && (
                        <Notice
                          tone="info"
                          text={t(
                            "library.detail.rebindInfo",
                            "完成根目录重绑并保存后，将自动载入原工作区的仓库列表与 CoW / 导出配置，不会清空原有配置。",
                          )}
                        />
                      )}

                      <WorkspaceSandboxCard
                        detail={detail}
                        embedded
                        sandboxInspect={cleanupInspect?.sandbox}
                        inspectLoading={cleanupLoading}
                        inspectError={cleanupErrorText}
                        draft={pageDraft.draft.sandbox}
                        dirty={sandboxDirty}
                        resetSignal={sandboxResetSeq}
                        onPatchDraft={(patch) =>
                          pageDraft.setDraft((prev) => ({ ...prev, sandbox: { ...prev.sandbox, ...patch } }))
                        }
                        onPendingChange={setSandboxHasPending}
                        flushPendingRef={sandboxFlushRef}
                        onRetryInspect={() => void loadCleanupInspect(detail.id)}
                      />

                      {!detail.rootMissing && (
                        <div ref={cowCardRef} className="library-embedded-section">
                          <div className="library-config-form">
                            <Field label={t("library.detail.fieldCow", "零拷贝策略")} htmlFor={`${idPrefix}-cow`}>
                              <PaperSelect
                                label={t("library.detail.propCow", "零拷贝策略")}
                                hideLabel
                                options={cowOptions}
                                values={[pageDraft.draft.cowPolicy]}
                                allowEmpty={false}
                                onChange={(vals) => pageDraft.patchDraft({ cowPolicy: (vals[0] as WorkspaceCowPolicy) || "auto" })}
                              />
                            </Field>
                            <Field
                              label={t("library.detail.fieldCloneShort", "默认同步缓存目录")}
                              helpTip={
                                <HelpTip
                                  fieldLabel={t("library.detail.fieldCloneShort", "默认同步缓存目录")}
                                  content={t("library.detail.fieldCloneHint", "逗号分隔相对路径（如 node_modules, .venv），新建分支副本时将自动预填。")}
                                />
                              }
                              htmlFor={`${idPrefix}-clone`}
                            >
                              <input
                                id={`${idPrefix}-clone`}
                                className="sp-input sp-input--mono"
                                value={pageDraft.draft.clonePathsText}
                                placeholder="node_modules, .venv"
                                onChange={(e) => pageDraft.patchDraft({ clonePathsText: e.target.value })}
                              />
                            </Field>
                            <Field
                              label={
                                <span className="library-sandbox-extra-label">
                                  <span>{t("library.detail.fieldExcludesShort", "导出排除规则")}</span>
                                  <span className="library-sandbox-extra-count sp-mono">
                                    {pageDraft.draft.exportExcludes.length} / {MAX_EXPORT_EXCLUDES}
                                  </span>
                                </span>
                              }
                              helpTip={
                                <HelpTip
                                  fieldLabel={t("library.detail.fieldExcludesShort", "导出排除规则")}
                                  content={t(
                                    "library.detail.fieldExcludesHint",
                                    "支持中/英文逗号或换行批量输入（如 node_modules, dist，*.log）；点击已有规则可独立编辑并按字面保留逗号；敏感凭据与外部软链始终自动排除。",
                                  )}
                                />
                              }
                              htmlFor={`${idPrefix}-excludes`}
                              error={excludeError ?? undefined}
                            >
                              <div className="library-excludes-editor" data-excludes-editor="">
                                {pageDraft.draft.exportExcludes.length === 0 ? (
                                  <p className="sp-meta" style={{ margin: 0 }}>
                                    {t("library.detail.excludesEmpty", "尚未配置自定义排除规则。")}
                                  </p>
                                ) : (
                                  <div className="library-exclude-chips" role="list">
                                    {pageDraft.draft.exportExcludes.map((rule, idx) =>
                                      editingExcludeIndex === idx ? (
                                        <div key={`edit-${idx}`} role="listitem" className="library-exclude-inline-edit">
                                          <input
                                            id={`${idPrefix}-exclude-edit`}
                                            className="sp-input sp-input--mono"
                                            aria-label={t(
                                              "library.detail.excludesEditInputAria",
                                              "编辑单条排除规则（逗号按字面保留）",
                                            )}
                                            value={editingExcludeValue}
                                            onChange={(e) => {
                                              setEditingExcludeValue(e.target.value);
                                              if (excludeError) setExcludeError(null);
                                            }}
                                            onKeyDown={(e) => {
                                              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                                e.preventDefault();
                                                commitInlineExcludeEdit();
                                              } else if (e.key === "Escape") {
                                                e.preventDefault();
                                                setEditingExcludeIndex(null);
                                                setEditingExcludeValue("");
                                                setExcludeError(null);
                                              }
                                            }}
                                          />
                                          <Button size="small" onClick={commitInlineExcludeEdit}>
                                            {t("library.detail.excludesSaveItem", "确定")}
                                          </Button>
                                          <Button
                                            size="small"
                                            variant="quiet"
                                            onClick={() => {
                                              setEditingExcludeIndex(null);
                                              setEditingExcludeValue("");
                                              setExcludeError(null);
                                            }}
                                          >
                                            {t("library.detail.excludesCancelItem", "取消")}
                                          </Button>
                                        </div>
                                      ) : (
                                        <span key={`${idx}:${rule}`} role="listitem" className="library-exclude-chip">
                                          <button
                                            type="button"
                                            className="library-exclude-chip-btn"
                                            title={rule}
                                            aria-label={t("library.detail.excludesEditAria", "编辑排除规则 {rule}", { rule })}
                                            onClick={() => handleOpenInlineExcludeEdit(idx)}
                                          >
                                            {rule}
                                          </button>
                                          <button
                                            type="button"
                                            className="library-sandbox-chip-remove"
                                            aria-label={t("library.detail.excludesRemoveAria", "移除排除规则 {rule}", { rule })}
                                            onClick={() => handleRemoveExclude(idx)}
                                          >
                                            ×
                                          </button>
                                        </span>
                                      ),
                                    )}
                                  </div>
                                )}

                                <textarea
                                  id={`${idPrefix}-excludes`}
                                  rows={2}
                                  className="sp-textarea sp-input--mono library-exclude-input"
                                  value={pendingExcludeText}
                                  disabled={pageDraft.draft.exportExcludes.length >= MAX_EXPORT_EXCLUDES}
                                  aria-invalid={excludeError ? "true" : undefined}
                                  placeholder="node_modules, dist, *.log"
                                  onChange={(e) => {
                                    setPendingExcludeText(e.target.value);
                                    if (excludeError) setExcludeError(null);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && pendingExcludeText.trim()) {
                                      e.preventDefault();
                                      commitAddExcludes();
                                    }
                                  }}
                                />

                                <div className="library-exclude-actions">
                                  <Button
                                    size="small"
                                    disabled={
                                      !pendingExcludeText.trim() ||
                                      pageDraft.draft.exportExcludes.length >= MAX_EXPORT_EXCLUDES
                                    }
                                    onClick={commitAddExcludes}
                                  >
                                    {t("library.detail.excludesAddBtn", "添加规则")}
                                  </Button>
                                  {pageDraft.draft.exportExcludes.length > 0 && (
                                    <Button size="small" variant="quiet" onClick={handleClearExcludes}>
                                      {t("library.detail.excludesClearAll", "清空全部")}
                                    </Button>
                                  )}
                                </div>

                                {pendingPreviewRules.length > 0 && (
                                  <div className="library-exclude-preview" data-excludes-preview="">
                                    <span className="library-exclude-preview-label">
                                      {t("library.detail.excludesPreviewLabel", "即将生效（{count} 条）", {
                                        count: pendingPreviewRules.length,
                                      })}
                                    </span>
                                    {pendingPreviewRules.map((rule) => (
                                      <span className="library-entry-chip" key={rule}>
                                        {rule}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </Field>
                          </div>
                        </div>
                      )}

                      <div ref={exportCardRef}>
                        <WorkspaceExportCard
                          detail={detail}
                          excludesDirty={excludesDirty}
                          onEditExcludes={() => {
                            setAdvConfigOpen(true);
                            window.requestAnimationFrame(() => {
                              cowCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
                            });
                          }}
                          onRefreshEntries={onRefresh}
                          onExported={onExported}
                        />
                      </div>
                    </div>
                  </AdvancedSection>
                </div>

                <div ref={overviewCardRef}>
                  <AdvancedSection
                    id={`ws-detail-adv-meta-${detail.id}`}
                    title={t("library.adv.overviewTagsAssoc", "工作区元信息、标签与关联身份")}
                    summaryItems={advMetaSummary}
                    dirty={tagsDirty}
                    open={advMetaOpen}
                    onOpenChange={setAdvMetaOpen}
                    hasError={advMetaHasError}
                  >
                    <PropList
                      items={[
                        { label: t("library.detail.propId", "工作区 ID"), value: detail.id, mono: true },
                        {
                          label: t("library.detail.propSessions", "活动会话"),
                          value: detail.activeSessions.length ? (
                            <StatusBadge tone="working">
                              {t("library.detail.runningSessions", "{count} 个运行中", { count: detail.activeSessions.length })}
                            </StatusBadge>
                          ) : (
                            <StatusBadge tone="ok">{t("library.detail.noSessions", "无活动会话")}</StatusBadge>
                          ),
                          hint: dirtyCount
                            ? t("library.detail.dirtyHint", "{count} 个工作树有未提交改动", { count: dirtyCount })
                            : undefined,
                        },
                        {
                          label: t("library.detail.propGroup", "关联项目组"),
                          value: detail.group ? (
                            <StatusBadge tone={detail.group.lifecycle === "completed" ? "idle" : "ok"}>
                              {`${detail.group.name} (${detail.group.memberCount})`}
                            </StatusBadge>
                          ) : (
                            <StatusBadge tone="idle">{t("library.filter.plain", "纯工作区")}</StatusBadge>
                          ),
                          hint: detail.group
                            ? undefined
                            : t("library.detail.bindHint", "可在「项目组」书签绑定"),
                        },
                        ...(readWorkspaceRelayCount(detail) > 0
                          ? [
                              {
                                label: t("library.ws.propRelay", "多身份接力"),
                                value: (
                                  <div className="library-group-nav">
                                    <StatusBadge tone="info">
                                      {t("library.ws.relayBadge", "接力 {count}", { count: readWorkspaceRelayCount(detail) })}
                                    </StatusBadge>
                                    {onNavigateRelay && (
                                      <Button size="small" variant="quiet" data-action="open-workspace-relay" onClick={() => onNavigateRelay(detail.id)}>
                                        {t("library.action.openRelay", "前往接力 ↗")}
                                      </Button>
                                    )}
                                  </div>
                                ),
                              },
                            ]
                          : []),
                        {
                          label: t("library.ws.propArchive", "归档状态"),
                          value: detail.archived ? (
                            <StatusBadge tone="idle">{t("library.ws.stateArchived", "已归档")}</StatusBadge>
                          ) : (
                            <StatusBadge tone="ok">{t("library.ws.stateActive", "活跃中")}</StatusBadge>
                          ),
                        },
                        {
                          label: t("library.ws.propOwnership", "目录模式"),
                          value:
                            detail.workspace.ownership === "managed" ? (
                              <StatusBadge tone="ok">{t("library.ws.ownershipManaged", "Hikoo 托管工作区")}</StatusBadge>
                            ) : detail.workspace.ownership === "in-place" ? (
                              <StatusBadge tone="info">{t("library.ws.ownershipInPlace", "原地工作区")}</StatusBadge>
                            ) : (
                              <StatusBadge tone="idle">{t("library.ws.ownershipUnknown", "存量工作区（保守保护）")}</StatusBadge>
                            ),
                        },
                      ]}
                    />

                    <div className="library-overview-tags" data-field-id={`${idPrefix}-tags`}>
                      <UserTagEditor
                        itemKey={detail.id}
                        userTags={pageDraft.draft.userTags}
                        suggestions={allUserTags}
                        onChange={(nextTags) => pageDraft.patchDraft({ userTags: nextTags })}
                      />
                    </div>

                    <div className="library-assoc-identities" data-associated-identities="">
                      <div className="library-assoc-head">
                        <span className="library-assoc-label">
                          {t("library.overview.assocTitle", "工作区关联身份")}
                          {associatedIdentities.length > 0 ? ` (${associatedIdentities.length})` : ""}
                        </span>
                        {!detail.rootMissing && (
                          <Button
                            size="small"
                            variant="quiet"
                            onClick={() => onLaunchWorkspace(detail.id, detail.name, detail.rootPath)}
                          >
                            {t("library.overview.launchWithAssoc", "按关联身份优先启动…")}
                          </Button>
                        )}
                      </div>
                      {associatedIdentities.length > 0 ? (
                        <div className="library-assoc-list">
                          {associatedIdentities.map((ident) => {
                            const refTag = ident.ref.identity
                              ? ident.ref.identity
                              : ident.ref.harness
                                ? `${t("library.overview.baseHarness", "基类")} · ${ident.ref.harness}`
                                : ident.id;
                            return (
                              <div key={`${ident.id}:${refTag}`} className="library-assoc-chip">
                                <span className="library-assoc-chip-name" title={ident.name}>
                                  {ident.name}
                                </span>
                                <span className="library-assoc-chip-ref sp-mono" title={refTag}>
                                  {refTag}
                                </span>
                                {!detail.rootMissing && (
                                  <Button
                                    size="small"
                                    variant="quiet"
                                    onClick={() => onLaunchWorkspace(detail.id, detail.name, detail.rootPath, ident.ref)}
                                  >
                                    {t("library.action.launchShort", "启动")}
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="sp-meta" style={{ margin: 0 }}>
                          {t(
                            "library.overview.assocEmpty",
                            "暂无自动识别的关联身份；绑定项目组或在此工作区使用身份开展会话后，将自动汇总并优先置顶。",
                          )}
                        </p>
                      )}
                    </div>

                    <FactList
                      items={[
                        { label: t("library.detail.factRoot", "根目录"), value: detail.rootPath, mono: true },
                        {
                          label: t("library.detail.factGroup", "项目组归属"),
                          value: (
                            <div className="library-group-nav">
                              <span>
                                {detail.group
                                  ? `${detail.group.name} (${detail.group.memberCount})`
                                  : t("library.pill.plainWs", "纯工作区")}
                              </span>
                              {embedded && (
                                <div className="library-group-nav-actions">
                                  <Button size="small" onClick={onNavigateGroup}>
                                    {detail.group
                                      ? t("library.action.openGroup", "前往项目组配置 ↗")
                                      : t("library.action.bindGroup", "前往项目组绑定 ↗")}
                                  </Button>
                                  {detail.group && (
                                    <Button size="small" variant="quiet" onClick={onNavigateChat}>
                                      {t("library.action.openChat", "去如AI所书聊天 ↗")}
                                    </Button>
                                  )}
                                </div>
                              )}
                            </div>
                          ),
                        },
                        ...(isHistorianFeatureEnabled()
                          ? [
                              {
                                label: t("library.detail.factHistorian", "工作区知识库"),
                                value: (
                                  <div className="library-group-nav">
                                    <span>{historianSummary}</span>
                                    {!detail.rootMissing && onOpenHistorian && (
                                      <Button size="small" variant="quiet" onClick={onOpenHistorian}>
                                        {embedded
                                          ? t("library.action.openHistorianBookmark", "在知识库书签配置 ↗")
                                          : t("library.action.openStandaloneHistorian", "前往知识库与文档 →")}
                                      </Button>
                                    )}
                                  </div>
                                ),
                              },
                            ]
                          : []),
                      ]}
                    />
                  </AdvancedSection>
                </div>
              </>
            );
          })()}
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="history" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <WorkspaceHistoryPane
            active={subTab === "history"}
            detail={detail}
            embedded={embedded}
            onOpenReader={onOpenHistoryReader}
            onNavigateResumeSeat={onNavigateResumeSeat}
            onResumedWorkbench={onResumedWorkbench}
            onStatus={onStatus}
          />
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="branches" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <div ref={reposCardRef}>
            <ConfigSectionCard
              dirty={reposDirty}
              title={t("library.detail.reposCard", "登记 Git 仓库")}
              count={pageDraft.draft.repos.length}
              actions={
                !detail.rootMissing ? (
                  <Button
                    size="small"
                    variant={pageDraft.draft.repos.length === 0 ? "primary" : "default"}
                    data-action="add-workspace-repo"
                    onClick={() =>
                      pageDraft.setDraft((prev) => ({
                        ...prev,
                        repos: [
                          ...prev.repos,
                          { uid: uidRef.current++, id: "", path: "", defaultBranch: "" },
                        ],
                      }))
                    }
                  >
                    {t("library.action.addRepo", "添加仓库")}
                  </Button>
                ) : undefined
              }
            >
              {detail.rootMissing ? (
                <Notice
                  tone="warn"
                  text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在「概览与清理」重绑根目录后再编辑此区块。")}
                />
              ) : (
                <div className="library-repo-list">
                  {pageDraft.draft.repos.length === 0 ? (
                    <p className="sp-meta">{t("library.detail.noReposEdit", "暂无关联仓库，点击右上角「添加仓库」。")}</p>
                  ) : (
                    pageDraft.draft.repos.map((row, idx) => (
                      <div className="library-repo-card" key={row.uid}>
                        <div className="library-repo-head">
                          <span className="library-repo-title-wrap">
                            <span className="library-repo-title">{row.id || `Repo #${idx + 1}`}</span>
                            {row.origin && (
                              <span
                                className={`library-repo-origin-badge${row.origin === "cloned" ? " is-cloned" : ""}`}
                                title={
                                  row.clonedFrom
                                    ? t("library.repo.clonedFromTip", "克隆自：{path}", { path: row.clonedFrom })
                                    : undefined
                                }
                              >
                                {row.origin === "cloned"
                                  ? t("library.repo.originCloned", "克隆副本")
                                  : t("library.repo.originMounted", "手动挂载")}
                              </span>
                            )}
                          </span>
                          <Button
                            size="small"
                            variant="quiet"
                            className="sp-button--danger"
                            onClick={() =>
                              pageDraft.setDraft((prev) => ({
                                ...prev,
                                repos: prev.repos.filter((item) => item.uid !== row.uid),
                              }))
                            }
                          >
                            {t("library.action.remove", "移除")}
                          </Button>
                        </div>
                        <div className="sp-form-row">
                          <ResourceIdField
                            id={`${idPrefix}-repo-id-${row.uid}`}
                            label={t("library.detail.colRepoId", "仓库 ID")}
                            value={row.id}
                            onChange={(nextId) =>
                              pageDraft.setDraft((prev) => ({
                                ...prev,
                                repos: prev.repos.map((it) => (it.uid === row.uid ? { ...it, id: nextId } : it)),
                              }))
                            }
                            sourceName={row.persistedId === undefined ? pathBasename(row.path) : undefined}
                            fallbackPrefix="repo"
                            existingIds={pageDraft.draft.repos
                              .filter((it) => it.uid !== row.uid)
                              .map((it) => it.id.trim())
                              .filter(Boolean)}
                            reservedIds={
                              row.persistedId !== undefined && row.id.trim() === row.persistedId
                                ? undefined
                                : RESERVED_REPO_IDS
                            }
                            required
                            showEmptyError={reposSubmitAttempted}
                            resetKey={`${detail.id}:${row.uid}`}
                            placeholder="web / api"
                          />
                          <Field label={t("library.detail.repoBranchOpt", "默认分支（可选）")} reserveMessageSlot>
                            <input
                              className="sp-input sp-input--mono"
                              value={row.defaultBranch}
                              placeholder="HEAD"
                              onChange={(e) =>
                                pageDraft.setDraft((prev) => ({
                                  ...prev,
                                  repos: prev.repos.map((it) =>
                                    it.uid === row.uid ? { ...it, defaultBranch: e.target.value } : it,
                                  ),
                                }))
                              }
                            />
                          </Field>
                        </div>
                        <Field
                          label={t("library.detail.repoPathReq", "原始 Git 仓库目录")}
                          htmlFor={`${idPrefix}-repo-path-${row.uid}`}
                          required
                          reserveMessageSlot
                          error={
                            reposSubmitAttempted && !row.path.trim()
                              ? t("library.detail.repoPathRequired", "请选择原始 Git 仓库目录。")
                              : undefined
                          }
                        >
                          <DirectoryPickerField
                            id={`${idPrefix}-repo-path-${row.uid}`}
                            invalid={Boolean(reposSubmitAttempted && !row.path.trim())}
                            value={row.path}
                            title={t("library.detail.repoPathReq", "原始 Git 仓库目录")}
                            placeholder="/path/to/git-repo"
                            chooseLabel={t("library.action.chooseDir", "选择目录…")}
                            onChange={(chosen) =>
                              pageDraft.setDraft((prev) => ({
                                ...prev,
                                repos: prev.repos.map((it) => (it.uid === row.uid ? { ...it, path: chosen } : it)),
                              }))
                            }
                          />
                        </Field>
                      </div>
                    ))
                  )}
                </div>
              )}
            </ConfigSectionCard>
          </div>

          <WorkspaceBranchesPane
            detail={detail}
            externWorktrees={cleanupInspect?.externWorktrees}
            externLoading={cleanupLoading && !cleanupInspect}
            externError={cleanupErrorText ?? undefined}
            onGoRebindRoot={handleGoRebindRoot}
            onRefresh={handleRefreshAll}
            onBranch={onBranch}
            onWorktree={onWorktree}
            onClone={onClone}
            onLaunchWorktree={onLaunchWorktree}
            onRemoveWorktree={onRemoveWorktree}
            onOpenRelay={onNavigateRelay}
          />
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="services" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <WorkspaceServicesPanel
            workspaceId={detail.id}
            mode="detail"
            showGlobalPorts
            readOnly={Boolean(detail.rootMissing)}
            active={subTab === "services"}
            portRangeDraft={pageDraft.draft.portRange}
            onPortRangeDraftChange={(next) => {
              awaitingRecoveryPortRangeRef.current = null;
              setPortRangeError(null);
              pageDraft.patchDraft({ portRange: next });
            }}
            hidePortRangeSaveBar
            portRangeError={portRangeError ?? livePortRangeError}
            onPortRangeLoaded={handlePortRangeLoaded}
            onSummaryChange={handleServicesSummaryChange}
            onDirtyChange={setServicesModalDirty}
            onStatus={onStatus}
          />
        </ConfigSubTabPanel>
      </div>

      <PageSaveBar
        mode="edit"
        dirty={pageConfigDirty}
        saving={saving}
        canSave={!saving}
        dirtySections={dirtySections}
        validationIssues={validationIssues}
        conflictedKeys={pageDraft.conflictedKeys}
        onSwitchTab={(tabId) => setSubTab(tabId as WorkspaceSubTabId)}
        errorText={saveError}
        changeToken={pageDraft.changeToken}
        onSave={() => {
          void handleSaveAll();
        }}
        onReset={handleResetAll}
      />

      <ConfirmDialog
        open={pendingRelaxConfirm !== null}
        title={t("library.sandbox.relaxTitle", "确认放宽工作区写边界？")}
        text={pendingRelaxConfirm?.text ?? ""}
        confirmLabel={t("library.sandbox.relaxConfirm", "确认保存")}
        cancelLabel={t("library.action.cancel", "取消")}
        danger={false}
        busy={saving}
        onCancel={() => {
          if (!saving) setPendingRelaxConfirm(null);
        }}
        onConfirm={() => {
          const req = pendingRelaxConfirm;
          setPendingRelaxConfirm(null);
          if (req) void executeUnifiedSave(req.payload, req.snap, req.flags);
        }}
      />

      <LightDialog
        open={pendingUnregisterGuard !== null}
        size="sm"
        busy={savingBeforeUnregister}
        closeOnBackdrop={!savingBeforeUnregister}
        title={
          pendingUnregisterGuard?.kind === "config"
            ? t("library.unregister.dirtyConfigTitle", "取消登记前保存未保存的配置？")
            : pendingUnregisterGuard?.kind === "both"
              ? t("library.unregister.dirtyBothTitle", "取消登记前保存未保存的修改？")
              : t("library.unregister.dirtyTitle", "取消登记前保存未保存的文件？")
        }
        onClose={() => {
          if (!savingBeforeUnregister) setPendingUnregisterGuard(null);
        }}
        footer={
          <>
            <Button
              size="small"
              disabled={savingBeforeUnregister}
              onClick={() => setPendingUnregisterGuard(null)}
            >
              {t("library.action.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              className="sp-button--danger"
              disabled={savingBeforeUnregister}
              onClick={() => {
                if (!pendingUnregisterGuard) return;
                const req = pendingUnregisterGuard;
                setPendingUnregisterGuard(null);
                if (req.mode === "archive-cleanup") {
                  req.onProceed();
                } else {
                  onUnregister(req.workspace);
                }
              }}
            >
              {t("library.unregister.discardAndContinue", "放弃修改并继续")}
            </Button>
            {pendingUnregisterGuard?.canSave && (
              <Button
                size="small"
                variant="primary"
                busy={savingBeforeUnregister}
                disabled={savingBeforeUnregister}
                onClick={() => {
                  if (!pendingUnregisterGuard || savingBeforeUnregister) return;
                  const req = pendingUnregisterGuard;
                  setSavingBeforeUnregister(true);
                  void (async () => {
                    try {
                      if (req.kind === "config" || req.kind === "both") {
                        if (!(await handleSaveAll())) return;
                      }
                      if (req.kind === "file" || req.kind === "both") {
                        if ((await filesSaveRef.current?.()) !== true) return;
                      }
                      if (req.mode === "archive-cleanup") {
                        req.onPreparePreserveChecked(true);
                        const fresh = await loadCleanupInspect(detail.id);
                        if (!fresh) {
                          req.onPreparePreserveChecked(false);
                          return;
                        }
                        req.onProceed();
                      } else {
                        onUnregister(req.workspace);
                      }
                    } finally {
                      setSavingBeforeUnregister(false);
                      setPendingUnregisterGuard(null);
                    }
                  })();
                }}
              >
                {t("library.unregister.saveAndContinue", "保存并继续")}
              </Button>
            )}
          </>
        }
      >
        <p className="sp-confirm-text" style={{ margin: 0 }}>
          {pendingUnregisterGuard?.kind === "config"
            ? pendingUnregisterGuard.mode === "archive-cleanup"
              ? t(
                  "library.cleanup.dirtyConfigText",
                  "当前工作区配置存在未保存的修改。清理聊天归档（.hikoo/）会取消本工作区登记并关闭配置页；请先保存，或明确放弃修改后再继续。",
                )
              : t(
                  "library.unregister.dirtyConfigText",
                  "当前工作区配置存在未保存的修改。取消登记会移除当前工作区登记并关闭配置页；请先保存，或明确放弃修改后再继续。",
                )
            : pendingUnregisterGuard?.kind === "both"
              ? pendingUnregisterGuard.canSave
                ? pendingUnregisterGuard.mode === "archive-cleanup"
                  ? t(
                      "library.cleanup.dirtyBothText",
                      "当前工作区配置与文件「{name}」均存在未保存的修改。清理聊天归档（.hikoo/）会取消本工作区登记并关闭详情；请先保存，或明确放弃修改后再继续。",
                      { name: pendingUnregisterGuard.fileName || t("library.files.dirtyLabel", "文件编辑") },
                    )
                  : t(
                      "library.unregister.dirtyBothText",
                      "当前工作区配置与文件「{name}」均存在未保存的修改。请先保存，或明确放弃修改后再继续。",
                      { name: pendingUnregisterGuard.fileName || t("library.files.dirtyLabel", "文件编辑") },
                    )
                : t(
                    "library.unregister.dirtyBothRootMissingText",
                    "当前工作区配置与文件「{name}」均存在未保存的修改，但当前根目录无法访问，文件无法写回磁盘。你可以取消并保留草稿，或明确放弃修改后继续。",
                    { name: pendingUnregisterGuard.fileName || t("library.files.dirtyLabel", "文件编辑") },
                  )
              : pendingUnregisterGuard?.canSave
                ? pendingUnregisterGuard.mode === "archive-cleanup"
                  ? t(
                      "library.cleanup.dirtyFileText",
                      "文件「{name}」存在未保存的编辑内容。清理聊天归档（.hikoo/）会取消本工作区登记并关闭编辑器；请先保存至磁盘，或明确放弃修改后再继续。",
                      { name: pendingUnregisterGuard.fileName || t("library.files.dirtyLabel", "文件编辑") },
                    )
                  : t(
                      "library.unregister.dirtyText",
                      "文件「{name}」存在未保存的编辑内容。取消登记不会删除磁盘目录，但会关闭当前编辑器；请先保存至磁盘，或明确放弃修改后再继续。",
                      { name: pendingUnregisterGuard.fileName || t("library.files.dirtyLabel", "文件编辑") },
                    )
                : t(
                    "library.unregister.dirtyRootMissingText",
                    "文件「{name}」存在未保存的编辑内容，但当前根目录无法访问，无法写回磁盘。你可以取消并保留草稿，或明确放弃修改后继续。",
                    { name: pendingUnregisterGuard?.fileName || t("library.files.dirtyLabel", "文件编辑") },
                  )}
        </p>
      </LightDialog>
    </div>
  );
}
