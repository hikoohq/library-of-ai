import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  ConfigSectionCard,
  EmptyState,
  HelpTip,
  LightDialog,
  Notice,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import { preserveSelectableCleanupIds } from "../library-validation.js";
import { filterNamedCleanupAffectedRepos } from "../workspace-relay-summary.js";
import {
  computeEffectiveCleanupSelection,
  errorText,
  formatByteSize,
  getErrorDetailCode,
  libraryErrorOverrides,
  localizeWorkspaceReason,
  shortTime,
  type CleanupCategoryId,
  type CleanupCategorySummary,
  type CleanupItem,
  type WorkspaceCleanupExecuteResponse,
  type WorkspaceCleanupInspectResponse,
  type WorkspaceDetailData,
  type WorkspaceDirtyRepoDetail,
} from "../library-types.js";

const CATEGORY_ORDER: readonly CleanupCategoryId[] = [
  "clonedRepos",
  "tempAndBuild",
  "clonedMaterials",
  "docs",
  "mountedRepos",
  "otherFiles",
  "chatArchive",
];

export interface WorkspaceCleanupPanelProps {
  detail: WorkspaceDetailData;
  inspect: WorkspaceCleanupInspectResponse | null;
  loading: boolean;
  error: unknown;
  onRefreshInspect: () => void;
  onAfterCleanup: () => void;
  onBeforeArchiveCleanup?: (workspaceId: string) => void;
  onArchiveCleanupAborted?: (workspaceId: string) => void;
  onGuardArchiveCleanup?: (
    proceed: () => void,
    onPreparePreserveChecked: (preserve: boolean) => void,
  ) => void;
  onCleaned: (receipt?: { workspaceName: string; res: WorkspaceCleanupExecuteResponse }) => void;
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean }) => void;
  onStatus?: (text: string, isError?: boolean) => void;
}

interface ConfirmRiskRow {
  key: string;
  path: string;
  parentLabel?: string;
  branch?: string;
  stats: string[];
  sampleFiles?: string[];
}

function categoryTitle(id: CleanupCategoryId): string {
  switch (id) {
    case "clonedRepos":
      return t("library.cleanup.cat.clonedRepos", "克隆的代码仓副本");
    case "tempAndBuild":
      return t("library.cleanup.cat.tempAndBuild", "临时目录与构建依赖");
    case "clonedMaterials":
      return t("library.cleanup.cat.clonedMaterials", "克隆的资料副本");
    case "docs":
      return t("library.cleanup.cat.docs", "工作区文档（docs/）");
    case "mountedRepos":
      return t("library.cleanup.cat.mountedRepos", "手动挂载的原始仓库");
    case "otherFiles":
      return t("library.cleanup.cat.otherFiles", "其他根目录文件");
    case "chatArchive":
      return t("library.cleanup.cat.chatArchive", "聊天归档与工作区元数据（.hikoo/）");
  }
}

function categorySubtitle(id: CleanupCategoryId): string {
  switch (id) {
    case "clonedRepos":
      return t(
        "library.cleanup.catSub.clonedRepos",
        "由 Hikoo 克隆进工作区的仓副本；仅当工作树干净且全部提交已推送时默认预勾。",
      );
    case "tempAndBuild":
      return t(
        "library.cleanup.catSub.tempAndBuild",
        "worktrees/、artifacts/、.hikoo/tmp 与 runs、失效短链，以及仅位于克隆副本内的 node_modules / dist（非克隆原仓依赖绝不列入）。",
      );
    case "clonedMaterials":
      return t(
        "library.cleanup.catSub.clonedMaterials",
        "经大资料零拷贝克隆入工作区的非 Git 资料副本，原始来源目录不受影响。",
      );
    case "docs":
      return t(
        "library.cleanup.catSub.docs",
        "仅当已随 Git 跟踪且干净已推时默认预勾；独立未入 Git 的工作区文档默认保留。",
      );
    case "mountedRepos":
      return t(
        "library.cleanup.catSub.mountedRepos",
        "原位置受保护，绝不在此清理，也不可选中。",
      );
    case "otherFiles":
      return t(
        "library.cleanup.catSub.otherFiles",
        "工作区根下其余普通文件与目录，默认保留，可按需勾选移入废纸篓。",
      );
    case "chatArchive":
      return t(
        "library.cleanup.catSub.chatArchive",
        "默认明确保留，清理后仍可在侧栏与工作区回看完整历史；勾选移入废纸篓将同时取消本工作区登记。",
      );
  }
}

function itemDisplayLabel(item: CleanupItem): string {
  if (item.id === "/tmp-link" || item.label === "临时目录短链") {
    return t("library.cleanup.tmpLinkLabel", "临时目录短链");
  }
  return item.label;
}

function formatRepoRiskStats(repo: WorkspaceDirtyRepoDetail): string[] {
  const parts: string[] = [];
  if (repo.dirtyCount > 0) {
    parts.push(t("library.cleanup.riskDirtyDetail", "{dirty} 处未提交改动", { dirty: repo.dirtyCount }));
  }
  if (repo.unpushedCount > 0) {
    parts.push(t("library.cleanup.riskUnpushedDetail", "{unpushed} 个未推送提交", { unpushed: repo.unpushedCount }));
  }
  if (repo.hasStash) {
    parts.push(t("library.cleanup.riskHasStash", "存在未清理的 Git Stash 暂存"));
  }
  if (repo.gitStatusUnknown) {
    parts.push(t("library.files.repoGitUnknown", "Git 状态未知"));
  } else if (!repo.hasUpstream) {
    parts.push(t("library.cleanup.riskNoUpstream", "未关联远程 upstream 分支"));
  }
  if (parts.length === 0) {
    parts.push(t("library.cleanup.confirmMountedRepo", "手动挂载仓（默认保留，需显式确认）"));
  }
  return parts;
}

function localizeWarningText(warningText?: string): string {
  if (!warningText) return "";
  if (warningText === "该目录包含需要单独确认的条目。") {
    return t("library.cleanup.parentContainsRisk", "该目录包含需要单独确认的条目。");
  }
  return warningText;
}

function riskSummaryParts(item: CleanupItem): string[] {
  const r = item.risk;
  if (!r) return [];
  const parts: string[] = [];
  if (r.dirtyCount && r.dirtyCount > 0) {
    parts.push(t("library.cleanup.riskDirtyDetail", "{dirty} 处未提交改动", { dirty: r.dirtyCount }));
  }
  if (r.unpushedCount && r.unpushedCount > 0) {
    parts.push(t("library.cleanup.riskUnpushedDetail", "{unpushed} 个未推送提交", { unpushed: r.unpushedCount }));
  }
  if (r.hasStash) {
    parts.push(t("library.cleanup.riskHasStash", "存在未清理的 Git Stash 暂存"));
  }
  if (r.kind === "dirty_git") {
    if (r.gitStatusUnknown) {
      parts.push(t("library.files.repoGitUnknown", "Git 状态未知"));
    } else if (r.hasUpstream === false) {
      parts.push(t("library.cleanup.riskNoUpstream", "未关联远程 upstream 分支"));
    }
  }
  if (r.kind === "mounted_repo" && parts.length === 0) {
    parts.push(t("library.cleanup.confirmMountedRepo", "手动挂载仓（默认保留，需显式确认）"));
  }
  const warning = localizeWarningText(r.warningText);
  if (warning) parts.push(warning);
  return parts;
}

function buildConfirmRiskRows(items: readonly CleanupItem[]): ConfirmRiskRow[] {
  const rows: ConfirmRiskRow[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const itemPath = item.relativePath || itemDisplayLabel(item);
    const affected = item.affectedRepos ?? [];
    if (affected.length > 0) {
      for (const repo of affected) {
        const key = `${item.id}::${repo.relativePath}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          key,
          path: repo.relativePath,
          parentLabel: repo.relativePath !== itemPath ? itemPath : undefined,
          branch: repo.branch,
          stats: formatRepoRiskStats(repo),
          sampleFiles: repo.sampleFiles,
        });
      }
      continue;
    }
    if (item.categoryId === "chatArchive") continue;
    const key = `item::${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      key,
      path: itemPath,
      branch: item.risk?.branch,
      stats: riskSummaryParts(item),
      sampleFiles: item.risk?.sampleFiles,
    });
  }
  return rows;
}

export const WorkspaceCleanupPanel = memo(function WorkspaceCleanupPanel({
  detail,
  inspect,
  loading,
  error,
  onRefreshInspect,
  onAfterCleanup,
  onBeforeArchiveCleanup,
  onArchiveCleanupAborted,
  onGuardArchiveCleanup,
  onCleaned,
  onUnregister,
  onStatus,
}: WorkspaceCleanupPanelProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [expandedCats, setExpandedCats] = useState<Record<string, boolean>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [archiveAck, setArchiveAck] = useState(false);
  const [executing, setExecuting] = useState(false);
  const preserveCheckedRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    setDetailsOpen(false);
    setConfirmOpen(false);
    setArchiveAck(false);
    setExecuting(false);
    preserveCheckedRef.current = null;
  }, [detail.id]);

  // Initialize default checks & expanded categories whenever a new inspect snapshot arrives
  useEffect(() => {
    if (!inspect) {
      preserveCheckedRef.current = null;
      setCheckedIds(new Set());
      return;
    }
    const preserved = preserveCheckedRef.current;
    preserveCheckedRef.current = null;
    if (preserved) {
      const nextChecked = preserveSelectableCleanupIds(preserved, inspect.categories);
      setCheckedIds(nextChecked);
      if (nextChecked.size === 0) setConfirmOpen(false);
      return;
    }
    const defaults = new Set<string>();
    const initialExpanded: Record<string, boolean> = {};
    for (const cat of inspect.categories) {
      let hasInteresting = cat.id === "chatArchive";
      for (const item of cat.items) {
        if (item.defaultChecked && item.selectable) {
          defaults.add(item.id);
          hasInteresting = true;
        }
        if (item.risk || item.requiresConfirm || (item.affectedRepos && item.affectedRepos.length > 0)) {
          hasInteresting = true;
        }
      }
      if (cat.items.length > 0 && hasInteresting) {
        initialExpanded[cat.id] = true;
      }
    }
    setCheckedIds(defaults);
    setExpandedCats(initialExpanded);
  }, [inspect]);

  const orderedCategories = useMemo<CleanupCategorySummary[]>(() => {
    if (!inspect) return [];
    const byId = new Map(inspect.categories.map((c) => [c.id, c]));
    return CATEGORY_ORDER.map((id) => byId.get(id)).filter(
      (cat): cat is CleanupCategorySummary => Boolean(cat && (cat.items.length > 0 || cat.id === "chatArchive")),
    );
  }, [inspect]);

  const selection = useMemo(
    () => computeEffectiveCleanupSelection(inspect, checkedIds),
    [inspect, checkedIds],
  );

  const confirmRiskRows = useMemo(
    () => buildConfirmRiskRows(selection.riskyItems),
    [selection.riskyItems],
  );

  const toggleItem = (id: string, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const applyRecommendedPreset = () => {
    if (!inspect) return;
    const next = new Set<string>();
    for (const cat of inspect.categories) {
      for (const item of cat.items) {
        if (item.defaultChecked && item.selectable) next.add(item.id);
      }
    }
    setCheckedIds(next);
  };

  const applyClearPreset = () => setCheckedIds(new Set());

  const openExecuteConfirm = () => {
    if (selection.effectiveIds.length === 0 || executing) return;
    const openDialog = () => {
      setArchiveAck(false);
      setConfirmOpen(true);
    };
    if (selection.includesChatArchive && onGuardArchiveCleanup) {
      onGuardArchiveCleanup(openDialog, (preserve) => {
        preserveCheckedRef.current = preserve ? new Set(checkedIds) : null;
      });
      return;
    }
    openDialog();
  };

  const closeConfirmDialog = () => {
    if (executing) return;
    setConfirmOpen(false);
    setArchiveAck(false);
  };

  const handleConfirmExecute = async () => {
    if (!bridge || !inspect || executing || selection.effectiveIds.length === 0) return;
    if (selection.includesChatArchive && !archiveAck) return;
    setExecuting(true);
    const includesArchive = selection.includesChatArchive;
    if (includesArchive) {
      onBeforeArchiveCleanup?.(detail.id);
    }
    try {
      const riskyIds = selection.riskyItems.map((it) => it.id);
      const res = await bridge.invoke<WorkspaceCleanupExecuteResponse>("workspaces.cleanup.execute", {
        workspaceId: detail.id,
        planRevision: inspect.planRevision,
        itemIds: selection.effectiveIds,
        ...(riskyIds.length > 0 ? { confirmRiskyIds: riskyIds } : {}),
        ...(includesArchive ? { confirmChatArchive: true } : {}),
      });
      setConfirmOpen(false);
      setArchiveAck(false);

      const freedText = formatByteSize(res.freedBytes) || "0 B";
      if (res.unregistered) {
        const title = t("library.cleanup.doneUnregTitle", "工作区清理完成并已取消登记");
        const msg = t("library.cleanup.doneUnregText", "已将所选内容（含 .hikoo/）移入系统废纸篓，释放约 {size}。", {
          size: freedText,
        });
        onStatus?.(msg, false);
        toast.push({ tone: "ok", title, text: msg, sound: "thud" });
        const hasDetails =
          res.skipped.length > 0 || res.warnings.length > 0 || res.prunedRepoIds.length > 0;
        onCleaned(hasDetails ? { workspaceName: detail.name, res } : undefined);
        return;
      }

      if (includesArchive) {
        onArchiveCleanupAborted?.(detail.id);
      }
      const title = t("library.cleanup.doneToastTitle", "已移入废纸篓 · 释放约 {size}", { size: freedText });
      const extraParts: string[] = [
        t("library.cleanup.doneToastText", "共处理 {count} 项；未勾选的聊天记录与原仓均原样保留。", {
          count: res.trashed.length,
        }),
      ];
      if (res.prunedRepoIds.length > 0) {
        extraParts.push(
          t("library.cleanup.prunedRepos", "已同步清理 {count} 条失效仓库登记：{ids}", {
            count: res.prunedRepoIds.length,
            ids: res.prunedRepoIds.join(", "),
          }),
        );
      }
      if (res.skipped.length > 0) {
        extraParts.push(
          `${t("library.files.trashSkippedTitle", "部分条目已跳过")}：${res.skipped
            .map((entry) => `${entry.label}（${localizeWorkspaceReason(entry.reasonCode, entry.code, entry.reason)}）`)
            .join("；")}`,
        );
      }
      if (res.warnings.length > 0) {
        extraParts.push(`${t("library.artifacts.warningsHead", "提示：")}${res.warnings.join("；")}`);
      }
      const msg = extraParts.join(" ");
      onStatus?.(title, false);
      toast.push({
        tone: res.skipped.length > 0 || res.warnings.length > 0 ? "warn" : res.trashed.length > 0 ? "ok" : "info",
        title,
        text: msg,
        durationMs: res.skipped.length > 0 || res.warnings.length > 0 ? 6000 : undefined,
        sound: "stamp",
      });
      onAfterCleanup();
    } catch (err) {
      if (includesArchive) {
        onArchiveCleanupAborted?.(detail.id);
      }
      const code = getErrorDetailCode(err);
      const msg = errorText(err);
      setConfirmOpen(false);
      onStatus?.(msg, true);
      toast.push({ tone: "error", text: msg });
      if (code === "CLEANUP_PLAN_CHANGED") {
        onRefreshInspect();
      }
    } finally {
      setExecuting(false);
    }
  };

  if (detail.rootMissing) {
    return null;
  }

  const managedReclaimBytes = inspect?.hikooManagedReclaimBytes ?? 0;
  const showCompletedBanner = Boolean(
    inspect && (inspect.groupCompleted || inspect.archived) && managedReclaimBytes > 0,
  );
  const showProtectedOwnershipNotice = Boolean(
    inspect && (inspect.ownership === "in-place" || inspect.ownership === "unknown"),
  );
  const activeGuardParts: string[] = [];
  if (inspect) {
    if (inspect.activeSessionCount > 0) {
      activeGuardParts.push(
        t("library.detail.runningSessions", "{count} 个运行中", { count: inspect.activeSessionCount }),
      );
    }
    if (inspect.relayActive) activeGuardParts.push("Relay");
    if (inspect.historianRunning) activeGuardParts.push("Historian");
  }

  const selectedSizeText = formatByteSize(selection.totalBytes, selection.bytesPartial) || "0 B";
  const hasDangerSelection = selection.riskyItems.length > 0 || selection.includesChatArchive;
  const confirmButtonDisabled = executing || (selection.includesChatArchive && !archiveAck);

  void locale;

  return (
    <>
      <ConfigSectionCard
        tone={showCompletedBanner ? "highlight" : "default"}
        title={t("library.cleanup.cardTitle", "结项废纸篓清理")}
        badge={
          inspect ? (
            <StatusBadge tone={managedReclaimBytes > 0 ? "working" : "idle"}>
              {inspect.totalBytes > 0
                ? t("library.artifacts.pillTotal", "共占用 {size}", {
                    size: formatByteSize(inspect.totalBytes, inspect.totalBytesPartial) || "0 B",
                  })
                : t("library.artifacts.pillEmpty", "暂无占用")}
            </StatusBadge>
          ) : undefined
        }
        actions={
          <>
            <HelpTip
              fieldLabel={t("library.cleanup.cardTitle", "结项废纸篓清理")}
              content={t(
                "library.cleanup.cardSub",
                "按分类盘点本工作区占用，默认仅预勾干净已推克隆副本与临时构建产物，始终保留聊天归档（.hikoo/）与用户原仓；所有清理统一移入系统废纸篓，可反悔恢复。",
              )}
            />
            <Button size="small" variant="quiet" busy={loading} onClick={onRefreshInspect}>
              {t("library.cleanup.recheck", "重新盘点")}
            </Button>
          </>
        }
      >
        <div className="library-cleanup-wrap" data-cleanup-panel="">
          {showCompletedBanner && inspect && (
            <Notice
              tone="info"
              className="library-artifacts-completed-banner"
              title={t("library.cleanup.doneBannerTitle", "项目已完结或归档，可安心结项清理")}
              text={t(
                "library.cleanup.doneBannerText",
                "默认已预勾可安全回收的 {size}（干净已推克隆仓、临时与构建产物），聊天记录与 .hikoo/ 默认保留。",
                { size: formatByteSize(managedReclaimBytes) || "0 B" },
              )}
            />
          )}

          {showProtectedOwnershipNotice && inspect && (
            <Notice
              tone="info"
              quiet
              text={
                inspect.ownership === "in-place"
                  ? t(
                      "library.cleanup.inPlaceSafetyNotice",
                      "当前为原地工作区：您的原始代码仓库、源码、node_modules、dist 与文档均受保护，不会被预勾或误删；此处仅盘点 Hikoo 自建临时产物与可选卸载 .hikoo/。",
                    )
                  : t(
                      "library.cleanup.legacySafetyNotice",
                      "当前为早期存量工作区：已按保守安全边界自动保护您的原始目录、源码与依赖文件，绝不预勾任何非克隆用户内容。",
                    )
              }
            />
          )}

          {activeGuardParts.length > 0 && (
            <Notice
              tone="info"
              quiet
              text={t("library.cleanup.activeGuard", "检测到 {detail}，对应活跃目录已自动锁定跳过。", {
                detail: activeGuardParts.join(" · "),
              })}
            />
          )}

          {Boolean(error) && !inspect && (
            <ActionableErrorNotice
              error={error}
              title={t("library.cleanup.loadFailed", "盘点工作区失败")}
              overrides={libraryErrorOverrides()}
              onRetry={onRefreshInspect}
            />
          )}

          {loading && !inspect ? (
            <div className="library-history-loading">
              <span className="sp-meta">{t("library.cleanup.loading", "正在盘点工作区各分类体积与 Git 状态…")}</span>
            </div>
          ) : inspect ? (
            <>
              <div className="library-cleanup-summary-bar">
                <div className="library-cleanup-stats">
                  <div className="library-cleanup-stat">
                    <span className="library-cleanup-stat-label">
                      {t("library.cleanup.statTotal", "工作区总占用")}
                    </span>
                    <span className="library-cleanup-stat-val sp-mono">
                      {formatByteSize(inspect.totalBytes, inspect.totalBytesPartial) || "0 B"}
                    </span>
                  </div>
                  <div className="library-cleanup-stat">
                    <span className="library-cleanup-stat-label">
                      {t("library.cleanup.statRecommended", "Hikoo 托管可安全回收")}
                    </span>
                    <span className="library-cleanup-stat-val sp-mono">
                      {formatByteSize(managedReclaimBytes) || "0 B"}
                    </span>
                  </div>
                  <div className="library-cleanup-stat is-accent">
                    <span className="library-cleanup-stat-label">
                      {t("library.cleanup.statSelected", "当前已选回收")}
                    </span>
                    <span className="library-cleanup-stat-val sp-mono">{selectedSizeText}</span>
                  </div>
                </div>

                <div className="library-cleanup-presets">
                  {orderedCategories.length > 0 && (
                    <Button
                      size="small"
                      variant="quiet"
                      aria-expanded={detailsOpen}
                      onClick={() => setDetailsOpen((prev) => !prev)}
                    >
                      {detailsOpen
                        ? t("library.cleanup.hideTree", "收起明细")
                        : t("library.cleanup.showTree", "展开明细（{count} 类）", { count: orderedCategories.length })}
                    </Button>
                  )}
                  <Button size="small" variant="quiet" onClick={applyRecommendedPreset}>
                    {t("library.cleanup.presetRecommended", "恢复默认推荐")}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={checkedIds.size === 0}
                    onClick={applyClearPreset}
                  >
                    {t("library.cleanup.presetClear", "清空勾选")}
                  </Button>
                </div>
              </div>

              {orderedCategories.length === 0 ? (
                <EmptyState
                  inline
                  title={t("library.cleanup.emptyAll", "当前工作区目录很干净，没有需要清理的条目。")}
                />
              ) : detailsOpen ? (
                <div className="library-cleanup-categories" role="list">
                  {orderedCategories.map((cat) => {
                    const expanded = Boolean(expandedCats[cat.id]);
                    const isArchiveCat = cat.id === "chatArchive";
                    const checkedInCat = cat.items.filter(
                      (it) => checkedIds.has(it.id) && !selection.coveredChildIds.has(it.id),
                    ).length;

                    return (
                      <article
                        key={cat.id}
                        role="listitem"
                        className={[
                          "library-cleanup-cat",
                          checkedInCat > 0 ? "has-selection" : "",
                          isArchiveCat ? "is-archive-cat" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        <div className="library-cleanup-cat-head">
                          <button
                            type="button"
                            className="library-cleanup-cat-toggle"
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedCats((prev) => ({ ...prev, [cat.id]: !prev[cat.id] }))
                            }
                          >
                            <svg
                              className={`library-disclosure-chevron${expanded ? " is-open" : ""}`}
                              viewBox="0 0 16 16"
                              aria-hidden="true"
                            >
                              <path d="M4 6l4 4 4-4" vectorEffect="non-scaling-stroke" />
                            </svg>
                            <span className="library-cleanup-cat-titles">
                              <span className="library-cleanup-cat-title-row">
                                <span className="library-cleanup-cat-name">{categoryTitle(cat.id)}</span>
                                <span className="library-cleanup-cat-count sp-mono">
                                  {t("library.cleanup.itemCount", "{count} 项", { count: cat.items.length })}
                                </span>
                                {isArchiveCat && checkedInCat === 0 && (
                                  <StatusBadge tone="ok">{t("library.cleanup.defaultKept", "默认保留")}</StatusBadge>
                                )}
                                {checkedInCat > 0 && (
                                  <StatusBadge tone={isArchiveCat ? "error" : "info"}>
                                    {checkedInCat} / {cat.items.length}
                                  </StatusBadge>
                                )}
                              </span>
                              <span className="library-cleanup-cat-sub">{categorySubtitle(cat.id)}</span>
                            </span>
                          </button>

                          <div className="library-cleanup-cat-aside">
                            <span className="library-artifact-size sp-mono">
                              {formatByteSize(cat.bytes, cat.bytesPartial) || "0 B"}
                            </span>
                          </div>
                        </div>

                        {expanded && (
                          <div className="library-disclosure-panel library-cleanup-cat-body">
                            {cat.id === "tempAndBuild" && inspect.tmpLink?.exists && (
                              <div className="library-artifact-tmplink">
                                <span className="library-artifact-tmplink-label">
                                  {t("library.artifacts.tmpLinkStatusLabel", "短链映射状态")}
                                </span>
                                <span className="library-artifact-tmplink-path sp-mono" title={inspect.tmpLink.path}>
                                  {inspect.tmpLink.path}
                                </span>
                                {inspect.tmpLink.target && (
                                  <span
                                    className="library-artifact-tmplink-target sp-mono"
                                    title={inspect.tmpLink.target}
                                  >
                                    → {inspect.tmpLink.target}
                                  </span>
                                )}
                                {inspect.tmpLink.valid ? (
                                  <StatusBadge tone="ok">{t("library.artifacts.tmpLinkValid", "已映射")}</StatusBadge>
                                ) : (
                                  <StatusBadge tone="waiting">
                                    {t("library.artifacts.tmpLinkInvalid", "指向异常")}
                                  </StatusBadge>
                                )}
                              </div>
                            )}

                            <div className="library-cleanup-items">
                              {cat.items.map((item) => {
                                const covered = selection.coveredChildIds.has(item.id);
                                const isChecked = covered || (item.selectable && checkedIds.has(item.id));
                                const nestedAffected = filterNamedCleanupAffectedRepos(
                                  item.affectedRepos,
                                  item.relativePath,
                                );
                                const hasRisk = Boolean(
                                  item.risk || item.requiresConfirm || nestedAffected.length > 0,
                                );
                                const riskParts = riskSummaryParts(item);
                                const blockedText =
                                  item.reasonCode || item.blockedReason
                                    ? localizeWorkspaceReason(item.reasonCode, undefined, item.blockedReason)
                                    : "";
                                const displayLabel = itemDisplayLabel(item);

                                return (
                                  <div
                                    key={item.id}
                                    className={[
                                      "library-cleanup-item",
                                      covered ? "is-covered" : "",
                                      !item.selectable ? "is-locked" : "",
                                      hasRisk ? "is-risky" : "",
                                      isChecked && !covered && hasRisk ? "is-risk-checked" : "",
                                    ]
                                      .filter(Boolean)
                                      .join(" ")}
                                  >
                                    <label className="library-cleanup-item-check">
                                      <input
                                        type="checkbox"
                                        checked={isChecked}
                                        disabled={!item.selectable || covered || executing}
                                        onChange={(e) => toggleItem(item.id, e.target.checked)}
                                      />
                                      <span className="library-cleanup-item-main">
                                        <span className="library-cleanup-item-head">
                                          <span className="library-cleanup-item-label" title={displayLabel}>
                                            {displayLabel}
                                          </span>
                                          {item.risk?.branch && (
                                            <span className="library-history-meta-pill sp-mono">
                                              {item.risk.branch}
                                            </span>
                                          )}
                                          {covered && (
                                            <StatusBadge tone="info">
                                              {t("library.cleanup.coveredByParent", "随父项一并清理（不重复计体积）")}
                                            </StatusBadge>
                                          )}
                                          {item.externalPath && (
                                            <StatusBadge tone="idle">
                                              {t("library.cleanup.externalMountedTag", "外部挂载")}
                                            </StatusBadge>
                                          )}
                                          {cat.id === "docs" && item.gitTracked !== undefined && (
                                            <StatusBadge tone={item.gitTracked ? "ok" : "idle"}>
                                              {item.gitTracked
                                                ? t("library.cleanup.docsTracked", "已随 Git 跟踪")
                                                : t("library.cleanup.docsUntracked", "未纳入 Git · 默认保留")}
                                            </StatusBadge>
                                          )}
                                          {hasRisk && item.selectable && !covered && (
                                            <StatusBadge tone="error">
                                              {t("library.cleanup.riskConfirmTag", "需二次确认")}
                                            </StatusBadge>
                                          )}
                                        </span>

                                        {(item.relativePath || item.externalPath) && (
                                          <span
                                            className="library-cleanup-item-path sp-mono"
                                            title={item.relativePath || item.externalPath}
                                          >
                                            {item.relativePath || item.externalPath}
                                            {item.mtime ? ` · ${shortTime(item.mtime)}` : ""}
                                          </span>
                                        )}

                                        {blockedText && (
                                          <span className="library-cleanup-item-blocked">{blockedText}</span>
                                        )}

                                        {riskParts.length > 0 && (
                                          <span className="library-cleanup-item-risk">
                                            {riskParts.join(" · ")}
                                            {item.risk?.sampleFiles && item.risk.sampleFiles.length > 0 && (
                                              <span className="library-cleanup-item-samples sp-mono">
                                                {" "}
                                                ({item.risk.sampleFiles.slice(0, 4).join(", ")})
                                              </span>
                                            )}
                                          </span>
                                        )}

                                        {nestedAffected.length > 0 && (
                                          <span className="library-cleanup-item-risk">
                                            {t("library.cleanup.affectedReposCount", "涉及 {count} 个受保护或存在风险的仓库：", {
                                              count: nestedAffected.length,
                                            })}{" "}
                                            <span className="sp-mono">
                                              {nestedAffected.map((r) => r.relativePath).join(", ")}
                                            </span>
                                          </span>
                                        )}
                                      </span>
                                    </label>

                                    <span
                                      className={`library-cleanup-item-size sp-mono${covered ? " is-covered" : ""}`}
                                    >
                                      {formatByteSize(item.bytes, item.bytesPartial) || "0 B"}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              ) : null}

              <div className="library-cleanup-action-bar">
                <div className="library-cleanup-action-meta">
                  <span className="sp-meta">
                    {selection.effectiveIds.length > 0
                      ? `${t("library.cleanup.statSelected", "当前已选回收")}: ${selectedSizeText}`
                      : t("library.cleanup.executeBtnEmpty", "请先勾选要清理的条目")}
                  </span>
                </div>
                <Button
                  size="small"
                  variant={hasDangerSelection ? "danger" : "primary"}
                  busy={executing}
                  disabled={selection.effectiveIds.length === 0 || executing}
                  onClick={openExecuteConfirm}
                >
                  {selection.effectiveIds.length > 0
                    ? t("library.cleanup.executeBtn", "移入系统废纸篓（{count} 项 · {size}）…", {
                        count: selection.effectiveIds.length,
                        size: selectedSizeText,
                      })
                    : t("library.cleanup.confirmAction", "移入系统废纸篓")}
                </Button>
              </div>
            </>
          ) : null}

          <div className="library-cleanup-unregister-zone">
            <div className="library-cleanup-unregister-info">
              <span className="library-cleanup-unregister-title">
                {t("library.cleanup.unregisterZoneLabel", "仅取消登记（不动磁盘任何文件）")}
              </span>
              <span className="library-cleanup-unregister-hint">
                {detail.group
                  ? t(
                      "library.cleanup.unregisterBoundHint",
                      "当前工作区绑定了项目组，请先在如AI所书解绑后再取消登记。",
                    )
                  : t(
                      "library.cleanup.unregisterFreeHint",
                      "仅从工作区登记表移出，工作区目录、代码仓与 .hikoo/ 均保留在磁盘。",
                    )}
              </span>
            </div>
            <Button
              size="small"
              variant="quiet"
              disabled={Boolean(detail.group)}
              onClick={() => onUnregister({ id: detail.id, name: detail.name, rootMissing: false })}
            >
              {t("library.action.unregisterOnly", "仅取消登记…")}
            </Button>
          </div>
        </div>
      </ConfigSectionCard>

      <LightDialog
        open={confirmOpen}
        size="sm"
        closeOnBackdrop={!executing}
        busy={executing}
        title={t("library.cleanup.confirmTitle", "确认将 {count} 项移入系统废纸篓？", {
          count: selection.effectiveIds.length,
        })}
        onClose={closeConfirmDialog}
        footer={
          <div className="library-cleanup-dialog-footer">
            <Button size="small" disabled={executing} onClick={closeConfirmDialog}>
              {t("library.action.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              className={hasDangerSelection ? "sp-button--danger" : undefined}
              busy={executing}
              disabled={confirmButtonDisabled}
              data-action="confirm-cleanup-execute"
              onClick={() => void handleConfirmExecute()}
            >
              {t("library.cleanup.confirmAction", "移入系统废纸篓")}
            </Button>
          </div>
        }
      >
        <div className="library-confirm-risk-box">
          <p className="library-confirm-risk-lead">
            {selection.includesChatArchive
              ? t(
                  "library.cleanup.confirmArchiveLead",
                  "预计释放约 {size}。所选条目（含 .hikoo/ 聊天归档与工作区元数据）将移入系统废纸篓，可在系统废纸篓恢复；移走 .hikoo/ 后本工作区将被取消登记。",
                  { size: selectedSizeText },
                )
              : t(
                  "library.cleanup.confirmSafeNote",
                  "预计释放约 {size}。所有条目均移入系统废纸篓，可随时恢复；未勾选的聊天归档（.hikoo/）与其他文件完整保留。",
                  { size: selectedSizeText },
                )}
          </p>

          {confirmRiskRows.length > 0 && (
            <div className="library-confirm-risk-section">
              <div className="library-confirm-risk-head">
                {t("library.cleanup.confirmRiskHead", "以下已勾选项存在风险，请确认无误：")}
              </div>
              <ul className="library-confirm-risk-list">
                {confirmRiskRows.map((row) => (
                  <li key={row.key} className="library-confirm-risk-item">
                    <div className="library-confirm-risk-repo">
                      <span className="sp-mono">{row.path}</span>
                      {row.branch && <span className="library-confirm-risk-branch sp-mono">{row.branch}</span>}
                      {row.parentLabel && (
                        <span className="library-confirm-risk-parent sp-mono">
                          {t("library.cleanup.confirmCoveredBy", "包含于 {parent}", {
                            parent: row.parentLabel,
                          })}
                        </span>
                      )}
                    </div>
                    {row.stats.length > 0 && (
                      <div className="library-confirm-risk-stats">{row.stats.join(" · ")}</div>
                    )}
                    {row.sampleFiles && row.sampleFiles.length > 0 && (
                      <div className="library-confirm-risk-samples sp-mono">
                        {row.sampleFiles.slice(0, 5).join(", ")}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {selection.includesChatArchive && (
            <div className="library-confirm-archive-box">
              <p className="library-confirm-archive-warn">
                {t(
                  "library.cleanup.confirmArchiveWarn",
                  "你已勾选「聊天归档与工作区元数据（.hikoo/）」。移入系统废纸篓后，本工作区将被取消登记，关联群聊与历史会话记录将不再展示。",
                )}
              </p>
              <label className="sp-check library-confirm-archive-ack">
                <input
                  type="checkbox"
                  checked={archiveAck}
                  disabled={executing}
                  onChange={(e) => setArchiveAck(e.target.checked)}
                />
                <span>
                  {t(
                    "library.cleanup.confirmArchiveAck",
                    "我已确认将 .hikoo/ 移入系统废纸篓并取消此工作区登记",
                  )}
                </span>
              </label>
            </div>
          )}
        </div>
      </LightDialog>
    </>
  );
});
