import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isHistorianFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  DualTagStrip,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  ListDetailLayout,
  PaperDraftCard,
  PopoverPortal,
  WorkbenchList,
  useCardDensity,
  usePaperToast,
  useScrollSnapshot,
  useUiLocale,
  useViewportTier,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  isReducedMotionActive,
  measureCardTargetRect,
  type ActiveFlipGhost,
  type DraftPreview,
  type PendingFlip,
} from "../draft-motion.js";
import { resolveWorkspacesFilterDetailState } from "../../../src/workspace-filter-state.js";
import { t } from "../i18n.js";
import {
  cowPolicyLabel,
  type CoreIdentityRef,
  type Tree,
  type WorkspaceCleanupExecuteResponse,
  type WorkspaceDetailData,
  type WorkspaceListItem,
} from "../library-types.js";
import { WorkspaceCreatePane, type WorkspaceCreatedMeta } from "./WorkspaceCreatePane.js";
import { WorkspaceDetail, type WorkspaceSubTabRequest } from "./WorkspaceDetail.js";
import {
  WorkspaceHistoryReader,
  type WorkspaceHistoryReaderRequest,
  type WorkspaceHistoryResumeResult,
} from "./WorkspaceHistoryPane.js";

function defaultDraftPreview(): DraftPreview {
  return {
    title: t("library.ws.untitled", "未命名工作区"),
    meta: `${t("library.ws.autoId", "自动生成 ID")} · ${t("library.ws.reposCount", "{count} 仓", { count: 0 })}`,
  };
}

export interface WorkspaceConfirmRequest {
  title: string;
  text: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

export interface WorkspacesTabProps {
  entries: readonly WorkspaceListItem[];
  allUserTags?: readonly string[];
  archivingWorkspaceId?: string | null;
  selected: string;
  detail?: WorkspaceDetailData;
  loadedOnce?: boolean;
  listLoading?: boolean;
  detailLoading?: boolean;
  embedded: boolean;
  listHeaderExtra?: ReactNode;
  revealSeq: number;
  createRequestSeq: number;
  discardSignal: number;
  requestedSubTab?: WorkspaceSubTabRequest | null;
  onConsumeSubTabRequest?: (seq: number) => void;
  filesRefreshSeq?: number;
  onDirtyChange: (dirty: boolean, modeLabel: string) => void;
  onRequestConfirm: (req: WorkspaceConfirmRequest) => void;
  onSelect: (id: string, opts?: { reveal?: boolean }) => void;
  onCreatedWorkspace: (id: string, title: string, isStillActive?: () => boolean) => Promise<void>;
  onToggleArchive: (workspace: { id: string; name: string; archived: boolean; hasGroup: boolean }) => Promise<void> | void;
  onOpenHistorian?: (id: string) => void | Promise<void>;
  onNavigateGroup: (id: string) => void;
  onNavigateChat: (id: string) => void;
  onNavigateRelay?: (id: string) => void;
  onNavigateResumeSeat: (workspaceId: string, memberId: string, recordId?: string) => void;
  onResumedWorkbench: (result: WorkspaceHistoryResumeResult) => void;
  onBeforeSave?: (workspaceId: string) => void;
  onSaveFailed?: (workspaceId: string) => void;
  onSaved: (updated: WorkspaceDetailData) => void;
  onRefreshSelected: () => void;
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean }) => void;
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
  onOpenSettings?: () => void;
  onStatus: (text: string, isError?: boolean) => void;
}

function statusKey(item: WorkspaceListItem): "missing" | "active" | "idle" {
  if (item.rootMissing) return "missing";
  if ((item.activeSessionCount ?? 0) > 0) return "active";
  return "idle";
}

export const WorkspacesTab = memo(function WorkspacesTab({
  entries,
  allUserTags = [],
  archivingWorkspaceId = null,
  selected,
  detail,
  loadedOnce = true,
  listLoading = false,
  detailLoading = false,
  embedded,
  listHeaderExtra,
  revealSeq,
  createRequestSeq,
  discardSignal,
  requestedSubTab,
  onConsumeSubTabRequest,
  filesRefreshSeq = 0,
  onDirtyChange,
  onRequestConfirm,
  onSelect,
  onCreatedWorkspace,
  onToggleArchive,
  onOpenHistorian,
  onNavigateGroup,
  onNavigateChat,
  onNavigateRelay,
  onNavigateResumeSeat,
  onResumedWorkbench,
  onBeforeSave,
  onSaveFailed,
  onSaved,
  onRefreshSelected,
  onUnregister,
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
  onOpenSettings,
  onStatus,
}: WorkspacesTabProps) {
  const locale = useUiLocale();
  const tier = useViewportTier();
  const toast = usePaperToast();
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "name" }));
  const [showArchived, setShowArchived] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [createToken, setCreateToken] = useState(0);
  const [draftPreview, setDraftPreview] = useState<DraftPreview>(defaultDraftPreview);
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [flipGhost, setFlipGhost] = useState<ActiveFlipGhost | null>(null);
  const [readerSession, setReaderSession] = useState<WorkspaceHistoryReaderRequest | null>(null);
  const [editDirty, setEditDirty] = useState(false);
  const [localDiscardSeq, setLocalDiscardSeq] = useState(0);
  const shellRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setReaderSession((prev) => {
      if (!prev) return null;
      if (createOpen || !detail || detail.id !== prev.workspaceId || selected !== prev.workspaceId) {
        return null;
      }
      return prev;
    });
  }, [createOpen, detail, selected]);

  useScrollSnapshot(Boolean(readerSession), () => [
    shellRef.current?.querySelector<HTMLElement>(".library-list-detail .sld-list-panel") ?? null,
    shellRef.current?.querySelector<HTMLElement>(".library-list-detail .sld-detail-panel") ?? null,
  ]);

  const effectiveMode: ListDetailMode = tier === "mobile" ? mobileView : desktopMode;
  const { density, setDensity } = useCardDensity(effectiveMode);

  const lastRevealSeqRef = useRef(0);
  const lastCreateReqRef = useRef(createRequestSeq);
  const lastDiscardSigRef = useRef(discardSignal);
  const createOpenRef = useRef(createOpen);
  createOpenRef.current = createOpen;
  const createDirtyRef = useRef(false);
  const editDirtyRef = useRef(false);
  const createSeqRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);
  const justCreatedTimerRef = useRef<number | null>(null);
  const pendingFlipRef = useRef<PendingFlip | null>(null);
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const flipGhostRef = useRef<HTMLDivElement | null>(null);

  const sortOptions = useMemo<readonly FilterSortOption[]>(
    () => [
      { value: "name", label: t("library.sort.name", "名称 A–Z") },
      { value: "repos", label: t("library.sort.repos", "仓库数优先") },
      { value: "worktrees", label: t("library.sort.worktrees", "worktree 数优先") },
    ],
    [locale],
  );

  useEffect(
    () => () => {
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    },
    [],
  );

  const handleCreateDirtyChange = useCallback(
    (dirty: boolean) => {
      if (createSeqRef.current !== createToken || !createOpenRef.current) return;
      createDirtyRef.current = dirty;
      onDirtyChange(dirty, t("library.create.title", "新建工作区"));
    },
    [createToken, onDirtyChange],
  );

  const editDirtyLabelRef = useRef("");

  const handleEditDirtyChange = useCallback(
    (dirty: boolean, label?: string) => {
      if (createOpenRef.current) return;
      editDirtyRef.current = dirty;
      const effectiveLabel = dirty ? (label || t("library.dirty.workspaceConfig", "工作区配置")) : "";
      editDirtyLabelRef.current = effectiveLabel;
      setEditDirty(dirty);
      onDirtyChange(dirty, effectiveLabel);
    },
    [onDirtyChange],
  );

  const closeCreatePane = useCallback(
    (after?: () => void) => {
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      const finish = () => {
        setCreateOpen(false);
        setCreateExiting(false);
        createDirtyRef.current = false;
        onDirtyChange(false, "");
        after?.();
      };
      if (isReducedMotionActive()) {
        finish();
        return;
      }
      setCreateExiting(true);
      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null;
        finish();
      }, 150);
    },
    [onDirtyChange],
  );

  const guardUnsavedThen = useCallback(
    (action: () => void) => {
      if (createOpen && createDirtyRef.current) {
        onRequestConfirm({
          title: t("library.confirm.discardCreateTitle", "放弃新建工作区草稿？"),
          text: t("library.confirm.discardCreateText", "当前新建表单中已有未保存内容，离开将放弃草稿，确定继续吗？"),
          confirmLabel: t("library.action.discardLeave", "放弃并离开"),
          danger: true,
          onConfirm: action,
        });
        return;
      }
      if (!createOpen && editDirtyRef.current) {
        const dirtyLabel = editDirtyLabelRef.current || t("library.dirty.workspaceConfig", "工作区配置");
        onRequestConfirm({
          title: t("library.confirm.discardSourceTitle", "放弃「{label}」未保存改动？", { label: dirtyLabel }),
          text: t("library.confirm.discardSourceText", "当前「{label}」存在未保存改动，离开将丢失这些修改，确定继续吗？", { label: dirtyLabel }),
          confirmLabel: t("library.action.discardLeave", "放弃并离开"),
          danger: true,
          onConfirm: action,
        });
        return;
      }
      action();
    },
    [createOpen, onRequestConfirm],
  );

  useEffect(() => {
    if (discardSignal === lastDiscardSigRef.current) return;
    lastDiscardSigRef.current = discardSignal;
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    createSeqRef.current += 1;
    pendingFlipRef.current = null;
    setCreateOpen(false);
    setCreateExiting(false);
    setFlipGhost(null);
    createDirtyRef.current = false;
    editDirtyRef.current = false;
    editDirtyLabelRef.current = "";
    setEditDirty(false);
    onDirtyChange(false, "");
  }, [discardSignal, onDirtyChange]);

  const openCreatePane = useCallback(() => {
    if (createOpen && !createExiting) {
      if (tier === "mobile") setMobileView("detail");
      else if (desktopMode === "list") setDesktopMode("split");
      return;
    }
    guardUnsavedThen(() => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      const nextToken = ++createSeqRef.current;
      setCreateToken(nextToken);
      pendingFlipRef.current = null;
      editDirtyRef.current = false;
      setJustCreatedId(null);
      setDraftPreview(defaultDraftPreview());
      setCreateExiting(false);
      setCreateOpen(true);
      if (tier === "mobile") setMobileView("detail");
      else if (desktopMode === "list") setDesktopMode("split");
    });
  }, [createExiting, createOpen, desktopMode, guardUnsavedThen, tier]);

  useEffect(() => {
    if (createRequestSeq === lastCreateReqRef.current) return;
    lastCreateReqRef.current = createRequestSeq;
    openCreatePane();
  }, [createRequestSeq, openCreatePane]);

  const requestCancelCreate = useCallback(() => {
    if (!createOpen || createExiting) return;
    guardUnsavedThen(() => {
      closeCreatePane(() => {
        if (tier === "mobile") setMobileView("list");
      });
    });
  }, [closeCreatePane, createExiting, createOpen, guardUnsavedThen, tier]);

  useEffect(() => {
    const revealChanged = revealSeq !== lastRevealSeqRef.current;
    lastRevealSeqRef.current = revealSeq;
    if (!revealChanged) return;
    const revealDetail = () => {
      if (tier === "mobile") setMobileView("detail");
      else setDesktopMode((prev) => (prev === "list" ? "split" : prev));
    };
    if (createOpenRef.current) {
      if (entries.length === 0) {
        revealDetail();
        return;
      }
      guardUnsavedThen(() => {
        createSeqRef.current += 1;
        setCreateOpen(false);
        setCreateExiting(false);
        createDirtyRef.current = false;
        onDirtyChange(false, "");
        revealDetail();
      });
      return;
    }
    revealDetail();
  }, [entries.length, guardUnsavedThen, onDirtyChange, revealSeq, tier]);

  const archivedCount = useMemo(() => entries.filter((item) => item.archived).length, [entries]);
  const existingRootPaths = useMemo(
    () => entries.map((item) => item.rootPath).filter(Boolean),
    [entries],
  );
  const existingWorkspaceIds = useMemo(
    () => entries.map((item) => item.id).filter(Boolean),
    [entries],
  );
  const visibleScopeEntries = useMemo(
    () => (showArchived ? entries : entries.filter((item) => !item.archived)),
    [entries, showArchived],
  );

  const filterFields = useMemo<FilterField[]>(() => {
    let bound = 0;
    let plain = 0;
    let active = 0;
    let idle = 0;
    let missing = 0;
    let autoCow = 0;
    let copyCow = 0;
    const tagCounts = new Map<string, number>();
    for (const item of visibleScopeEntries) {
      if (item.group) bound += 1;
      else plain += 1;
      const st = statusKey(item);
      if (st === "active") active += 1;
      else if (st === "missing") missing += 1;
      else idle += 1;
      if (item.cowPolicy === "copy") copyCow += 1;
      else autoCow += 1;
      const seen = new Set<string>();
      for (const rawTag of item.userTags ?? []) {
        const tag = rawTag.trim();
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    const tagOptions = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"))
      .map(([tag, count]) => ({ value: tag, label: tag, count }));
    return [
      {
        id: "group",
        label: t("library.filter.group", "归属"),
        quick: true,
        options: [
          { value: "bound", label: t("library.filter.bound", "项目组"), count: bound },
          { value: "plain", label: t("library.filter.plain", "纯工作区"), count: plain },
        ],
      },
      ...(tagOptions.length > 0
        ? [
            {
              id: "tags",
              label: t("library.filter.tags", "我的标签"),
              quick: true,
              multiple: true,
              options: tagOptions,
            },
          ]
        : []),
      {
        id: "status",
        label: t("library.filter.status", "状态"),
        options: [
          { value: "active", label: t("library.filter.active", "运行中"), count: active },
          { value: "idle", label: t("library.filter.idle", "空闲"), count: idle },
          ...(missing > 0 ? [{ value: "missing", label: t("library.filter.missing", "目录异常"), count: missing }] : []),
        ],
      },
      {
        id: "cow",
        label: t("library.filter.cow", "CoW 策略"),
        options: [
          { value: "auto", label: t("library.cow.auto", "自动零拷贝"), count: autoCow },
          { value: "copy", label: t("library.cow.copy", "强制标准复制"), count: copyCow },
        ],
      },
    ];
  }, [locale, visibleScopeEntries]);

  const { filtered, archivedHiddenMatches } = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const groups = filter.values.group ?? [];
    const selectedTags = filter.values.tags ?? [];
    const statuses = filter.values.status ?? [];
    const cows = filter.values.cow ?? [];
    let hiddenMatches = 0;
    const matchesCriteria = (w: WorkspaceListItem) => {
      if (groups.length > 0 && !groups.includes(w.group ? "bound" : "plain")) return false;
      if (selectedTags.length > 0 && !selectedTags.some((tag) => (w.userTags ?? []).includes(tag))) return false;
      if (statuses.length > 0 && !statuses.includes(statusKey(w))) return false;
      if (cows.length > 0 && !cows.includes(w.cowPolicy === "copy" ? "copy" : "auto")) return false;
      if (!q) return true;
      return `${w.name} ${w.id} ${w.rootPath} ${w.description ?? ""} ${w.group?.name ?? ""} ${(w.userTags ?? []).join(" ")}`
        .toLowerCase()
        .includes(q);
    };
    const list: WorkspaceListItem[] = [];
    for (const w of entries) {
      if (!matchesCriteria(w)) continue;
      if (w.archived && !showArchived) {
        hiddenMatches += 1;
        continue;
      }
      list.push(w);
    }
    const sort = filter.sort ?? "name";
    list.sort((a, b) => {
      const archDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
      if (archDiff !== 0) return archDiff;
      if (sort === "repos") return (b.repoCount ?? 0) - (a.repoCount ?? 0) || a.name.localeCompare(b.name);
      if (sort === "worktrees") return (b.worktreeCount ?? 0) - (a.worktreeCount ?? 0) || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
    return { filtered: list, archivedHiddenMatches: hiddenMatches };
  }, [entries, filter, showArchived]);

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    if (!pending || createOpen) return;
    if (selected !== pending.id) {
      pendingFlipRef.current = null;
      return;
    }
    if (!filtered.some((w) => w.id === pending.id)) return;
    pendingFlipRef.current = null;
    if (isReducedMotionActive()) return;
    const to = measureCardTargetRect(listWrapRef.current, pending.id);
    if (!to) return;
    setFlipGhost({ title: pending.title, meta: pending.meta, from: pending.from, to });
  }, [createOpen, filtered, selected]);

  useLayoutEffect(() => {
    if (!flipGhost) return;
    const el = flipGhostRef.current;
    if (!el || typeof el.animate !== "function") {
      setFlipGhost(null);
      return;
    }
    const dx = flipGhost.to.left - flipGhost.from.left;
    const dy = flipGhost.to.top - flipGhost.from.top;
    const sx = Math.max(0.25, flipGhost.to.width / Math.max(1, flipGhost.from.width));
    const sy = Math.max(0.4, flipGhost.to.height / Math.max(1, flipGhost.from.height));
    const anim = el.animate(
      [
        { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 0.96 },
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`, opacity: 0.14 },
      ],
      { duration: 300, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "forwards" },
    );
    let cancelled = false;
    void anim.finished.catch(() => undefined).finally(() => {
      if (!cancelled) setFlipGhost(null);
    });
    return () => {
      cancelled = true;
      anim.cancel();
      setFlipGhost(null);
    };
  }, [flipGhost]);

  const handleCreated = useCallback(
    async (created: WorkspaceCreatedMeta) => {
      const stillActive = () => createSeqRef.current === createToken && createOpenRef.current;
      if (!stillActive()) {
        await onCreatedWorkspace(created.id, created.title, stillActive);
        return;
      }
      if (!isReducedMotionActive() && created.sourceRect && created.sourceRect.width > 0) {
        pendingFlipRef.current = {
          id: created.id,
          title: created.title,
          meta: created.meta,
          from: {
            left: created.sourceRect.left,
            top: created.sourceRect.top,
            width: created.sourceRect.width,
            height: Math.min(created.sourceRect.height, 84),
          },
        };
      }
      if (filter.query.trim() || Object.keys(filter.values).length > 0) {
        setFilter((prev) => ({ query: "", values: {}, sort: prev.sort ?? "name" }));
      }
      await onCreatedWorkspace(created.id, created.title, stillActive);
      if (!stillActive()) {
        if (pendingFlipRef.current?.id === created.id) pendingFlipRef.current = null;
        return;
      }
      createDirtyRef.current = false;
      onDirtyChange(false, "");
      setCreateExiting(false);
      setCreateOpen(false);
      setJustCreatedId(created.id);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
      justCreatedTimerRef.current = window.setTimeout(() => {
        justCreatedTimerRef.current = null;
        if (pendingFlipRef.current?.id === created.id) pendingFlipRef.current = null;
        setJustCreatedId(null);
      }, 550);
      if (tier === "mobile") setMobileView("detail");
      else if (desktopMode === "list") setDesktopMode("split");
      toast.push({
        id: `ws-created-${created.id}`,
        tone: "ok",
        title: t("library.create.title", "新建工作区"),
        text: created.rootPath ? `${created.title} · ${created.rootPath}` : created.title,
        sound: "stamp",
      });
    },
    [createToken, desktopMode, filter.query, filter.values, onCreatedWorkspace, onDirtyChange, tier, toast],
  );

  const openItem = (item: WorkspaceListItem) => {
    if (!createOpen && selected === item.id) {
      setMobileView("detail");
      if (desktopMode === "list") setDesktopMode("split");
      return;
    }
    guardUnsavedThen(() => {
      const proceed = () => {
        editDirtyRef.current = false;
        onDirtyChange(false, "");
        setJustCreatedId(null);
        onSelect(item.id, { reveal: true });
        setMobileView("detail");
        if (desktopMode === "list") setDesktopMode("split");
      };
      if (createOpen) closeCreatePane(proceed);
      else proceed();
    });
  };

  const toCard = (w: WorkspaceListItem): WorkbenchCardProps => {
    const st = statusKey(w);
    const status =
      st === "missing"
        ? { tone: "error" as const, label: t("library.filter.missing", "目录异常") }
        : st === "active"
          ? { tone: "working" as const, label: t("library.ws.activeCount", "{count} 活动", { count: w.activeSessionCount ?? 0 }) }
          : w.archived
            ? { tone: "idle" as const, label: t("library.ws.archivedBadge", "已归档") }
            : { tone: "ok" as const, label: t("library.ws.ready", "就绪") };
    const metaLead = w.group?.name || w.rootPath || t("library.filter.plain", "纯工作区");
    return {
      title: w.name,
      meta: (
        <span title={w.id}>
          {`${metaLead} · ${t("library.ws.reposCount", "{count} 仓", { count: w.repoCount ?? 0 })}`}
        </span>
      ),
      status,
      badge: w.group ? t("library.filter.bound", "项目组") : undefined,
      composition: w.userTags?.length ? <DualTagStrip userTags={w.userTags} max={3} nowrap /> : undefined,
      summary: w.description || w.rootPath,
      tags: [
        ...(w.userTags ?? []),
        w.group ? w.group.name : t("library.filter.plain", "纯工作区"),
        ...(isHistorianFeatureEnabled() && w.historianEnabled ? [t("library.ws.historianOn", "知识库已开启")] : []),
        cowPolicyLabel(w.cowPolicy),
      ],
      metrics: [
        { label: t("library.ws.metricRepos", "仓库"), value: w.repoCount ?? 0 },
        { label: "worktree", value: w.worktreeCount ?? 0 },
        { label: t("library.ws.metricSessions", "活动会话"), value: w.activeSessionCount ?? 0 },
      ],
      className: w.archived ? "library-ws-card--archived" : undefined,
    };
  };

  const hasActiveFilter = Boolean(filter.query.trim() || Object.keys(filter.values).length > 0);
  const {
    emptyFilteredResults,
    preserveDirtyDetail,
    effectiveSelected,
    effectiveDetail,
    detailSwapKey,
  } = resolveWorkspacesFilterDetailState({
    createOpen,
    createToken,
    hasActiveFilter,
    filteredCount: filtered.length,
    editDirty,
    selected,
    detail,
  });

  const countText =
    filtered.length === visibleScopeEntries.length && visibleScopeEntries.length === entries.length
      ? String(entries.length)
      : `${filtered.length}/${entries.length}`;
  const effectiveListLoading = listLoading || !loadedOnce;
  const effectiveDetailLoading = detailLoading && Boolean(effectiveSelected);

  const handleDiscardFilteredDraft = useCallback(() => {
    guardUnsavedThen(() => {
      editDirtyRef.current = false;
      setEditDirty(false);
      setLocalDiscardSeq((n) => n + 1);
      onDirtyChange(false, "");
    });
  }, [guardUnsavedThen, onDirtyChange]);

  const readerOpen = Boolean(readerSession);

  return (
    <div className="library-tab-body">
      <div ref={shellRef} className="library-workspaces-shell">
        <div
          className="sp-instrument library-instrument"
          inert={readerOpen}
          aria-hidden={readerOpen || undefined}
        >
          <ListDetailLayout
          className="library-list-detail"
          workbench
          persistKey="hikoo.split.library.workspaces"
          splitShare={tier === "tablet" ? 42 : 32}
          resizable
          snapDistance={120}
          mode={desktopMode}
          onModeChange={setDesktopMode}
          mobileView={mobileView}
          listTitle={t("library.ws.listTitle", "工作区")}
          listCount={countText}
          listActions={
            <>
              {listHeaderExtra}
              <Button size="small" variant="primary" data-action="new" onClick={openCreatePane}>
                {t("library.action.new", "新建")}
              </Button>
            </>
          }
          listToolbar={
            <>
              <FilterBar
                state={filter}
                onChange={setFilter}
                fields={filterFields}
                quickLimit={2}
                sorts={sortOptions}
                resultCount={filtered.length}
                searchPlaceholder={t("library.ws.searchPh", "搜索工作区…")}
                density={density}
                onDensityChange={setDensity}
              />
              {archivedCount > 0 && (
                <div className="library-ws-archive-bar">
                  <button
                    type="button"
                    className={`library-ws-archive-toggle${showArchived ? " is-on" : ""}`}
                    aria-pressed={showArchived}
                    onClick={() => setShowArchived((prev) => !prev)}
                  >
                    {showArchived
                      ? t("library.ws.hideArchived", "隐藏已归档 ({count})", { count: archivedCount })
                      : t("library.ws.showArchived", "显示已归档 ({count})", { count: archivedCount })}
                  </button>
                  {!showArchived && archivedHiddenMatches > 0 && (filter.query.trim() || Object.keys(filter.values).length > 0) && (
                    <span className="library-ws-archive-hint">
                      {t("library.ws.archivedHiddenHint", "已归档中有 {count} 项匹配", { count: archivedHiddenMatches })}
                    </span>
                  )}
                </div>
              )}
            </>
          }
          list={
            <div ref={listWrapRef} className="library-list-wrap">
              <WorkbenchList
                items={filtered}
                getKey={(item) => item.id}
                card={toCard}
                selectedKey={createOpen ? null : (effectiveSelected || null)}
                justCreatedKey={justCreatedId}
                onOpen={(item) => openItem(item)}
                density={density}
                ariaLabel={t("library.ws.listAria", "工作区列表")}
                loading={effectiveListLoading && !createOpen}
                loadingLabel={t("library.ws.listLoading", "正在读取工作区…")}
                draft={
                  createOpen ? (
                    <PaperDraftCard
                      title={draftPreview.title}
                      meta={draftPreview.meta}
                      exiting={createExiting}
                      onClick={() => {
                        if (tier === "mobile") setMobileView("detail");
                        else if (desktopMode === "list") setDesktopMode("split");
                      }}
                    />
                  ) : undefined
                }
                empty={
                  !loadedOnce || effectiveListLoading ? (
                    <EmptyState
                      center
                      loading
                      loadingText={t("library.ws.listLoading", "正在读取工作区…")}
                    />
                  ) : (
                  <EmptyState
                    center
                    title={
                      entries.length === 0
                        ? t("library.ws.emptyNone", "暂无已登记工作区")
                        : !showArchived && visibleScopeEntries.length === 0 && archivedCount > 0
                          ? t("library.ws.allArchivedTitle", "全部工作区已归档")
                          : t("library.ws.emptyMatch", "没有匹配的工作区")
                    }
                    text={
                      entries.length === 0
                        ? t("library.ws.emptyNoneText", "点击右上角「新建」登记本地协作工作区。")
                        : !showArchived && visibleScopeEntries.length === 0 && archivedCount > 0
                          ? t("library.ws.allArchivedText", "当前 {count} 个已登记工作区均处于归档态，可一键展开查看或取消归档。", {
                              count: archivedCount,
                            })
                          : t("library.ws.emptyMatchText", "试试调整筛选条件或清空搜索词。")
                    }
                    actions={
                      entries.length === 0 ? (
                        <Button size="small" variant="primary" onClick={openCreatePane}>
                          {t("library.action.newWorkspace", "新建工作区")}
                        </Button>
                      ) : (
                        <>
                          {!showArchived && archivedHiddenMatches > 0 && (
                            <Button size="small" variant="primary" onClick={() => setShowArchived(true)}>
                              {t("library.ws.showArchived", "显示已归档 ({count})", { count: archivedHiddenMatches })}
                            </Button>
                          )}
                          {(filter.query.trim() || Object.keys(filter.values).length > 0) && (
                            <Button size="small" variant="quiet" onClick={() => setFilter({ ...EMPTY_FILTER_STATE, sort: "name" })}>
                              {t("library.action.resetFilter", "重置筛选")}
                            </Button>
                          )}
                        </>
                      )
                    }
                  />
                  )
                }
              />
            </div>
          }
          detailSwapKey={detailSwapKey}
          detail={
            createOpen ? (
              <WorkspaceCreatePane
                key={`create-workspace:${createToken}`}
                exiting={createExiting}
                allUserTags={allUserTags}
                existingRootPaths={existingRootPaths}
                existingWorkspaceIds={existingWorkspaceIds}
                onBack={tier === "mobile" ? requestCancelCreate : undefined}
                onCancel={requestCancelCreate}
                onDirtyChange={handleCreateDirtyChange}
                onPreviewChange={setDraftPreview}
                onCreated={handleCreated}
                onOpenSettings={onOpenSettings}
              />
            ) : effectiveDetail ? (
              <>
                {preserveDirtyDetail && (
                  <div className="library-empty-center" data-workspace-empty-detail="filter-empty-dirty">
                    <EmptyState
                      center
                      title={t("library.ws.emptyMatch", "没有匹配的工作区")}
                      text={t(
                        "library.ws.emptyMatchDirtyPreserved",
                        "当前筛选结果为空，但你对「{name}」的未保存编辑已保留。重置筛选可立即继续编辑，或放弃修改。",
                        { name: effectiveDetail.name || effectiveDetail.id },
                      )}
                      actions={
                        <>
                          <Button
                            size="small"
                            variant="primary"
                            data-action="reset-filter-keep-draft"
                            onClick={() => setFilter({ ...EMPTY_FILTER_STATE, sort: filter.sort ?? "name" })}
                          >
                            {t("library.action.resetFilterKeepDraft", "重置筛选并继续编辑")}
                          </Button>
                          <Button
                            size="small"
                            variant="quiet"
                            data-action="discard-filtered-draft"
                            onClick={handleDiscardFilteredDraft}
                          >
                            {t("library.action.discardDraft", "放弃未保存修改")}
                          </Button>
                        </>
                      }
                    />
                  </div>
                )}
                <div style={preserveDirtyDetail ? { display: "none" } : undefined} hidden={preserveDirtyDetail || undefined}>
                  <WorkspaceDetail
                    key={`${effectiveDetail.id}:${discardSignal}:${localDiscardSeq}`}
                    detail={effectiveDetail}
                    allUserTags={allUserTags}
                    archiving={archivingWorkspaceId === effectiveDetail.id}
                    embedded={embedded}
                    justCreated={justCreatedId === effectiveDetail.id}
                    requestedSubTab={requestedSubTab}
                    onConsumeSubTabRequest={onConsumeSubTabRequest}
                    filesRefreshSeq={filesRefreshSeq}
                    onDirtyChange={handleEditDirtyChange}
                    onBeforeSave={onBeforeSave}
                    onSaveFailed={onSaveFailed}
                    onSaved={onSaved}
                    onToggleArchive={onToggleArchive}
                    onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
                    onRefresh={onRefreshSelected}
                    onOpenHistorian={onOpenHistorian ? () => onOpenHistorian(effectiveDetail.id) : undefined}
                    onUnregister={onUnregister}
                    onNavigateGroup={() => onNavigateGroup(effectiveDetail.id)}
                    onNavigateChat={() => onNavigateChat(effectiveDetail.id)}
                    onNavigateRelay={onNavigateRelay}
                    onNavigateResumeSeat={onNavigateResumeSeat}
                    onResumedWorkbench={onResumedWorkbench}
                    onOpenHistoryReader={setReaderSession}
                    onLaunchWorkspace={onLaunchWorkspace}
                    onLaunchWorktree={onLaunchWorktree}
                    onRemoveWorktree={onRemoveWorktree}
                    onBranch={onBranch}
                    onWorktree={onWorktree}
                    onClone={onClone}
                    onExported={onExported}
                    onBeforeArchiveCleanup={onBeforeArchiveCleanup}
                    onArchiveCleanupAborted={onArchiveCleanupAborted}
                    onCleaned={onCleaned}
                    onStatus={onStatus}
                  />
                </div>
              </>
            ) : (
              <div className="library-empty-center" data-workspace-empty-detail={emptyFilteredResults ? "filter-empty" : "idle"}>
                {effectiveDetailLoading || (effectiveSelected && !loadedOnce) ? (
                  <EmptyState
                    center
                    loading
                    loadingText={t("library.ws.detailLoading", "正在读取工作区详情…")}
                  />
                ) : emptyFilteredResults ? (
                  <EmptyState
                    center
                    title={t("library.ws.emptyMatch", "没有匹配的工作区")}
                    text={t("library.ws.emptyMatchDetail", "当前搜索或筛选结果为空，已清空右侧旧选中详情；重置筛选可恢复浏览。")}
                    actions={
                      <Button size="small" variant="quiet" onClick={() => setFilter({ ...EMPTY_FILTER_STATE, sort: filter.sort ?? "name" })}>
                        {t("library.action.resetFilter", "重置筛选")}
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    center
                    title={t("library.ws.detailEmptyTitle", "工作区")}
                    text={t("library.ws.detailEmptyText", "选择左侧工作区卡片即可查看与编辑根目录、登记仓、CoW 策略与导出过滤规则。")}
                    actions={
                      <Button size="small" variant="primary" onClick={openCreatePane}>
                        {t("library.action.newWorkspace", "新建工作区")}
                      </Button>
                    }
                  />
                )}
              </div>
            )
          }
        />
        </div>
        <WorkspaceHistoryReader
          request={readerSession}
          embedded={embedded}
          onBack={() => setReaderSession(null)}
          onNavigateResumeSeat={onNavigateResumeSeat}
          onResumedWorkbench={onResumedWorkbench}
          onStatus={onStatus}
        />
      </div>
      {flipGhost && (
        <PopoverPortal>
          <div
            ref={flipGhostRef}
            className="library-flip-ghost"
            style={{
              left: `${flipGhost.from.left}px`,
              top: `${flipGhost.from.top}px`,
              width: `${flipGhost.from.width}px`,
              height: `${flipGhost.from.height}px`,
            }}
          >
            <PaperDraftCard
              ghost
              variant={density}
              title={flipGhost.title}
              meta={flipGhost.meta}
              style={{ position: "static", width: "100%", height: "100%" }}
            />
          </div>
        </PopoverPortal>
      )}
    </div>
  );
});
