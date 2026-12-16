import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  isHistorianFeatureEnabled,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  type WorkspaceServicesChangedEvent,
  type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
import type { WorkspaceCowPolicy } from "@hikoo-core/ai-scroll-spec";
import {
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  DetailBar,
  DirectoryPickerField,
  FactList,
  Field,
  Notice,
  PaperSelect,
  PropList,
  ResourceIdField,
  SaveBoundaryPill,
  StatusBadge,
  UserTagEditor,
  WorkspaceServicesPanel,
  focusFormField,
  summarizeWorkspaceServices,
  usePaperToast,
  useSectionCardState,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  validateHikooIdInput,
  type PaperSelectOption,
  type WorkspaceServicesSummary,
} from "@hikoo-core/ai-weaver-ui/react";

const RESERVED_REPO_IDS = ["worktrees", "artifacts"] as const;

function pathBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}
import { t } from "../i18n.js";
import {
  cowPolicyLabel,
  errorText,
  extractAssociatedIdentities,
  formatByteSize,
  parsePathList,
  readWorkspaceSandboxPolicy,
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
import { WorkspaceSandboxCard, type SandboxSlice } from "./WorkspaceSandboxCard.js";

type WorkspaceSavingCard = null | "basic" | "cow" | "repos" | "sandbox";

interface RepoDraft {
  uid: number;
  persistedId?: string;
  id: string;
  path: string;
  defaultBranch: string;
  origin?: "cloned" | "mounted";
  clonedFrom?: string;
}

interface BasicSlice {
  name: string;
  description: string;
  rootPath: string;
}

interface CowSlice {
  cowPolicy: WorkspaceCowPolicy;
  clonePathsText: string;
  excludesText: string;
}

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
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean }) => void;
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

function sameBasic(a: BasicSlice, b: BasicSlice, rootMissing: boolean): boolean {
  if (a.name.trim() !== b.name.trim() || a.rootPath.trim() !== b.rootPath.trim()) return false;
  if (rootMissing) return true;
  return a.description.trim() === b.description.trim();
}

function sameCow(a: CowSlice, b: CowSlice): boolean {
  return (
    a.cowPolicy === b.cowPolicy &&
    sameList(parsePathList(a.clonePathsText), parsePathList(b.clonePathsText)) &&
    sameList(parsePathList(a.excludesText), parsePathList(b.excludesText))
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

function sameSandbox(a: SandboxSlice, b: SandboxSlice): boolean {
  return a.enabled === b.enabled && sameList(a.extraWritePaths, b.extraWritePaths);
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
  const cowCardRef = useRef<HTMLDivElement | null>(null);
  const basicCardRef = useRef<HTMLDivElement | null>(null);
  const cleanupCardRef = useRef<HTMLDivElement | null>(null);
  const exportCardRef = useRef<HTMLDivElement | null>(null);
  const lastSubTabReqRef = useRef(0);

  const matchingInitialReq =
    requestedSubTab && (!requestedSubTab.workspaceId || requestedSubTab.workspaceId === detail.id)
      ? requestedSubTab
      : null;

  const [subTab, setSubTab] = useState<WorkspaceSubTabId>(() => matchingInitialReq?.tab ?? "files");
  const [focusDocsSeq, setFocusDocsSeq] = useState(0);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<{
    kind: "cleanup" | "export";
    seq: number;
  } | null>(null);
  const [filesEditorDirty, setFilesEditorDirty] = useState(false);
  const [servicesDirty, setServicesDirty] = useState(false);
  const [servicesSummary, setServicesSummary] = useState<WorkspaceServicesSummary | null>(null);
  const servicesSummarySeqRef = useRef(0);
  const [savingCard, setSavingCard] = useState<WorkspaceSavingCard>(null);
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const [reposSubmitAttempted, setReposSubmitAttempted] = useState(false);
  const toast = usePaperToast();

  useEffect(() => {
    setBasicSubmitAttempted(false);
    setReposSubmitAttempted(false);
  }, [detail.id]);
  const [cleanupInspect, setCleanupInspect] = useState<WorkspaceCleanupInspectResponse | null>(null);
  const cleanupInspectRef = useRef(cleanupInspect);
  cleanupInspectRef.current = cleanupInspect;
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const inspectSeqRef = useRef(0);
  const inspectLoadedWsRef = useRef<string | null>(null);

  const loadCleanupInspect = useCallback(
    async (workspaceId: string) => {
      if (!bridge || !workspaceId) return;
      const seq = ++inspectSeqRef.current;
      inspectLoadedWsRef.current = workspaceId;
      setCleanupLoading(true);
      setCleanupError(null);
      try {
        const res = await bridge.invoke<WorkspaceCleanupInspectResponse>("workspaces.cleanup.inspect", {
          workspaceId,
        });
        if (seq !== inspectSeqRef.current) return;
        setCleanupInspect(res);
        onStatus("", false);
      } catch (err) {
        if (seq !== inspectSeqRef.current) return;
        const msg = errorText(err);
        if (cleanupInspectRef.current) {
          toast.push({ tone: "error", title: t("library.cleanup.loadFailed", "盘点工作区失败"), text: msg });
        } else {
          inspectLoadedWsRef.current = null;
          setCleanupError(msg);
        }
      } finally {
        if (seq === inspectSeqRef.current) setCleanupLoading(false);
      }
    },
    [bridge, onStatus, toast],
  );

  useEffect(() => {
    inspectSeqRef.current += 1;
    inspectLoadedWsRef.current = null;
    setCleanupInspect(null);
    setCleanupError(null);
    setCleanupLoading(false);
    setFilesEditorDirty(false);
    setServicesDirty(false);
    setServicesSummary(null);
    servicesSummarySeqRef.current += 1;
    setPendingScrollTarget(null);
  }, [detail.id, detail.rootMissing]);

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
    if (subTab !== "overview" || !pendingScrollTarget) return;
    const targetKind = pendingScrollTarget.kind;
    setPendingScrollTarget(null);
    window.requestAnimationFrame(() => {
      const targetEl = targetKind === "cleanup" ? cleanupCardRef.current : exportCardRef.current;
      targetEl?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [subTab, pendingScrollTarget]);

  const serverBasic = useMemo<BasicSlice>(
    () => ({
      name: detail.name,
      description: detail.workspace.description ?? "",
      rootPath: detail.rootPath,
    }),
    [detail.name, detail.rootPath, detail.workspace.description],
  );
  const basicCard = useSectionCardState(serverBasic, {
    entityKey: detail.id,
    isEqual: (a, b) => sameBasic(a, b, Boolean(detail.rootMissing)),
  });
  const basicPristineRef = useRef<{ id: string; slice: BasicSlice }>({ id: detail.id, slice: serverBasic });
  if (basicPristineRef.current.id !== detail.id || !basicCard.dirty) {
    basicPristineRef.current = { id: detail.id, slice: serverBasic };
  }

  const serverCow = useMemo<CowSlice>(
    () => ({
      cowPolicy: detail.workspace.cowPolicy ?? "auto",
      clonePathsText: (detail.workspace.defaultClonePaths ?? []).join(", "),
      excludesText: (detail.workspace.exportExcludes ?? []).join(", "),
    }),
    [detail.workspace.cowPolicy, detail.workspace.defaultClonePaths, detail.workspace.exportExcludes],
  );
  const cowCard = useSectionCardState(serverCow, {
    entityKey: detail.id,
    isEqual: sameCow,
  });
  const cowPristineRef = useRef<{ id: string; slice: CowSlice }>({ id: detail.id, slice: serverCow });
  if (cowPristineRef.current.id !== detail.id || !cowCard.dirty) {
    cowPristineRef.current = { id: detail.id, slice: serverCow };
  }

  const serverRepos = useMemo<RepoDraft[]>(
    () =>
      detail.workspace.repos.map((r) => ({
        uid: uidRef.current++,
        persistedId: r.id,
        id: r.id,
        path: r.path,
        defaultBranch: r.defaultBranch ?? "",
        origin: r.origin === "cloned" || r.origin === "mounted" ? r.origin : undefined,
        clonedFrom: typeof r.clonedFrom === "string" ? r.clonedFrom : undefined,
      })),
    [detail.id, detail.workspace.repos],
  );
  const reposCard = useSectionCardState(serverRepos, {
    entityKey: detail.id,
    isEqual: sameRepoRows,
  });

  const serverSandbox = useMemo<SandboxSlice>(() => {
    const policy = readWorkspaceSandboxPolicy(detail.workspace);
    return {
      enabled: policy?.enabled ?? true,
      extraWritePaths: [...(policy?.extraWritePaths ?? [])],
    };
  }, [detail.workspace]);
  const sandboxCard = useSectionCardState(serverSandbox, {
    entityKey: detail.id,
    isEqual: sameSandbox,
  });
  const sandboxPristineRef = useRef<{ id: string; slice: SandboxSlice }>({ id: detail.id, slice: serverSandbox });
  if (sandboxPristineRef.current.id !== detail.id || !sandboxCard.dirty) {
    sandboxPristineRef.current = { id: detail.id, slice: serverSandbox };
  }

  const cowDirty = !detail.rootMissing && cowCard.dirty;
  const reposDirty = !detail.rootMissing && reposCard.dirty;
  const sandboxDirty = !detail.rootMissing && sandboxCard.dirty;
  const configAnyDirty = basicCard.dirty || cowDirty || reposDirty || sandboxDirty;
  const anyDirty = configAnyDirty || filesEditorDirty || servicesDirty;

  useEffect(() => {
    const label =
      servicesDirty && !configAnyDirty && !filesEditorDirty
        ? t("library.dirty.services", "服务与端口配置")
        : filesEditorDirty && !configAnyDirty
          ? t("library.files.dirtyLabel", "文件编辑")
          : t("library.dirty.workspaceConfig", "工作区配置");
    onDirtyChange?.(anyDirty, label);
  }, [anyDirty, configAnyDirty, filesEditorDirty, servicesDirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const cowOptions = useMemo<readonly PaperSelectOption[]>(
    () => [
      { value: "auto", label: t("library.cow.autoOpt", "自动零拷贝（APFS / reflink）") },
      { value: "copy", label: t("library.cow.copy", "强制标准复制") },
    ],
    [locale],
  );

  const associatedIdentities = useMemo(() => extractAssociatedIdentities(detail), [detail]);
  const activeMembers = [...new Set(detail.activeSessions.map((s) => s.memberId))].join(", ");
  const dirtyCount = detail.worktrees.filter((trItem) => trItem.changes.length > 0).length;

  const submitPatch = async (
    card: Exclude<WorkspaceSavingCard, null>,
    payload: Record<string, unknown>,
    onCommitted: (updated: WorkspaceDetailData) => void,
  ) => {
    if (!bridge || savingCard !== null) return;
    const workspaceId = detail.id;
    setSavingCard(card);
    onBeforeSave?.(workspaceId);
    try {
      const updated = await bridge.invoke<WorkspaceDetailData>("workspaces.update", { workspaceId, ...payload });
      onCommitted(updated);
      onSaved(updated);
    } catch (err) {
      onSaveFailed?.(workspaceId);
      toast.push({
        tone: "error",
        title: t("library.detail.saveFailed", "保存工作区配置失败"),
        text: errorText(err),
      });
    } finally {
      setSavingCard(null);
    }
  };

  const handleSaveBasic = async () => {
    setBasicSubmitAttempted(true);
    const snap = basicCard.draft;
    const pristine = basicPristineRef.current.slice;
    if (!snap.name.trim()) {
      toast.push({ tone: "error", text: t("library.create.nameRequired", "请填写工作区名称。") });
      focusFormField(`${idPrefix}-name`);
      return;
    }
    const workspaceId = detail.id;
    const payload: Record<string, unknown> = {};
    if (snap.name.trim() !== pristine.name.trim()) payload.name = snap.name.trim();
    if (snap.rootPath.trim() && snap.rootPath.trim() !== pristine.rootPath.trim()) {
      payload.rootPath = snap.rootPath.trim();
    }
    if (!detail.rootMissing && snap.description.trim() !== pristine.description.trim()) {
      payload.description = snap.description.trim();
    }
    if (Object.keys(payload).length === 0) return;
    await submitPatch("basic", payload, (updated) => {
      const nextServer: BasicSlice = {
        name: updated.name,
        description: updated.workspace.description ?? "",
        rootPath: updated.rootPath,
      };
      basicCard.setDraft((prev) => ({
        name: "name" in payload ? prev.name : nextServer.name,
        description: "description" in payload ? prev.description : nextServer.description,
        rootPath: "rootPath" in payload ? prev.rootPath : nextServer.rootPath,
      }));
      basicCard.commit(nextServer, workspaceId);
      basicPristineRef.current = { id: workspaceId, slice: nextServer };
      setBasicSubmitAttempted(false);
      if ("rootPath" in payload) {
        void loadCleanupInspect(workspaceId);
      }
    });
  };

  const handleSaveCow = async () => {
    if (detail.rootMissing) return;
    const snap = cowCard.draft;
    const pristine = cowPristineRef.current.slice;
    const workspaceId = detail.id;
    const payload: Record<string, unknown> = {};
    if (snap.cowPolicy !== pristine.cowPolicy) payload.cowPolicy = snap.cowPolicy;
    const nextClonePaths = parsePathList(snap.clonePathsText);
    if (JSON.stringify(nextClonePaths) !== JSON.stringify(parsePathList(pristine.clonePathsText))) {
      payload.defaultClonePaths = nextClonePaths;
    }
    const nextExcludes = parsePathList(snap.excludesText);
    if (JSON.stringify(nextExcludes) !== JSON.stringify(parsePathList(pristine.excludesText))) {
      payload.exportExcludes = nextExcludes;
    }
    if (Object.keys(payload).length === 0) return;
    await submitPatch("cow", payload, (updated) => {
      const nextServer: CowSlice = {
        cowPolicy: updated.workspace.cowPolicy ?? "auto",
        clonePathsText: (updated.workspace.defaultClonePaths ?? []).join(", "),
        excludesText: (updated.workspace.exportExcludes ?? []).join(", "),
      };
      cowCard.setDraft((prev) => ({
        cowPolicy: "cowPolicy" in payload ? prev.cowPolicy : nextServer.cowPolicy,
        clonePathsText: "defaultClonePaths" in payload ? prev.clonePathsText : nextServer.clonePathsText,
        excludesText: "exportExcludes" in payload ? prev.excludesText : nextServer.excludesText,
      }));
      cowCard.commit(nextServer, workspaceId);
      cowPristineRef.current = { id: workspaceId, slice: nextServer };
    });
  };

  const handleSaveRepos = async () => {
    if (detail.rootMissing) return;
    setReposSubmitAttempted(true);
    const snap = reposCard.draft;
    const workspaceId = detail.id;
    const seenIds = new Set<string>();
    for (const row of snap) {
      const isLegacySelf = row.persistedId !== undefined && row.id.trim() === row.persistedId;
      const reservedForRow = isLegacySelf ? undefined : RESERVED_REPO_IDS;
      const idCheck = validateHikooIdInput(row.id, {
        required: true,
        existingIds: seenIds,
        reservedIds: reservedForRow,
      });
      if (!idCheck.valid) {
        toast.push({ tone: "error", text: idCheck.message });
        focusFormField(`${idPrefix}-repo-id-${row.uid}`);
        return;
      }
      seenIds.add(row.id.trim());
      if (!row.path.trim()) {
        toast.push({ tone: "error", text: t("library.detail.repoPathRequired", "请选择原始 Git 仓库目录。") });
        focusFormField(`${idPrefix}-repo-path-${row.uid}`);
        return;
      }
    }
    const normalized = snap.map((row) => ({
      id: row.id.trim(),
      path: row.path.trim(),
      ...(row.defaultBranch.trim() ? { defaultBranch: row.defaultBranch.trim() } : {}),
    }));
    await submitPatch("repos", { repos: normalized }, () => {
      const committed = snap.map((row) => ({
        ...row,
        persistedId: row.id.trim(),
        id: row.id.trim(),
        path: row.path.trim(),
      }));
      reposCard.commit(committed, workspaceId);
      setReposSubmitAttempted(false);
      void loadCleanupInspect(workspaceId);
    });
  };

  const handleSaveSandbox = async () => {
    if (detail.rootMissing) return;
    const snap = sandboxCard.draft;
    const workspaceId = detail.id;
    const payload = {
      sandbox: {
        enabled: snap.enabled,
        extraWritePaths: [...snap.extraWritePaths],
      },
    };
    await submitPatch("sandbox", payload, (updated) => {
      const policy = readWorkspaceSandboxPolicy(updated.workspace);
      const nextServer: SandboxSlice = {
        enabled: policy?.enabled ?? snap.enabled,
        extraWritePaths: [...(policy?.extraWritePaths ?? snap.extraWritePaths)],
      };
      sandboxCard.commit(nextServer, workspaceId);
      sandboxPristineRef.current = { id: workspaceId, slice: nextServer };
      void loadCleanupInspect(workspaceId);
    });
  };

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
    setSubTab("overview");
    window.requestAnimationFrame(() => {
      basicCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  const handleSaveUserTags = useCallback(
    async (nextTags: string[]) => {
      if (!bridge) return;
      const res = await bridge.invoke<{ workspaceId: string; userTags: string[] }>("workspaces.setUserTags", {
        workspaceId: detail.id,
        tags: nextTags,
      });
      onSaved({ ...detail, userTags: res.userTags });
    },
    [bridge, detail, onSaved],
  );

  const reclaimableBytes = cleanupInspect?.hikooManagedReclaimBytes ?? 0;
  const showOverviewCleanupBadge = Boolean(
    cleanupInspect?.groupCompleted && reclaimableBytes > 0,
  );

  const subtitleParts = [
    detail.id,
    ...(detail.archived ? [t("library.ws.archivedBadge", "已归档")] : []),
    t("library.ws.reposCount", "{count} 仓", { count: detail.workspace.repos.length }),
    cowPolicyLabel(detail.workspace.cowPolicy),
    detail.group ? detail.group.name : t("library.filter.plain", "纯工作区"),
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
        ? t("library.ws.historianOn", "忆庭已开启")
        : t("library.detail.unset", "未设置");
    return cfg?.enabled && actor ? `${statusLabel} · ${actor}` : statusLabel;
  })();

  const panelClass = `spc-panel library-detail-cards${justCreated ? " spc-unlock-enter" : ""}`;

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
        meta={anyDirty ? <SaveBoundaryPill state="dirty" /> : undefined}
        actions={
          <>
            {detail.rootMissing ? (
              <Button
                size="small"
                variant="danger"
                onClick={() => onUnregister({ id: detail.id, name: detail.name, rootMissing: true })}
              >
                {t("library.action.removeInvalid", "移除失效登记")}
              </Button>
            ) : (
              <>
                {onToggleArchive && (
                  <Button
                    size="small"
                    variant={detail.archived ? "primary" : "quiet"}
                    busy={archiving}
                    disabled={savingCard !== null}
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
            label: t("library.subtab.branches", "分支与副本"),
            badge: detail.worktrees.length > 0 ? detail.worktrees.length : undefined,
          },
          {
            id: "services",
            label: t("library.subtab.services", "服务与端口"),
            dirty: servicesDirty,
            badge:
              servicesSummary && servicesSummary.runningCount > 0
                ? servicesSummary.runningCount
                : servicesSummary && servicesSummary.errorCount > 0
                  ? servicesSummary.errorCount
                  : undefined,
            badgeTone:
              servicesSummary && servicesSummary.runningCount === 0 && servicesSummary.errorCount > 0
                ? "error"
                : "default",
          },
          {
            id: "overview",
            label: t("library.subtab.overview", "概览与清理"),
            dirty: configAnyDirty,
            badge: showOverviewCleanupBadge ? formatByteSize(reclaimableBytes) : undefined,
            badgeTone: showOverviewCleanupBadge ? "warn" : undefined,
          },
        ]}
      />

      <div className={panelClass}>
        {detail.rootMissing && subTab !== "files" && (
          <Notice
            tone="error"
            title={t("library.detail.rootMissingTitle", "工作区根目录异常")}
            text={
              detail.rootError && !detail.rootError.startsWith("ENOENT")
                ? detail.rootError
                : t(
                    "library.detail.rootMissingEdit",
                    "原目录不存在或无法访问（{path}），请在下方直接重绑至已迁移的新目录，或点击右上角「移除失效登记」（不删本机文件）。",
                    { path: detail.rootPath },
                  )
            }
          />
        )}
        {detail.activeSessions.length > 0 && subTab !== "files" && (
          <Notice
            tone="info"
            title={t("library.detail.activeSessionsTitle", "当前有 {count} 个运行中的成员会话", {
              count: detail.activeSessions.length,
            })}
            text={t("library.detail.activeSessionsText", "活动成员：{members}。重绑根目录或清理工作区前需先停止相关会话。", {
              members: activeMembers,
            })}
          />
        )}

        <ConfigSubTabPanel id="files" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <WorkspaceFilesPane
            active={subTab === "files"}
            detail={detail}
            focusDocsSeq={focusDocsSeq}
            refreshSignal={filesRefreshSeq}
            onDirtyChange={setFilesEditorDirty}
            onGoRebindRoot={handleGoRebindRoot}
            onUnregister={onUnregister}
            onWorkspaceChanged={handleRefreshAll}
            onStatus={onStatus}
          />
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="overview" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <ConfigSectionCard
            title={t("library.overview.cardTitle", "工作区概览与关联身份")}
            subtitle={t("library.overview.cardSub", "查看运行状态、绑定项目组与关联身份；在此工作区拉起会话时会自动优先预选关联身份。")}
            badge={<SaveBoundaryPill state="locked" />}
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
                    ? t("library.detail.leadHint", "负责人：{lead}（只读）", { lead: detail.group.leadMemberId })
                    : t("library.detail.bindHint", "可在「项目组」书签绑定"),
                },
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

            <div className="library-overview-tags">
              <UserTagEditor
                itemKey={detail.id}
                userTags={detail.userTags ?? []}
                suggestions={allUserTags}
                hint={t("library.ws.tagsHint", "仅本机生效，同步出现在工作区选择器与项目组/多身份工作台，升级不覆盖、导出不外泄。")}
                onSave={handleSaveUserTags}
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
                        label: t("library.detail.factHistorian", "工作区忆庭"),
                        value: (
                          <div className="library-group-nav">
                            <span>{historianSummary}</span>
                            {!detail.rootMissing && onOpenHistorian && (
                              <Button size="small" variant="quiet" onClick={onOpenHistorian}>
                                {embedded
                                  ? t("library.action.openHistorianBookmark", "在知识库书签配置 ↗")
                                  : t("library.action.openStandaloneHistorian", "前往忆庭与知识 →")}
                              </Button>
                            )}
                          </div>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </ConfigSectionCard>

          <div ref={cleanupCardRef}>
            <WorkspaceCleanupPanel
              detail={detail}
              inspect={cleanupInspect}
              loading={cleanupLoading}
              error={cleanupError}
              onRefreshInspect={() => void loadCleanupInspect(detail.id)}
              onAfterCleanup={handleRefreshAll}
              onBeforeArchiveCleanup={onBeforeArchiveCleanup}
              onArchiveCleanupAborted={onArchiveCleanupAborted}
              onCleaned={onCleaned}
              onUnregister={onUnregister}
              onStatus={onStatus}
            />
          </div>

          <ConfigSectionCard
            dirty={reposDirty}
            title={t("library.detail.reposCard", "登记 Git 仓库")}
            subtitle={t("library.detail.reposSub", "原地增删改登记仓库，原始目录始终保持原位；修改后点击下方「保存」生效。")}
            count={reposCard.draft.length}
            badge={
              detail.rootMissing ? (
                <SaveBoundaryPill state="locked" />
              ) : (
                <SaveBoundaryPill state={reposDirty ? "dirty" : "active"} />
              )
            }
            actions={
              !detail.rootMissing ? (
                <>
                  <Button
                    size="small"
                    onClick={() =>
                      reposCard.setDraft((prev) => [
                        ...prev,
                        { uid: uidRef.current++, id: "", path: "", defaultBranch: "" },
                      ])
                    }
                  >
                    {t("library.action.addRepo", "添加仓库")}
                  </Button>
                  <Button size="small" disabled={detail.workspace.repos.length === 0} onClick={onBranch}>
                    {t("library.action.createBranch", "创建分支")}
                  </Button>
                  <Button size="small" disabled={detail.workspace.repos.length === 0} onClick={onWorktree}>
                    {t("library.action.createWorktree", "新建 worktree")}
                  </Button>
                </>
              ) : undefined
            }
            footActions={
              !detail.rootMissing ? (
                <CardSaveBar
                  dirty={reposDirty}
                  saving={savingCard === "repos"}
                  canSave={savingCard === null}
                  changeToken={reposCard.changeToken}
                  onSave={handleSaveRepos}
                  onReset={reposCard.reset}
                />
              ) : undefined
            }
          >
            {detail.rootMissing ? (
              <Notice
                tone="warn"
                text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在下方重绑根目录后再编辑此区块。")}
              />
            ) : (
              <div className="library-repo-list">
                {reposCard.draft.length === 0 ? (
                  <p className="sp-meta">{t("library.detail.noReposEdit", "暂无关联仓库，点击右上角「添加仓库」。")}</p>
                ) : (
                  reposCard.draft.map((row, idx) => (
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
                          onClick={() => reposCard.setDraft((prev) => prev.filter((item) => item.uid !== row.uid))}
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
                            reposCard.setDraft((prev) =>
                              prev.map((it) => (it.uid === row.uid ? { ...it, id: nextId } : it)),
                            )
                          }
                          sourceName={row.persistedId === undefined ? pathBasename(row.path) : undefined}
                          fallbackPrefix="repo"
                          existingIds={reposCard.draft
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
                              reposCard.setDraft((prev) =>
                                prev.map((it) => (it.uid === row.uid ? { ...it, defaultBranch: e.target.value } : it)),
                              )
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
                            reposCard.setDraft((prev) =>
                              prev.map((it) => (it.uid === row.uid ? { ...it, path: chosen } : it)),
                            )
                          }
                        />
                      </Field>
                    </div>
                  ))
                )}
              </div>
            )}
          </ConfigSectionCard>

          <WorkspaceSandboxCard
            detail={detail}
            sandboxInspect={cleanupInspect?.sandbox}
            inspectLoading={cleanupLoading}
            inspectError={cleanupError}
            draft={sandboxCard.draft}
            pristine={sandboxPristineRef.current.slice}
            dirty={sandboxDirty}
            saving={savingCard === "sandbox"}
            canSave={savingCard === null}
            changeToken={sandboxCard.changeToken}
            onPatchDraft={sandboxCard.patchDraft}
            onSave={handleSaveSandbox}
            onReset={sandboxCard.reset}
            onRetryInspect={() => void loadCleanupInspect(detail.id)}
          />

          <div ref={basicCardRef}>
          <ConfigSectionCard
            dirty={basicCard.dirty}
            tone={detail.rootMissing ? "danger" : "default"}
            title={t("library.detail.basicCard", "基础与根目录配置")}
            subtitle={t("library.detail.basicSub", "原始 Git 仓库始终保持原位，此处仅维护工作区登记信息与安全重绑。")}
            badge={
              detail.rootMissing && !basicCard.dirty ? (
                <SaveBoundaryPill state="dirty" label={t("library.pill.rootMissing", "根目录异常")} />
              ) : (
                <SaveBoundaryPill state={basicCard.dirty ? "dirty" : "active"} />
              )
            }
            footActions={
              <CardSaveBar
                dirty={basicCard.dirty}
                saving={savingCard === "basic"}
                canSave={Boolean(basicCard.draft.name.trim()) && savingCard === null}
                changeToken={basicCard.changeToken}
                onSave={handleSaveBasic}
                onReset={basicCard.reset}
              />
            }
          >
            <div className="library-config-form">
              <div className="sp-form-row">
                <Field
                  label={t("library.detail.fieldName", "工作区名称")}
                  htmlFor={`${idPrefix}-name`}
                  required
                  reserveMessageSlot
                  error={
                    basicSubmitAttempted && !basicCard.draft.name.trim()
                      ? t("library.create.nameRequired", "请填写工作区名称。")
                      : undefined
                  }
                >
                  <input
                    id={`${idPrefix}-name`}
                    className="sp-input"
                    value={basicCard.draft.name}
                    required
                    aria-invalid={basicSubmitAttempted && !basicCard.draft.name.trim() ? "true" : undefined}
                    onChange={(e) => basicCard.patchDraft({ name: e.target.value })}
                  />
                </Field>
                {!detail.rootMissing && (
                  <Field label={t("library.detail.fieldDesc", "工作区简介（可选）")} htmlFor={`${idPrefix}-desc`} reserveMessageSlot>
                    <input
                      id={`${idPrefix}-desc`}
                      className="sp-input"
                      value={basicCard.draft.description}
                      maxLength={500}
                      placeholder={t("library.detail.fieldDescPh", "简要说明该工作区用途")}
                      onChange={(e) => basicCard.patchDraft({ description: e.target.value })}
                    />
                  </Field>
                )}
              </div>
              <Field
                label={t("library.detail.fieldRootRebind", "工作区根目录（安全重绑）")}
                hint={t(
                  "library.detail.fieldRootRebindHint",
                  "仅重绑已迁移且包含匹配 .hikoo/workspace.json 的目录，不搬移本机文件；有活动会话时不可修改。",
                )}
              >
                <DirectoryPickerField
                  value={basicCard.draft.rootPath}
                  title={t("library.create.rootTitle", "选择工作区根目录")}
                  placeholder={t("library.create.rootPh", "请选择存放工作区资料与工作树的本地目录")}
                  chooseLabel={t("library.action.chooseDir", "选择目录…")}
                  disabled={detail.activeSessions.length > 0}
                  onChange={(rootPath) => basicCard.patchDraft({ rootPath })}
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
            </div>
          </ConfigSectionCard>
          </div>

          <div ref={cowCardRef}>
            <ConfigSectionCard
              dirty={cowDirty}
              title={t("library.detail.cowCard", "CoW 策略与导出过滤规则")}
              subtitle={t("library.detail.cowSub", "控制新建 worktree 与资料克隆的零拷贝策略，以及安全导出排除规则。")}
              badge={
                detail.rootMissing ? (
                  <SaveBoundaryPill state="locked" />
                ) : (
                  <SaveBoundaryPill state={cowDirty ? "dirty" : "active"} />
                )
              }
              footActions={
                !detail.rootMissing ? (
                  <CardSaveBar
                    dirty={cowDirty}
                    saving={savingCard === "cow"}
                    canSave={savingCard === null}
                    changeToken={cowCard.changeToken}
                    onSave={handleSaveCow}
                    onReset={cowCard.reset}
                  />
                ) : undefined
              }
            >
              {detail.rootMissing ? (
                <Notice
                  tone="warn"
                  text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在上方重绑根目录后再编辑此区块。")}
                />
              ) : (
                <div className="library-config-form">
                  <Field label={t("library.detail.fieldCow", "写时复制（CoW）策略")} htmlFor={`${idPrefix}-cow`}>
                    <PaperSelect
                      label={t("library.detail.propCow", "CoW 策略")}
                      hideLabel
                      options={cowOptions}
                      values={[cowCard.draft.cowPolicy]}
                      allowEmpty={false}
                      onChange={(vals) => cowCard.patchDraft({ cowPolicy: (vals[0] as WorkspaceCowPolicy) || "auto" })}
                    />
                  </Field>
                  <Field
                    label={t("library.detail.fieldClone", "默认同步缓存目录（可选）")}
                    htmlFor={`${idPrefix}-clone`}
                    hint={t("library.detail.fieldCloneHint", "逗号分隔相对路径（如 node_modules, .venv），新建 worktree 时将自动预填。")}
                  >
                    <input
                      id={`${idPrefix}-clone`}
                      className="sp-input sp-input--mono"
                      value={cowCard.draft.clonePathsText}
                      placeholder="node_modules, .venv"
                      onChange={(e) => cowCard.patchDraft({ clonePathsText: e.target.value })}
                    />
                  </Field>
                  <Field
                    label={t("library.detail.fieldExcludes", "导出排除规则（可选）")}
                    htmlFor={`${idPrefix}-excludes`}
                    hint={t(
                      "library.detail.fieldExcludesHint",
                      "逗号分隔目录名、相对路径或后缀模式（如 node_modules, dist, *.log）；.hikoo/harness、browsers 与外部软链始终强制排除。",
                    )}
                  >
                    <input
                      id={`${idPrefix}-excludes`}
                      className="sp-input sp-input--mono"
                      value={cowCard.draft.excludesText}
                      placeholder="node_modules, dist, *.log"
                      onChange={(e) => cowCard.patchDraft({ excludesText: e.target.value })}
                    />
                  </Field>
                </div>
              )}
            </ConfigSectionCard>
          </div>

          <div ref={exportCardRef}>
            <WorkspaceExportCard
              detail={detail}
              onEditExcludes={() => {
                cowCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              onExported={onExported}
            />
          </div>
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
          <WorkspaceBranchesPane
            detail={detail}
            externWorktrees={cleanupInspect?.externWorktrees}
            onRefresh={handleRefreshAll}
            onBranch={onBranch}
            onWorktree={onWorktree}
            onClone={onClone}
            onLaunchWorktree={onLaunchWorktree}
            onRemoveWorktree={onRemoveWorktree}
            onOpenRelay={embedded ? onNavigateRelay : undefined}
          />
        </ConfigSubTabPanel>

        <ConfigSubTabPanel id="services" activeValue={subTab} idPrefix={`${idPrefix}-sub`}>
          <WorkspaceServicesPanel
            workspaceId={detail.id}
            mode="detail"
            showGlobalPorts
            readOnly={Boolean(detail.rootMissing)}
            active={subTab === "services"}
            onSummaryChange={handleServicesSummaryChange}
            onDirtyChange={setServicesDirty}
            onStatus={onStatus}
          />
        </ConfigSubTabPanel>
      </div>
    </div>
  );
}
