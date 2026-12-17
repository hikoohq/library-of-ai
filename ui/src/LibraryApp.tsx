import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isHistorianFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ConfirmDialog,
  GuideTriggerButton,
  IdentityQuickLaunchDialog,
  IdentityWorkbench,
  LightDialog,
  PaperTabs,
  ProgressiveGuidePanel,
  StandaloneSettingsPanel,
  StatusBar,
  isEmbeddedHash,
  usePaperToast,
  useProgressiveGuideState,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  useViewportTier,
  type GuideStep,
  type HistorianJobSnapshot,
  type IdentityQuickLaunchResult,
  type IdentityWorkbenchFocusRequest,
  type PaperTabItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { CliWorkbench } from "@hikoo-core/ai-weaver-ui/terminal";
import { t } from "./i18n.js";
import { CloneMaterialDrawer } from "./components/CloneMaterialDrawer.js";
import { GitActionDrawer } from "./components/GitActionDrawer.js";
import { HistorianTab } from "./components/HistorianTab.js";
import type { WorkspaceSubTabRequest } from "./components/WorkspaceDetail.js";
import type { WorkspaceHistoryResumeResult } from "./components/WorkspaceHistoryPane.js";
import { WorkspacesTab, type WorkspaceConfirmRequest } from "./components/WorkspacesTab.js";
import {
  cloneResultNotice,
  errorText,
  extractAssociatedIdentities,
  formatByteSize,
  getErrorDetailCode,
  localizeWorkspaceReason,
  worktreeResultNotice,
  type CoreIdentityRef,
  type LibraryTabId,
  type NoticeMessage,
  type ShellFocusPayload,
  type WorkspaceCleanupExecuteResponse,
  type WorkspaceDetailData,
  type WorkspaceListItem,
  type WorkspaceSubTabId,
  type WorktreeLaunchTree,
} from "./library-types.js";

type ActiveDrawer = null | { kind: "clone" | "branch" | "worktree"; seq: number };
type OpenDataChangedPayload = { kind?: string; resourceKind?: string; id?: string };

interface WorkspaceLaunchTarget {
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  identity?: CoreIdentityRef | null;
}

const STANDALONE_ONLY_TABS = new Set<LibraryTabId>(["historian", "identities", "cli-workbench", "settings"]);
const SELF_WRITE_TTL_MS = 1500;
const REFRESH_COALESCE_MS = 80;

function markSelfToken(map: Map<string, number[]>, key: string): void {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  list.push(now + SELF_WRITE_TTL_MS);
  map.set(key, list);
}

function consumeSelfToken(map: Map<string, number[]>, key: string): boolean {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  if (list.length === 0) {
    map.delete(key);
    return false;
  }
  list.shift();
  if (list.length === 0) map.delete(key);
  else map.set(key, list);
  return true;
}

function patchWorkspaceEntries(prev: WorkspaceListItem[], nextDetail: WorkspaceDetailData): WorkspaceListItem[] {
  return prev.map((item) =>
    item.id === nextDetail.id
      ? {
          ...item,
          name: nextDetail.name,
          rootPath: nextDetail.rootPath,
          description: nextDetail.workspace.description,
          archived: nextDetail.archived,
          userTags: nextDetail.userTags,
          cowPolicy: nextDetail.workspace.cowPolicy ?? "auto",
          repoCount: nextDetail.workspace.repos.length,
          worktreeCount: nextDetail.worktrees.length,
          activeSessionCount: nextDetail.activeSessions.length,
          group: nextDetail.group,
          rootMissing: Boolean(nextDetail.rootMissing),
          historianMode: nextDetail.historianEffective?.mode,
          historianEnabled: Boolean(
            nextDetail.historianEffective?.config.enabled ?? nextDetail.workspace.historian?.enabled,
          ),
          historianIdentityId:
            nextDetail.historianEffective?.config.identityId ?? nextDetail.workspace.historian?.identityId,
          historianHarnessId:
            nextDetail.historianEffective?.config.harnessId ?? nextDetail.workspace.historian?.harnessId,
        }
      : item,
  );
}

export function LibraryApp() {
  const historianEnabled = isHistorianFeatureEnabled();
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const tier = useViewportTier();
  const { preferences } = useUiPreferences();

  const [embedded, setEmbedded] = useState(() => isEmbeddedHash(window.location.hash));
  const [activeTab, setActiveTab] = useState<LibraryTabId>("workspaces");
  const [entries, setEntries] = useState<WorkspaceListItem[]>([]);
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<WorkspaceDetailData | undefined>();
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [requestedSubTab, setRequestedSubTab] = useState<WorkspaceSubTabRequest | null>(null);
  const [revealSeq, setRevealSeq] = useState(0);
  const [createRequestSeq, setCreateRequestSeq] = useState(0);
  const [discardSignal, setDiscardSignal] = useState(0);
  const [filesRefreshSeq, setFilesRefreshSeq] = useState(0);
  const [historianRefreshSeq, setHistorianRefreshSeq] = useState(0);
  const [knowledgeRefreshSeq, setKnowledgeRefreshSeq] = useState(0);
  const [latestDistillJob, setLatestDistillJob] = useState<HistorianJobSnapshot | null>(null);

  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusIsError, setStatusIsError] = useState(false);
  const statusIsErrorRef = useRef(false);
  const [drawer, setDrawer] = useState<ActiveDrawer>(null);
  const [launchModal, setLaunchModal] = useState<{ open: boolean; target: WorkspaceLaunchTarget } | null>(null);
  const [cliRunningCount, setCliRunningCount] = useState(0);
  const [cliFocusTerminalId, setCliFocusTerminalId] = useState<string | null>(null);
  const [unregisterTarget, setUnregisterTarget] = useState<{ id: string; name: string; rootMissing?: boolean } | null>(null);
  const [unregisterBusy, setUnregisterBusy] = useState(false);
  const [archivingWorkspaceId, setArchivingWorkspaceId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{ req: WorkspaceConfirmRequest; open: boolean } | null>(null);
  const [cleanupReceipt, setCleanupReceipt] = useState<{
    workspaceName: string;
    res: WorkspaceCleanupExecuteResponse;
  } | null>(null);
  const pendingArchiveCleanupWsRef = useRef<string | null>(null);

  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;
  const workspacesDirtyRef = useRef<{ dirty: boolean; modeLabel: string }>({ dirty: false, modeLabel: "" });
  const historianDirtyRef = useRef(false);
  const loadedOnceRef = useRef(false);
  const pendingFocusRef = useRef<ShellFocusPayload | null>(null);
  const drawerSeqRef = useRef(0);
  const subTabSeqRef = useRef(0);
  const showSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const selfWorkspaceWritesRef = useRef<Map<string, number[]>>(new Map());
  const selfHistorianWritesRef = useRef<Map<string, number[]>>(new Map());
  const refreshTimerRef = useRef<number | null>(null);
  const lastPanelFocusRef = useRef<HTMLElement | null>(null);
  const wasModalOpenRef = useRef(false);

  const modalOpen =
    drawer !== null ||
    unregisterTarget !== null ||
    Boolean(confirmState?.open);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  useEffect(() => {
    const sync = () => setEmbedded(isEmbeddedHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (embedded && STANDALONE_ONLY_TABS.has(activeTab)) {
      setActiveTab("workspaces");
    }
  }, [activeTab, embedded]);

  useEffect(() => {
    if (modalOpen) {
      wasModalOpenRef.current = true;
      const selector = confirmState?.open
        ? ".sp-confirm-actions button"
        : ".paper-drawer input:not([readonly]), .paper-drawer select, .paper-drawer .sp-form-actions button";
      document.querySelector<HTMLElement>(selector)?.focus();
    } else if (wasModalOpenRef.current) {
      wasModalOpenRef.current = false;
      const prev = lastPanelFocusRef.current;
      if (prev?.isConnected) prev.focus();
    }
  }, [confirmState?.open, modalOpen]);

  const setStatus = useCallback((text: string, isError = false) => {
    if (!text && !isError) {
      if (!statusIsErrorRef.current) return;
      statusIsErrorRef.current = false;
      setStatusMessage("");
      setStatusIsError(false);
      return;
    }
    statusIsErrorRef.current = isError;
    setStatusMessage(text);
    setStatusIsError(isError);
  }, []);

  const handleWorkspacesDirtyChange = useCallback((dirty: boolean, modeLabel: string) => {
    workspacesDirtyRef.current = { dirty, modeLabel };
  }, []);

  const handleHistorianDirtyChange = useCallback((dirty: boolean) => {
    historianDirtyRef.current = dirty;
  }, []);

  const requestConfirm = useCallback((req: WorkspaceConfirmRequest) => {
    setConfirmState({ req, open: true });
  }, []);

  const guardWorkspacesDirtyThen = useCallback(
    (action: () => void) => {
      if (activeTabRef.current === "workspaces" && workspacesDirtyRef.current.dirty) {
        const label = workspacesDirtyRef.current.modeLabel || t("library.tab.workspaces", "工作区");
        requestConfirm({
          title: t("library.confirm.discardTabTitle", "放弃「{label}」未保存内容？", { label }),
          text: t("library.confirm.discardTabText", "当前工作区表单中存在未保存改动，离开将放弃修改，确定继续吗？"),
          confirmLabel: t("library.action.discardLeave", "放弃并离开"),
          danger: true,
          onConfirm: () => {
            workspacesDirtyRef.current = { dirty: false, modeLabel: "" };
            setDiscardSignal((n) => n + 1);
            action();
          },
        });
        return;
      }
      if (activeTabRef.current === "historian" && historianDirtyRef.current) {
        const label = t("library.historian.defaultIdentityBtn", "默认身份");
        requestConfirm({
          title: t("library.confirm.discardTabTitle", "放弃「{label}」未保存内容？", { label }),
          text: t("library.confirm.discardHistorianText", "当前默认忆庭身份设置尚未保存，离开将放弃修改，确定继续吗？"),
          confirmLabel: t("library.action.discardLeave", "放弃并离开"),
          danger: true,
          onConfirm: () => {
            historianDirtyRef.current = false;
            setDiscardSignal((n) => n + 1);
            action();
          },
        });
        return;
      }
      action();
    },
    [requestConfirm],
  );

  const show = useCallback(
    async (id: string): Promise<WorkspaceDetailData | undefined> => {
      if (!bridge || !id) return undefined;
      if (selectedRef.current !== id || detailRef.current?.id !== id) {
        selectedRef.current = id;
        setSelected(id);
        setDetail(undefined);
      }
      const seq = ++showSeqRef.current;
      setDetailLoading(true);
      try {
        const nextDetail = await bridge.invoke<WorkspaceDetailData>("workspaces.get", { workspaceId: id });
        if (seq !== showSeqRef.current) return undefined;
        selectedRef.current = id;
        setSelected(id);
        setDetail(nextDetail);
        setDetailLoading(false);
        setEntries((prev) => patchWorkspaceEntries(prev, nextDetail));
        setLastSync(new Date());
        setStatus("", false);
        return nextDetail;
      } catch (err) {
        if (seq !== showSeqRef.current) return undefined;
        setDetailLoading(false);
        const message = errorText(err);
        setStatus(message, true);
        toast.push({ tone: "error", text: message });
        return undefined;
      }
    },
    [bridge, setStatus, toast],
  );

  const refresh = useCallback(
    async (options: { nextSelected?: string; keepNotice?: boolean; canSelectNext?: () => boolean } = {}) => {
      if (!bridge) return;
      const canApplyNext = () =>
        options.nextSelected !== undefined && (!options.canSelectNext || options.canSelectNext());
      if (canApplyNext() && !options.nextSelected) {
        selectedRef.current = "";
        setSelected("");
        setDetail(undefined);
        setDetailLoading(false);
      }
      const seq = ++refreshSeqRef.current;
      setListLoading(true);
      try {
        const result = await bridge.invoke<{ workspaces: WorkspaceListItem[]; issues: unknown[] }>("workspaces.list");
        if (seq !== refreshSeqRef.current) return;
        setEntries(result.workspaces);
        setListLoading(false);
        setLastSync(new Date());
        if (result.issues.length) {
          setStatus(`有 ${result.issues.length} 个工作区登记文件读取异常`, true);
        } else {
          setStatus("", false);
        }
        loadedOnceRef.current = true;
        setLoadedOnce(true);
        const pendingFocus = pendingFocusRef.current;
        pendingFocusRef.current = null;
        const preferred =
          pendingFocus?.workspaceId ??
          (canApplyNext() ? options.nextSelected : selectedRef.current);
        const fallbackVisible = result.workspaces.find((w) => !w.archived);
        const targetId =
          preferred && result.workspaces.some((w) => w.id === preferred)
            ? preferred
            : (fallbackVisible?.id ?? "");
        if (targetId) {
          await show(targetId);
        } else {
          showSeqRef.current += 1;
          selectedRef.current = "";
          setSelected("");
          setDetail(undefined);
          setDetailLoading(false);
          setDrawer(null);
        }
      } catch (err) {
        if (seq !== refreshSeqRef.current) return;
        setListLoading(false);
        setLoadedOnce(true);
        const message = errorText(err);
        setStatus(message, true);
        toast.push({ tone: "error", text: message });
      }
    },
    [bridge, setStatus, show, toast],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshRef.current({ keepNotice: true });
    }, REFRESH_COALESCE_MS);
  }, []);

  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    },
    [],
  );

  useUiEvent<OpenDataChangedPayload>("opendata.changed", (payload) => {
    if (payload?.kind === "user-tags") {
      if (payload.resourceKind === "identity") {
        if (historianEnabled) setHistorianRefreshSeq((n) => n + 1);
      } else if (payload.resourceKind === "workspace") {
        if (payload.id && consumeSelfToken(selfWorkspaceWritesRef.current, `tags:${payload.id}`)) {
          return;
        }
        scheduleRefresh();
      }
      return;
    }
    if (payload?.kind === "identity") {
      if (historianEnabled) setHistorianRefreshSeq((n) => n + 1);
      return;
    }
    if (payload?.kind && payload.kind !== "workspace") return;
    if (historianEnabled) setHistorianRefreshSeq((n) => n + 1);
    if (payload?.kind === "workspace" && payload.id && consumeSelfToken(selfWorkspaceWritesRef.current, payload.id)) {
      return;
    }
    scheduleRefresh();
  });

  useUiEvent<{ visible?: boolean }>("shell.visibility", (payload) => {
    if (!payload?.visible || !loadedOnceRef.current) return;
    if (workspacesDirtyRef.current.dirty) return;
    void refreshRef.current({ keepNotice: true });
    if (historianEnabled) setHistorianRefreshSeq((n) => n + 1);
  });

  useUiEvent<{
    workspaceId?: string;
    workspaceChanged?: boolean;
    filesChanged?: boolean;
    removed?: boolean;
    tagsChanged?: boolean;
    historianChanged?: boolean;
    jobId?: string;
    status?: "completed" | "failed";
    entriesCount?: number;
    error?: string;
    distillJob?: HistorianJobSnapshot;
  }>("hikoo.library-of-ai.changed", (payload) => {
    if (payload?.distillJob) {
      if (historianEnabled) setLatestDistillJob(payload.distillJob);
      return;
    }
    if (payload?.filesChanged) {
      if (!payload.workspaceId || payload.workspaceId === selectedRef.current) {
        setFilesRefreshSeq((n) => n + 1);
      }
      if (!payload.workspaceChanged && !payload.tagsChanged && !payload.historianChanged) {
        return;
      }
    }
    if (payload?.removed) {
      if (payload.workspaceId && pendingArchiveCleanupWsRef.current === payload.workspaceId) {
        return;
      }
      void refreshRef.current({
        nextSelected: payload.workspaceId === selectedRef.current ? "" : selectedRef.current,
        keepNotice: true,
      });
      return;
    }
    if ((payload?.workspaceChanged || payload?.tagsChanged) && !payload?.historianChanged) {
      if (payload.workspaceId && consumeSelfToken(selfWorkspaceWritesRef.current, payload.workspaceId)) {
        return;
      }
      scheduleRefresh();
      return;
    }
    if (!payload?.historianChanged) return;
    if (!historianEnabled) return;
    if (payload.status === "completed") {
      setStatus(
        t("library.status.historianDone", "忆庭沉淀已完成，新增 {count} 份开放 Markdown 知识文档。", {
          count: payload.entriesCount ?? 0,
        }),
        Boolean(payload.error),
      );
      setKnowledgeRefreshSeq((n) => n + 1);
      void refreshRef.current({ keepNotice: true });
      return;
    }
    if (payload.status === "failed") {
      setStatus(
        t("library.status.historianFailed", "忆庭沉淀失败：{error}", {
          error: payload.error || t("library.err.historianUnavailable", "忆庭当前不可启动，请稍后重试。"),
        }),
        true,
      );
      return;
    }
    if (!payload.workspaceId) {
      if (
        consumeSelfToken(selfHistorianWritesRef.current, "entry") ||
        consumeSelfToken(selfHistorianWritesRef.current, "identity")
      ) {
        return;
      }
      setHistorianRefreshSeq((n) => n + 1);
      setKnowledgeRefreshSeq((n) => n + 1);
    } else if (payload.workspaceId === selectedRef.current) {
      setHistorianRefreshSeq((n) => n + 1);
    }
    void refreshRef.current({ keepNotice: true });
  });

  useUiEvent<{ groupChanged?: boolean; listPrefsChanged?: boolean }>("hikoo.as-ai-has-written.changed", (payload) => {
    if (payload?.groupChanged || payload?.listPrefsChanged) {
      scheduleRefresh();
    }
  });

  const handleNavigateBookmark = useCallback(
    (pageId: "written-groups" | "written-chat" | "written-historian", workspaceId?: string, tab?: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId,
          ...(workspaceId ? { workspaceId } : {}),
          ...(tab ? { tab } : {}),
        })
        .catch((err) =>
          setStatus(
            embeddedRef.current
              ? errorText(err)
              : t("library.status.standaloneHint", "当前为独立窗口，请到主应用对应书签查看。"),
            embeddedRef.current,
          ),
        );
    },
    [bridge, setStatus],
  );

  useUiEvent<ShellFocusPayload>("shell.focus", (payload) => {
    if (!payload) return;
    if (payload.tab === "historian") {
      if (!historianEnabled) return;
      if (embeddedRef.current) {
        guardWorkspacesDirtyThen(() => {
          setActiveTab("workspaces");
          handleNavigateBookmark("written-historian", payload.workspaceId, "knowledge");
        });
        return;
      }
    }
    const rawTab = payload.tab;
    let targetTab: LibraryTabId = "workspaces";
    let nextSubTab: WorkspaceSubTabId | null = null;
    let focusDocs = false;
    let focusCleanup = false;
    let focusExport = false;
    if (
      !embeddedRef.current &&
      rawTab &&
      STANDALONE_ONLY_TABS.has(rawTab as LibraryTabId) &&
      (rawTab !== "historian" || historianEnabled)
    ) {
      targetTab = rawTab as LibraryTabId;
    } else if (rawTab === "files") {
      nextSubTab = "files";
    } else if (rawTab === "docs") {
      nextSubTab = "files";
      focusDocs = true;
    } else if (rawTab === "branches") {
      nextSubTab = "branches";
    } else if (rawTab === "services" || rawTab === "ports") {
      nextSubTab = "services";
    } else if (rawTab === "history" || rawTab === "sessions") {
      nextSubTab = "history";
    } else if (rawTab === "cleanup" || rawTab === "artifacts" || rawTab === "docsMaintenance") {
      nextSubTab = "overview";
      focusCleanup = true;
    } else if (rawTab === "export") {
      nextSubTab = "overview";
      focusExport = true;
    } else if (rawTab === "overview") {
      nextSubTab = "overview";
    }
    guardWorkspacesDirtyThen(() => {
      setActiveTab(targetTab);
      if (nextSubTab) {
        const focusTarget = focusDocs ? "docs" : focusCleanup ? "cleanup" : focusExport ? "export" : undefined;
        const targetWorkspaceId = payload.workspaceId || selectedRef.current || undefined;
        setRequestedSubTab({
          ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
          tab: nextSubTab,
          seq: ++subTabSeqRef.current,
          ...(focusTarget ? { focusTarget } : {}),
        });
      }
      if (payload.workspaceId) {
        if (!loadedOnceRef.current) pendingFocusRef.current = payload;
        else pendingFocusRef.current = null;
        setRevealSeq((n) => n + 1);
        void show(payload.workspaceId);
      }
    });
  });

  const handleTabChange = useCallback(
    (nextId: string) => {
      const next = nextId as LibraryTabId;
      if (next === activeTabRef.current) return;
      if (next === "historian" && !historianEnabled) return;
      if (embeddedRef.current && STANDALONE_ONLY_TABS.has(next)) return;
      guardWorkspacesDirtyThen(() => setActiveTab(next));
    },
    [guardWorkspacesDirtyThen, historianEnabled],
  );

  const handleSelectWorkspace = useCallback(
    (id: string) => {
      void show(id);
    },
    [show],
  );

  const handleCreatedWorkspace = useCallback(
    async (savedId: string, title: string, isStillActive?: () => boolean) => {
      const stillActive = () => !isStillActive || isStillActive();
      setStatus(t("library.ws.created", "工作区「{title}」已创建。", { title }));
      if (!stillActive()) {
        await refresh({ keepNotice: true });
        return;
      }
      setActiveTab("workspaces");
      await refresh({ nextSelected: savedId, canSelectNext: stillActive });
    },
    [refresh, setStatus],
  );

  const handleOpenHistorian = useCallback(
    (id: string) => {
      if (!historianEnabled) return;
      guardWorkspacesDirtyThen(() => {
        if (embeddedRef.current) {
          handleNavigateBookmark("written-historian", id, "config");
          return;
        }
        void (async () => {
          if (selectedRef.current !== id || !detailRef.current) {
            await show(id);
          }
          setActiveTab("historian");
        })();
      });
    },
    [guardWorkspacesDirtyThen, handleNavigateBookmark, historianEnabled, show],
  );

  const handleRemoveWorktree = useCallback(
    (workspaceId: string, memberId: string, repoId: string, subagent = false) => {
      if (!bridge) return;
      requestConfirm({
        title: t("library.confirm.removeWorktreeTitle", "移除工作树 {member} / {repo}？", {
          member: memberId,
          repo: repoId,
        }),
        text: subagent
          ? t(
              "library.confirm.removeSubagentWorktreeText",
              "将回收该多身份子 Agent 的临时检出目录，Git 分支与原始仓库均会保留；若子 Agent 仍在运行或存在未提交改动将自动阻止。",
            )
          : t(
              "library.confirm.removeMemberWorktreeText",
              "将删除该成员的检出目录，Git 分支与原始仓库均会保留；若存在运行中会话或未提交改动将自动阻止。",
            ),
        confirmLabel: t("library.action.removeWorktree", "移除工作树"),
        danger: true,
        onConfirm: () => {
          void (async () => {
            try {
              await bridge.invoke("worktrees.remove", { workspaceId, memberId, repoId });
              const msg = t("library.status.worktreeRemoved", "已移除工作树 {member} / {repo}。", {
                member: memberId,
                repo: repoId,
              });
              setStatus(msg);
              toast.push({ tone: "ok", text: msg, sound: "thud" });
              await refresh({ nextSelected: workspaceId });
            } catch (err) {
              const message = errorText(err);
              setStatus(message, true);
              toast.push({ tone: "error", text: message });
            }
          })();
        },
      });
    },
    [bridge, refresh, requestConfirm, setStatus, toast],
  );

  const refreshActionDetail = (workspaceId: string) => {
    if (selectedRef.current !== workspaceId) return;
    void refresh({ nextSelected: workspaceId });
  };

  const handleNavigateGroup = useCallback(
    (id: string) => handleNavigateBookmark("written-groups", id),
    [handleNavigateBookmark],
  );
  const handleNavigateChat = useCallback(
    (id: string) => handleNavigateBookmark("written-chat", id),
    [handleNavigateBookmark],
  );
  const handleNavigateRelay = useCallback(
    (id: string) => handleNavigateBookmark("written-chat", id, "relay"),
    [handleNavigateBookmark],
  );
  const handleNavigateResumeSeat = useCallback(
    (workspaceId: string, memberId: string, recordId?: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-chat",
          workspaceId,
          itemId: memberId,
          tab: "resume-seat",
          ...(recordId ? { intentId: recordId } : {}),
        })
        .catch((err) =>
          setStatus(
            embeddedRef.current
              ? errorText(err)
              : t("library.history.standaloneSeatHint", "请在 Hikoo 项目组页接管席位"),
            embeddedRef.current,
          ),
        );
    },
    [bridge, setStatus],
  );
  const handleOpenBranchDrawer = useCallback(() => {
    setDrawer({ kind: "branch", seq: ++drawerSeqRef.current });
  }, []);
  const handleOpenWorktreeDrawer = useCallback(() => {
    setDrawer({ kind: "worktree", seq: ++drawerSeqRef.current });
  }, []);
  const handleOpenCloneDrawer = useCallback(() => {
    setDrawer({ kind: "clone", seq: ++drawerSeqRef.current });
  }, []);
  const handleLaunchWorkspace = useCallback(
    (workspaceId: string, workspaceName: string, rootPath: string, identity?: CoreIdentityRef) => {
      setLaunchModal({
        open: true,
        target: {
          workspaceId,
          workspaceName,
          cwd: rootPath,
          ...(identity ? { identity } : {}),
        },
      });
    },
    [],
  );
  const handleLaunchWorktree = useCallback((workspaceId: string, workspaceName: string, tree: WorktreeLaunchTree) => {
    setLaunchModal({
      open: true,
      target: {
        workspaceId,
        workspaceName: `${workspaceName} · ${tree.repoId} (${tree.branch})`,
        cwd: tree.path,
      },
    });
  }, []);
  const handleBeforeSaveWorkspace = useCallback((workspaceId: string) => {
    markSelfToken(selfWorkspaceWritesRef.current, workspaceId);
  }, []);
  const handleSaveWorkspaceFailed = useCallback((workspaceId: string) => {
    consumeSelfToken(selfWorkspaceWritesRef.current, workspaceId);
  }, []);
  const handleSavedWorkspace = useCallback(
    (updated: WorkspaceDetailData) => {
      setEntries((prev) => patchWorkspaceEntries(prev, updated));
      if (selectedRef.current === updated.id) {
        showSeqRef.current += 1;
        setDetail(updated);
      }
      setLastSync(new Date());
      const savedMsg = t("library.toast.saved", "工作区配置已保存。");
      setStatus(savedMsg);
      toast.push({ tone: "ok", text: savedMsg, sound: "knock" });
      setHistorianRefreshSeq((n) => n + 1);
    },
    [setStatus, toast],
  );
  const handleSelectWorkspaceSimple = useCallback((id: string) => {
    void show(id);
  }, [show]);
  const handleRefreshSelected = useCallback(() => {
    if (selectedRef.current) void refresh({ nextSelected: selectedRef.current });
  }, [refresh]);
  const handleExported = useCallback((count: number) => {
    setStatus(`已安全导出 ${count} 个文件。`);
  }, [setStatus]);
  const handleConsumeSubTabRequest = useCallback((seq: number) => {
    setRequestedSubTab((prev) => (prev?.seq === seq ? null : prev));
  }, []);
  const handleBeforeArchiveCleanup = useCallback((workspaceId: string) => {
    pendingArchiveCleanupWsRef.current = workspaceId;
  }, []);
  const handleArchiveCleanupAborted = useCallback((workspaceId: string) => {
    if (pendingArchiveCleanupWsRef.current === workspaceId) {
      pendingArchiveCleanupWsRef.current = null;
    }
  }, []);
  const handleCleaned = useCallback(
    (receipt?: { workspaceName: string; res: WorkspaceCleanupExecuteResponse }) => {
      if (receipt) {
        setCleanupReceipt(receipt);
        return;
      }
      pendingArchiveCleanupWsRef.current = null;
      void refresh({ nextSelected: "" });
    },
    [refresh],
  );
  const handleDismissCleanupReceipt = useCallback(() => {
    setCleanupReceipt(null);
    pendingArchiveCleanupWsRef.current = null;
    void refresh({ nextSelected: "" });
  }, [refresh]);
  const handleHistorianChanged = useCallback(() => {
    void refresh({ keepNotice: true });
  }, [refresh]);
  const handleRequestUnregister = useCallback((workspace: { id: string; name: string; rootMissing?: boolean }) => {
    setUnregisterTarget(workspace);
  }, []);
  const handleConfirmUnregister = useCallback(async () => {
    if (!bridge || !unregisterTarget || unregisterBusy) return;
    setUnregisterBusy(true);
    try {
      await bridge.invoke("workspaces.unregister", { workspaceId: unregisterTarget.id });
      const label = unregisterTarget.rootMissing ? "已移除失效登记" : "已取消工作区登记";
      const msg = `${label}「${unregisterTarget.name}」（未删除本机磁盘目录）。`;
      setUnregisterTarget(null);
      setStatus(msg);
      toast.push({ tone: "ok", title: label, text: msg, sound: "thud" });
      await refresh({ nextSelected: "" });
    } catch (err) {
      const msg = errorText(err);
      setUnregisterTarget(null);
      setStatus(msg, true);
      toast.push({ tone: "error", title: "无法移除工作区登记", text: msg });
    } finally {
      setUnregisterBusy(false);
    }
  }, [bridge, refresh, setStatus, toast, unregisterBusy, unregisterTarget]);

  const handleResumedWorkbench = useCallback(
    (result: WorkspaceHistoryResumeResult) => {
      if (result.mode !== "embedded") {
        const msg = t("library.launch.externalDone", "已在外部终端打开「{name}」。", { name: result.label });
        setStatus(msg);
        toast.push({ tone: "ok", text: msg, sound: "knock" });
        return;
      }
      if (!embeddedRef.current) {
        if (result.terminalId) setCliFocusTerminalId(result.terminalId);
        setActiveTab("cli-workbench");
      } else {
        void bridge
          ?.invoke("shell.navigate", {
            pageId: "cli-workbench",
            ...(result.terminalId ? { itemId: result.terminalId } : {}),
          })
          .catch(() => undefined);
      }
    },
    [bridge, setStatus, toast],
  );

  const libraryEmpty = lastSync !== null && entries.length === 0;
  const guide = useProgressiveGuideState("hikoo.guide.library", libraryEmpty);
  const embeddedGuideButton = useMemo(
    () => (embedded ? <GuideTriggerButton open={guide.open} onToggle={guide.toggle} attention={libraryEmpty} /> : null),
    [embedded, guide.open, guide.toggle, libraryEmpty],
  );

  const allUserTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of entries) {
      for (const raw of item.userTags ?? []) {
        const tag = raw.trim();
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"))
      .map(([tag]) => tag);
  }, [entries]);

  const executeToggleArchiveWorkspace = useCallback(
    async (
      target: { id: string; name: string; archived: boolean; hasGroup: boolean },
      stopActive = false,
    ) => {
      if (!bridge) return;
      const nextArchived = !target.archived;
      setArchivingWorkspaceId(target.id);
      markSelfToken(selfWorkspaceWritesRef.current, target.id);
      try {
        const updated = await bridge.invoke<WorkspaceDetailData>("workspaces.update", {
          workspaceId: target.id,
          archived: nextArchived,
          ...(nextArchived && stopActive ? { stopActive: true } : {}),
        });
        setEntries((prev) => patchWorkspaceEntries(prev, updated));
        if (selectedRef.current === updated.id) {
          setDetail(updated);
        }
        setLastSync(new Date());
        const hasGroup = Boolean(updated.group || target.hasGroup);
        const msg = nextArchived
          ? hasGroup
            ? t("library.ws.archivedDoneWithGroup", "已归档工作区「{name}」，并同步归档关联项目组。", { name: updated.name })
            : t("library.ws.archivedDone", "已归档工作区「{name}」。", { name: updated.name })
          : hasGroup
            ? t("library.ws.unarchivedDoneWithGroup", "已恢复工作区「{name}」，并同步恢复关联项目组。", { name: updated.name })
            : t("library.ws.unarchivedDone", "已取消归档工作区「{name}」。", { name: updated.name });
        setStatus(msg);
        toast.push({ tone: "ok", text: msg });
      } catch (err) {
        consumeSelfToken(selfWorkspaceWritesRef.current, target.id);
        const code = getErrorDetailCode(err);
        if (nextArchived && !stopActive && (code === "WORKSPACE_ACTIVE_SESSIONS" || code === "RELAY_ACTIVE")) {
          requestConfirm({
            title: t("library.ws.archiveStopActiveTitle", "停止活跃会话并归档？"),
            text: t(
              "library.ws.archiveStopActiveText",
              "工作区「{name}」当前存在运行中的会话或接力任务。确认后将先停止相关会话与托管服务，再将工作区只读收起（绝不删除磁盘文件）。",
              { name: target.name },
            ),
            confirmLabel: t("library.ws.archiveStopActiveConfirm", "停止会话并归档"),
            danger: true,
            onConfirm: () => {
              void executeToggleArchiveWorkspace(target, true);
            },
          });
          return;
        }
        const message = errorText(err);
        setStatus(message, true);
        toast.push({ tone: "error", text: message });
      } finally {
        setArchivingWorkspaceId(null);
      }
    },
    [bridge, requestConfirm, setStatus, toast],
  );

  const handleToggleArchiveWorkspace = useCallback(
    async (target: { id: string; name: string; archived: boolean; hasGroup: boolean }) => {
      if (!bridge || archivingWorkspaceId) return;
      await executeToggleArchiveWorkspace(target, false);
    },
    [archivingWorkspaceId, bridge, executeToggleArchiveWorkspace],
  );

  const workspacesContent = useMemo(
    () => (
      <WorkspacesTab
        entries={entries}
        allUserTags={allUserTags}
        archivingWorkspaceId={archivingWorkspaceId}
        selected={selected}
        detail={detail}
        loadedOnce={loadedOnce}
        listLoading={listLoading}
        detailLoading={detailLoading}
        embedded={embedded}
        listHeaderExtra={embeddedGuideButton}
        revealSeq={revealSeq}
        createRequestSeq={createRequestSeq}
        discardSignal={discardSignal}
        requestedSubTab={requestedSubTab}
        onConsumeSubTabRequest={handleConsumeSubTabRequest}
        filesRefreshSeq={filesRefreshSeq}
        onDirtyChange={handleWorkspacesDirtyChange}
        onRequestConfirm={requestConfirm}
        onSelect={handleSelectWorkspace}
        onCreatedWorkspace={handleCreatedWorkspace}
        onToggleArchive={handleToggleArchiveWorkspace}
        onOpenHistorian={historianEnabled ? handleOpenHistorian : undefined}
        onNavigateGroup={handleNavigateGroup}
        onNavigateChat={handleNavigateChat}
        onNavigateRelay={embedded ? handleNavigateRelay : undefined}
        onNavigateResumeSeat={handleNavigateResumeSeat}
        onResumedWorkbench={handleResumedWorkbench}
        onBeforeSave={handleBeforeSaveWorkspace}
        onSaveFailed={handleSaveWorkspaceFailed}
        onSaved={handleSavedWorkspace}
        onRefreshSelected={handleRefreshSelected}
        onUnregister={handleRequestUnregister}
        onLaunchWorkspace={handleLaunchWorkspace}
        onLaunchWorktree={handleLaunchWorktree}
        onRemoveWorktree={handleRemoveWorktree}
        onBranch={handleOpenBranchDrawer}
        onWorktree={handleOpenWorktreeDrawer}
        onClone={handleOpenCloneDrawer}
        onExported={handleExported}
        onBeforeArchiveCleanup={handleBeforeArchiveCleanup}
        onArchiveCleanupAborted={handleArchiveCleanupAborted}
        onCleaned={handleCleaned}
        onStatus={setStatus}
      />
    ),
    [
      allUserTags,
      archivingWorkspaceId,
      createRequestSeq,
      detail,
      discardSignal,
      embedded,
      embeddedGuideButton,
      entries,
      filesRefreshSeq,
      handleArchiveCleanupAborted,
      handleBeforeArchiveCleanup,
      handleBeforeSaveWorkspace,
      handleCleaned,
      handleConsumeSubTabRequest,
      handleCreatedWorkspace,
      handleExported,
      handleLaunchWorkspace,
      handleLaunchWorktree,
      handleNavigateChat,
      handleNavigateGroup,
      handleNavigateRelay,
      handleNavigateResumeSeat,
      handleOpenBranchDrawer,
      handleOpenCloneDrawer,
      handleOpenHistorian,
      historianEnabled,
      handleOpenWorktreeDrawer,
      handleRefreshSelected,
      handleRemoveWorktree,
      handleRequestUnregister,
      handleResumedWorkbench,
      handleSaveWorkspaceFailed,
      handleSavedWorkspace,
      handleSelectWorkspace,
      handleToggleArchiveWorkspace,
      handleWorkspacesDirtyChange,
      requestConfirm,
      requestedSubTab,
      revealSeq,
      selected,
      setStatus,
      loadedOnce,
      listLoading,
      detailLoading,
    ],
  );

  const handleBeforeHistorianWrite = useCallback((kind: "entry" | "identity") => {
    markSelfToken(selfHistorianWritesRef.current, kind);
  }, []);
  const handleHistorianWriteFailed = useCallback((kind: "entry" | "identity") => {
    consumeSelfToken(selfHistorianWritesRef.current, kind);
  }, []);

  const [workbenchFocus, setWorkbenchFocus] = useState<IdentityWorkbenchFocusRequest | null>(null);
  const workbenchFocusSeqRef = useRef(0);
  const handleOpenIdentityScan = useCallback(() => {
    setActiveTab("identities");
    setWorkbenchFocus({ seq: ++workbenchFocusSeqRef.current, scan: true });
  }, []);

  const historianActive = activeTab === "historian";
  const historianContent = useMemo(
    () => (
      <HistorianTab
        active={historianActive}
        entries={entries}
        selected={selected}
        detail={detail}
        refreshSeq={historianRefreshSeq}
        knowledgeRefreshSeq={knowledgeRefreshSeq}
        latestDistillJob={latestDistillJob}
        onSelectWorkspace={handleSelectWorkspaceSimple}
        onStatus={setStatus}
        onChanged={handleHistorianChanged}
        onBeforeWrite={handleBeforeHistorianWrite}
        onWriteFailed={handleHistorianWriteFailed}
        onDirtyChange={handleHistorianDirtyChange}
        discardSignal={discardSignal}
        onScanEngines={handleOpenIdentityScan}
      />
    ),
    [
      detail,
      discardSignal,
      entries,
      handleBeforeHistorianWrite,
      handleHistorianChanged,
      handleHistorianDirtyChange,
      handleHistorianWriteFailed,
      handleOpenIdentityScan,
      handleSelectWorkspaceSimple,
      historianActive,
      historianRefreshSeq,
      knowledgeRefreshSeq,
      latestDistillJob,
      selected,
      setStatus,
    ],
  );

  const handleHarnessesChanged = useCallback(() => {
    if (historianEnabled) setHistorianRefreshSeq((n) => n + 1);
  }, [historianEnabled]);

  const handleIdentityLaunched = useCallback(
    (result: IdentityQuickLaunchResult) => {
      if (result.mode === "desktop") {
        const name = result.identityName || result.identityRef.identity || result.identityRef.harness || "Desktop";
        setStatus(
          result.directoryApplied === false
            ? t("library.launch.desktopMainDone", "已打开「{name}」原生桌面端主窗口（该桌面端暂不支持直接定位工作目录）。", { name })
            : t("library.launch.desktopDone", "已在原生桌面端打开「{name}」。", { name }),
        );
        return;
      }
      if (result.mode !== "embedded") {
        setStatus(
          t("library.launch.externalDone", "已在外部终端打开「{name}」。", {
            name: result.identityName || result.identityRef.identity || result.identityRef.harness || "CLI",
          }),
        );
        return;
      }
      if (!embeddedRef.current) {
        if (result.terminalId) setCliFocusTerminalId(result.terminalId);
        setActiveTab("cli-workbench");
      } else {
        void bridge
          ?.invoke("shell.navigate", {
            pageId: "cli-workbench",
            ...(result.terminalId ? { itemId: result.terminalId } : {}),
          })
          .catch(() => undefined);
      }
    },
    [bridge, setStatus],
  );

  const identitiesContent = useMemo(
    () => (
      <div className="library-tab-body">
        <IdentityWorkbench
          surface="standalone"
          active={activeTab === "identities"}
          focusRequest={workbenchFocus}
          onLaunched={handleIdentityLaunched}
          onChanged={handleHarnessesChanged}
        />
      </div>
    ),
    [activeTab, handleHarnessesChanged, handleIdentityLaunched, workbenchFocus],
  );
  const cliWorkbenchContent = useMemo(
    () => (
      <div className="library-tab-body library-tab-body--cli">
        <CliWorkbench
          surface="standalone"
          active={activeTab === "cli-workbench"}
          focusTerminalId={cliFocusTerminalId}
          onRunningCountChange={setCliRunningCount}
        />
      </div>
    ),
    [activeTab, cliFocusTerminalId],
  );
  const settingsContent = useMemo(() => <StandaloneSettingsPanel />, []);

  const hasWorktree = entries.some((item) => (item.worktreeCount ?? 0) > 0);
  const hasHistorian = entries.some((item) => item.historianEnabled);

  const guideSteps = useMemo<GuideStep[]>(
    () => [
      {
        id: "workspace",
        title: t("library.guide.s.wsTitle", "登记项目文件夹（工作区）"),
        detail: t(
          "library.guide.s.wsDetail",
          "选择项目所在的文件夹并关联代码仓库；不改你的代码，只会在里面加一个 .hikoo 目录记录设置。",
        ),
        status: entries.length > 0 ? "ready" : "pending",
        actionLabel: t("library.guide.s.wsAction", "登记工作区"),
        onAction: () => {
          setActiveTab("workspaces");
          setCreateRequestSeq((n) => n + 1);
        },
      },
      {
        id: "worktree",
        title: t("library.guide.s.wtTitle", "给每个任务开独立副本"),
        detail: t(
          "library.guide.s.wtDetail",
          "为每个任务或每个 AI 单独开一份代码副本（基于 Git 分支），几个 AI 同时改代码也不会互相冲突。",
        ),
        status: hasWorktree ? "ready" : "pending",
        actionLabel: t("library.guide.s.wtAction", "前往分支与副本"),
        onAction: () => {
          setActiveTab("workspaces");
          setRevealSeq((n) => n + 1);
          setRequestedSubTab({ tab: "branches", seq: ++subTabSeqRef.current });
        },
      },
      ...(historianEnabled
        ? [
            {
              id: "historian",
              title: t("library.guide.s.histTitle", "让 AI 忆庭整理项目知识"),
              detail: t(
                "library.guide.s.histDetail",
                "挑出有价值的讨论或代码提交，让 AI 提炼成 Markdown 项目文档，方便以后查阅和复用。",
              ),
              status: hasHistorian ? ("ready" as const) : ("pending" as const),
              actionLabel: embedded
                ? t("library.guide.s.histActionEmbedded", "前往知识库书签 ↗")
                : t("library.guide.s.histAction", "前往忆庭与知识"),
              onAction: () => {
                if (embeddedRef.current) {
                  guardWorkspacesDirtyThen(() =>
                    handleNavigateBookmark("written-historian", selectedRef.current || undefined, "config"),
                  );
                  return;
                }
                handleTabChange("historian");
              },
            },
          ]
        : []),
    ],
    [embedded, entries.length, guardWorkspacesDirtyThen, handleNavigateBookmark, handleTabChange, hasHistorian, hasWorktree, historianEnabled, locale],
  );

  const guideBand = guide.open ? (
    <ProgressiveGuidePanel
      storageKey="hikoo.guide.library"
      title={t("library.guide.title", "友AI之馆 · 速查指引")}
      subtitle={
        historianEnabled
          ? t("library.guide.sub", "管理你的项目文件夹，给每个任务开独立的代码副本，并把项目知识整理成文档。")
          : t("library.guide.subNoHistorian", "管理你的项目文件夹，给每个任务开独立的代码副本。")
      }
      open={guide.open}
      onOpenChange={guide.setOpen}
      hideCollapsedBar
      compact
      questions={[]}
      steps={guideSteps}
    />
  ) : null;

  const tabs = useMemo<PaperTabItem[]>(
    () => [
      { id: "workspaces", label: t("library.tab.workspaces", "工作区"), content: <>{activeTab === "workspaces" ? guideBand : null}{workspacesContent}</> },
      ...(historianEnabled
        ? [{ id: "historian", label: t("library.tab.historian", "忆庭与知识"), align: "end" as const, standaloneOnly: true, content: <>{activeTab === "historian" ? guideBand : null}{historianContent}</> }]
        : []),
      { id: "identities", label: t("library.tab.identities", "身份"), align: "end", standaloneOnly: true, content: <>{activeTab === "identities" ? guideBand : null}{identitiesContent}</> },
      {
        id: "cli-workbench",
        label: t("library.tab.cliWorkbench", "CLI 工作台"),
        badge: cliRunningCount > 0 ? cliRunningCount : undefined,
        align: "end",
        standaloneOnly: true,
        content: cliWorkbenchContent,
      },
      { id: "settings", label: t("library.tab.settings", "设置"), align: "end", standaloneOnly: true, content: <>{activeTab === "settings" ? guideBand : null}{settingsContent}</> },
    ],
    [activeTab, cliRunningCount, cliWorkbenchContent, guideBand, historianContent, historianEnabled, identitiesContent, locale, settingsContent, workspacesContent],
  );

  const launchAssociatedIdentities = useMemo(
    () =>
      detail && (!launchModal?.target.workspaceId || detail.id === launchModal.target.workspaceId)
        ? extractAssociatedIdentities(detail)
        : [],
    [detail, launchModal?.target.workspaceId],
  );
  const preferredIdentityRefs = useMemo(
    () => launchAssociatedIdentities.map((item) => item.ref),
    [launchAssociatedIdentities],
  );

  return (
    <main className="library-root" id="library-page" data-dialog-inert-root="">
      <section
        className="library-shell"
        id="panel"
        onFocusCapture={(event) => {
          if (!modalOpen && event.target instanceof HTMLElement) {
            lastPanelFocusRef.current = event.target;
          }
        }}
      >
        {embedded ? (
          <div className="library-embedded-panel">
            {guideBand}
            {workspacesContent}
          </div>
        ) : (
          <PaperTabs
            className="library-tabs"
            tabs={tabs}
            activeId={activeTab}
            surface="standalone"
            onChange={handleTabChange}
            ariaLabel={t("library.nav.aria", "友AI之馆分区")}
            trailing={<GuideTriggerButton open={guide.open} onToggle={guide.toggle} attention={libraryEmpty} />}
          />
        )}
        <div className="library-statusbar-wrap">
          <StatusBar
            start={
              <>
                <span>{t("library.status.workspaces", "{count} 个工作区", { count: entries.length })}</span>
                {detail && tier !== "mobile" && <span>{t("library.status.repos", "{count} 仓库", { count: detail.workspace.repos.length })}</span>}
                {detail && tier !== "mobile" && (
                  <span>{t("library.status.worktrees", "{count} worktree", { count: detail.worktrees.length })}</span>
                )}
                {detail && detail.activeSessions.length > 0 && (
                  <span className="sp-statusbar-warn">
                    {t("library.status.sessions", "{count} 活动会话", { count: detail.activeSessions.length })}
                  </span>
                )}
                {statusMessage && (
                  <span
                    className={statusIsError ? "library-status-msg sp-statusbar-warn" : "library-status-msg"}
                    title={statusMessage}
                  >
                    {statusMessage}
                  </span>
                )}
              </>
            }
            end={tier === "mobile" ? undefined : <span className="library-status-end">{t("library.status.endNote", "原有 Git 仓库保持原位")}</span>}
            clock={tier === "mobile" ? null : lastSync}
            clockLabel={t("library.status.syncClock", "同步时间")}
          />
        </div>
      </section>

      <GitActionDrawer
        open={drawer?.kind === "branch" || drawer?.kind === "worktree"}
        openSeq={drawer?.kind === "branch" || drawer?.kind === "worktree" ? drawer.seq : 0}
        worktree={drawer?.kind === "worktree"}
        detail={detail}
        onClose={() => setDrawer(null)}
        onSwitchToCreateBranch={handleOpenBranchDrawer}
        onDone={(workspaceId, wasWorktree, res, createdTree) => {
          setDrawer(null);
          const notice = wasWorktree && res ? worktreeResultNotice(res) : null;
          refreshActionDetail(workspaceId);
          const summary = notice ? notice.title ?? notice.text : wasWorktree ? "已创建成员 worktree。" : "已创建 Git 分支。";
          setStatus(summary);
          if (wasWorktree && createdTree) {
            const wsName =
              (detail?.id === workspaceId ? detail.name : entries.find((e) => e.id === workspaceId)?.name) ?? workspaceId;
            const readySummary = `${createdTree.memberId} / ${createdTree.repoId}（分支 ${createdTree.branch}）已就绪`;
            const toastText = notice?.text ? `${readySummary}。${notice.text}` : readySummary;
            toast.push({
              tone: notice?.tone === "warn" ? "warn" : "ok",
              title: notice?.title ?? "已创建 worktree",
              text: toastText,
              sound: "stamp",
              durationMs: notice?.tone === "warn" ? 7000 : 5500,
              action: {
                label: "立即启动…",
                onClick: () => {
                  const currentDetail = detailRef.current;
                  const liveTree =
                    currentDetail?.id === workspaceId
                      ? currentDetail.worktrees.find(
                          (item) => item.memberId === createdTree.memberId && item.repoId === createdTree.repoId,
                        )
                      : undefined;
                  handleLaunchWorktree(workspaceId, wsName, liveTree ?? createdTree);
                },
              },
            });
          } else {
            toast.push({
              tone: notice?.tone === "warn" ? "warn" : "ok",
              ...(notice?.title ? { title: notice.title } : {}),
              text: notice?.text ?? summary,
              sound: "stamp",
            });
          }
        }}
      />

      <IdentityQuickLaunchDialog
        mode="workspace"
        identity={launchModal?.target.identity ?? undefined}
        workspaceId={launchModal?.target.workspaceId}
        workspaceName={launchModal?.target.workspaceName}
        preferredIdentityRefs={preferredIdentityRefs}
        defaultCwd={launchModal?.target.cwd}
        open={Boolean(launchModal?.open)}
        onClose={() => setLaunchModal((prev) => (prev ? { ...prev, open: false } : null))}
        onExited={() => setLaunchModal((prev) => (prev && !prev.open ? null : prev))}
        onLaunched={handleIdentityLaunched}
      />

      <CloneMaterialDrawer
        open={drawer?.kind === "clone"}
        openSeq={drawer?.kind === "clone" ? drawer.seq : 0}
        detail={detail}
        onClose={() => setDrawer(null)}
        onCloned={(workspaceId, res) => {
          const notice = cloneResultNotice(res);
          refreshActionDetail(workspaceId);
          setStatus(notice.title ?? notice.text);
        }}
      />

      <ConfirmDialog
        open={Boolean(unregisterTarget)}
        title={
          unregisterTarget
            ? unregisterTarget.rootMissing
              ? t("library.confirm.unregisterMissingTitle", "确认移除失效登记「{name}」？", { name: unregisterTarget.name })
              : t("library.confirm.unregisterTitle", "确认取消工作区登记「{name}」？", { name: unregisterTarget.name })
            : undefined
        }
        text={
          unregisterTarget?.rootMissing
            ? t("library.confirm.unregisterMissingText", "仅移除 ~/.hikoo/workspaces 中的失效登记，不会删除任何本机磁盘文件。")
            : t(
                "library.confirm.unregisterText",
                "仅移除全局工作区登记，保留磁盘目录、.hikoo 数据与原始 Git 仓库；若仍绑定项目组，请先在「如AI所书」解绑项目组。",
              )
        }
        confirmLabel={
          unregisterTarget?.rootMissing
            ? t("library.action.removeInvalid", "移除失效登记")
            : t("library.confirm.unregisterBtn", "取消登记")
        }
        cancelLabel={t("library.action.cancel", "取消")}
        danger
        busy={unregisterBusy}
        onCancel={() => {
          if (!unregisterBusy) setUnregisterTarget(null);
        }}
        onConfirm={() => void handleConfirmUnregister()}
      />

      <ConfirmDialog
        open={Boolean(confirmState?.open)}
        title={confirmState?.req.title}
        text={confirmState?.req.text}
        confirmLabel={confirmState?.req.confirmLabel}
        cancelLabel={t("library.action.cancel", "取消")}
        danger={confirmState?.req.danger}
        onCancel={() => setConfirmState((prev) => (prev ? { ...prev, open: false } : null))}
        onExited={() => setConfirmState((prev) => (prev && !prev.open ? null : prev))}
        onConfirm={() => {
          confirmState?.req.onConfirm();
          setConfirmState((prev) => (prev ? { ...prev, open: false } : null));
        }}
      />

      <LightDialog
        open={Boolean(cleanupReceipt)}
        size="sm"
        closeOnBackdrop={false}
        title={t("library.cleanup.doneUnregTitle", "工作区清理完成并已取消登记")}
        onClose={handleDismissCleanupReceipt}
        footer={
          <div className="library-cleanup-dialog-footer">
            <Button size="small" variant="primary" onClick={handleDismissCleanupReceipt}>
              {t("library.cleanup.receiptConfirmClose", "知道了，关闭回执")}
            </Button>
          </div>
        }
      >
        {cleanupReceipt && (
          <div className="library-confirm-risk-box" data-cleanup-unreg-receipt="">
            <p className="library-confirm-risk-lead">
              {t("library.cleanup.doneUnregText", "已将所选内容（含 .hikoo/）移入系统废纸篓，释放约 {size}。", {
                size: formatByteSize(cleanupReceipt.res.freedBytes) || "0 B",
              })}
            </p>
            {cleanupReceipt.res.prunedRepoIds.length > 0 && (
              <p className="library-confirm-risk-lead">
                {t("library.cleanup.prunedRepos", "已同步清理 {count} 条失效仓库登记：{ids}", {
                  count: cleanupReceipt.res.prunedRepoIds.length,
                  ids: cleanupReceipt.res.prunedRepoIds.join(", "),
                })}
              </p>
            )}
            {cleanupReceipt.res.skipped.length > 0 && (
              <div className="library-confirm-risk-section">
                <div className="library-confirm-risk-head">
                  {t("library.files.trashSkippedTitle", "部分条目已跳过")}
                </div>
                <ul className="library-files-skip-list">
                  {cleanupReceipt.res.skipped.map((entry) => (
                    <li key={entry.id}>
                      <span className="sp-mono">{entry.label}</span> ·{" "}
                      {localizeWorkspaceReason(entry.reasonCode, entry.code, entry.reason)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {cleanupReceipt.res.warnings.length > 0 && (
              <div className="library-confirm-risk-section">
                <div className="library-confirm-risk-head">
                  {t("library.artifacts.warningsHead", "提示：")}
                </div>
                <ul className="library-files-skip-list">
                  {cleanupReceipt.res.warnings.map((w, idx) => (
                    <li key={`${idx}-${w}`}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </LightDialog>
    </main>
  );
}
