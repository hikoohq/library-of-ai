import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DefaultTerminalApp, ExternalOpenTuiResult, OpenTuiResult } from "@hikoo-core/ai-law-contracts";
import {
  ActionableErrorNotice,
  Button,
  ConfigSectionCard,
  EmptyState,
  FactList,
  Notice,
  PaperSelect,
  SessionTranscriptView,
  StatusBadge,
  TranscriptReaderPage,
  buildQuickLaunchRequest,
  formatTargetDisplayLabel,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useUiPreferences,
  type PaperSelectOption,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  resolveHistoryAssistantRoleLabel,
  resolveHistorySpeakerLabel,
  type HistorySpeakerCatalog,
} from "../../../src/session-display.js";
import {
  groupSessionGenerations,
  type SessionGenerationGroup,
} from "../../../src/session-generations.js";
import { t } from "../i18n.js";
import {
  errorText,
  filterVisibleHistoryWarnings,
  formatHistoryIdentityLabel,
  formatHistoryWarningMessage,
  libraryErrorOverrides,
  resolveHistoryIdentityRef,
  resolveWorkspaceTuiResumeState,
  sessionSourceLabel,
  shortTime,
  type WorkspaceAdapterCapabilities,
  type WorkspaceDetailData,
  type WorkspaceHistoryWarning,
  type WorkspaceSessionHistory,
  type WorkspaceSessionHistoryItem,
  type WorkspaceSessionSourceKind,
  type WorkspaceSessionsListResponse,
} from "../library-types.js";

export interface WorkspaceHistoryResumeResult {
  mode: "embedded" | "external";
  terminalId?: string;
  label: string;
}

export interface WorkspaceHistoryGenerationEntry {
  readonly key: string;
  readonly item: WorkspaceSessionHistoryItem;
}

export interface WorkspaceHistoryReaderRequest {
  workspaceId: string;
  workspaceName: string;
  rootPath: string;
  /** Generations ordered from Gen 1 (oldest) to Gen N (latest). */
  generations: readonly WorkspaceHistoryGenerationEntry[];
  /** Initial generation key to inspect (latest by default, or clicked predecessor). */
  initialKey: string;
  groupKey: string;
  adapterCapabilities?: Record<string, WorkspaceAdapterCapabilities>;
  speakerCatalog?: HistorySpeakerCatalog;
}

export interface WorkspaceHistoryPaneProps {
  active: boolean;
  detail: WorkspaceDetailData;
  embedded: boolean;
  onOpenReader: (req: WorkspaceHistoryReaderRequest) => void;
  onNavigateResumeSeat: (workspaceId: string, memberId: string, recordId?: string) => void;
  onResumedWorkbench: (result: WorkspaceHistoryResumeResult) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

type SourceFilter = "all" | WorkspaceSessionSourceKind;

const HISTORY_PAGE_LIMIT = 40;

function sessionItemBaseKey(item: WorkspaceSessionHistoryItem): string {
  return (
    item.recordId?.trim() ||
    `${item.sourceKind}:${item.memberId ?? ""}:${item.relayThreadId ?? ""}:${item.targetId}:${item.nativeSessionId ?? ""}:${item.cwd ?? ""}:${item.createdAt ?? ""}`
  );
}

function historyTitle(item: WorkspaceSessionHistoryItem, catalog?: HistorySpeakerCatalog): string {
  const identityLabel = resolveHistorySpeakerLabel(item, catalog, {
    includeSeat: false,
    fallback: formatHistoryIdentityLabel(item),
  });
  return (
    item.title?.trim() ||
    (item.memberId
      ? t("library.history.memberSeatTitle", "成员席位 · {member}", {
          member: t("library.history.memberGeneric", "成员"),
        })
      : item.nativeSessionId || item.recordId || identityLabel)
  );
}

function buildSessionReadParams(
  workspaceId: string,
  item: WorkspaceSessionHistoryItem,
  beforeId?: string,
): Record<string, unknown> {
  const page = { limit: HISTORY_PAGE_LIMIT, ...(beforeId ? { beforeId } : {}) };
  if (item.recordId?.trim()) {
    return {
      workspaceId,
      recordId: item.recordId.trim(),
      ...(item.memberId?.trim() ? { memberId: item.memberId.trim() } : {}),
      ...page,
    };
  }
  return {
    workspaceId,
    targetId: item.targetId,
    nativeSessionId: item.nativeSessionId,
    ...(item.harnessId?.trim() ? { harnessId: item.harnessId.trim() } : {}),
    ...page,
  };
}

type KeyedGenerationRecord = WorkspaceHistoryGenerationEntry & WorkspaceSessionHistoryItem;

function sortGroupsDesc(
  groups: readonly SessionGenerationGroup<KeyedGenerationRecord>[],
): SessionGenerationGroup<KeyedGenerationRecord>[] {
  return [...groups].sort((a, b) => {
    if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
    const ta = Date.parse(a.sortTimestamp || a.latest.item.updatedAt || a.latest.item.createdAt || "") || 0;
    const tb = Date.parse(b.sortTimestamp || b.latest.item.updatedAt || b.latest.item.createdAt || "") || 0;
    if (ta !== tb) return tb - ta;
    return (b.sortTimestamp || "").localeCompare(a.sortTimestamp || "");
  });
}

function matchesItemQuery(
  item: WorkspaceSessionHistoryItem,
  q: string,
  catalog: HistorySpeakerCatalog,
): boolean {
  const speaker = resolveHistoryAssistantRoleLabel(item, catalog) ?? "";
  const haystack = [
    item.title,
    item.summary,
    speaker,
    item.memberId,
    item.relayThreadId,
    item.identityRef?.identity,
    item.identityRef?.harness,
    item.harnessId,
    item.targetId,
    item.cwd,
    item.recordId,
    item.nativeSessionId,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

async function invokeResumeWorkbench(
  bridge: NonNullable<ReturnType<typeof useUiBridge>>,
  terminalApp: DefaultTerminalApp,
  rootPath: string,
  item: WorkspaceSessionHistoryItem,
  catalog?: HistorySpeakerCatalog,
): Promise<WorkspaceHistoryResumeResult> {
  const recordId = item.recordId?.trim() || undefined;
  const identityRef = resolveHistoryIdentityRef(item);
  const cwd = item.cwd?.trim() || rootPath;
  const nativeSessionId = item.nativeSessionId?.trim() || undefined;

  if (!recordId && !identityRef) {
    throw new Error(t("library.history.errNoIdentity", "该会话记录缺少原始身份与会话标识，暂无法直接续接。"));
  }
  const targetRef = identityRef ?? (item.harnessId ? { harness: item.harnessId } : { harness: item.targetId });
  const req = buildQuickLaunchRequest({
    terminalApp,
    targetRef,
    cwd,
    recordId,
    nativeSessionId,
  });
  const label = resolveHistorySpeakerLabel(item, catalog, {
    includeSeat: false,
    fallback: formatHistoryIdentityLabel(item),
  });
  if (req.method === "sessions.openTui") {
    const res = await bridge.invoke<OpenTuiResult>(req.method, req.params);
    return { mode: "embedded", terminalId: res?.session?.terminalId, label };
  }
  await bridge.invoke<ExternalOpenTuiResult>(req.method, req.params);
  return { mode: "external", label };
}

export const WorkspaceHistoryPane = memo(function WorkspaceHistoryPane({
  active,
  detail,
  embedded,
  onOpenReader,
  onNavigateResumeSeat,
  onResumedWorkbench,
  onStatus,
}: WorkspaceHistoryPaneProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();

  const [items, setItems] = useState<WorkspaceSessionHistoryItem[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, WorkspaceAdapterCapabilities>>({});
  const [nameCatalog, setNameCatalog] = useState<Omit<HistorySpeakerCatalog, "associatedIdentities">>({});
  const [warnings, setWarnings] = useState<WorkspaceHistoryWarning[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [query, setQuery] = useState("");
  const [resumingKey, setResumingKey] = useState<string | null>(null);
  const toast = usePaperToast();
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const loadSeqRef = useRef(0);
  const loadedWorkspaceRef = useRef<string | null>(null);

  const loadSessions = useCallback(
    async (workspaceId: string) => {
      if (!bridge) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const res = await bridge.invoke<WorkspaceSessionsListResponse>("workspaces.sessions.list", {
          workspaceId,
        });
        if (seq !== loadSeqRef.current) return;
        loadedWorkspaceRef.current = workspaceId;
        setItems(res?.items ?? []);
        setAdapterCapabilities(res?.adapterCapabilities ?? {});
        setNameCatalog({
          identityNames: res?.identityNames,
          harnessNames: res?.harnessNames,
          targetNames: res?.targetNames,
        });
        setWarnings(res?.warnings ?? []);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        const msg = errorText(err);
        if (loadedWorkspaceRef.current === workspaceId) {
          toast.push({ tone: "error", text: msg });
        } else {
          setItems([]);
          setAdapterCapabilities({});
          setNameCatalog({});
          setWarnings([]);
          setLoadError(err);
        }
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [bridge, toast],
  );

  useEffect(() => {
    setSourceFilter("all");
    setQuery("");
    setExpandedGroups(new Set());
    loadedWorkspaceRef.current = null;
  }, [detail.id]);

  useEffect(() => {
    if (!active || detail.rootMissing) return;
    if (loadedWorkspaceRef.current === detail.id) return;
    void loadSessions(detail.id);
  }, [active, detail.id, detail.rootMissing, loadSessions]);

  const speakerCatalog = useMemo<HistorySpeakerCatalog>(
    () => ({
      associatedIdentities: detail.associatedIdentities,
      ...nameCatalog,
    }),
    [detail.associatedIdentities, nameCatalog],
  );

  const groups = useMemo<SessionGenerationGroup<KeyedGenerationRecord>[]>(() => {
    const seenKeys = new Map<string, number>();
    const keyed: KeyedGenerationRecord[] = items.map((item) => {
      const base = sessionItemBaseKey(item);
      const count = seenKeys.get(base) ?? 0;
      seenKeys.set(base, count + 1);
      const key = count === 0 ? base : `${base}#${count}`;
      return { ...item, key, item };
    });
    const grouped = groupSessionGenerations(keyed, (entry) => entry.key);
    return sortGroupsDesc(grouped);
  }, [items]);

  const counts = useMemo(() => {
    const map: Record<SourceFilter, number> = {
      all: groups.length,
      workspace: 0,
      relay: 0,
      standalone: 0,
      native: 0,
    };
    for (const group of groups) {
      const kind = group.latest.item.sourceKind;
      if (kind in map) map[kind] += 1;
    }
    return map;
  }, [groups]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groups
      .map((group) => {
        if (sourceFilter !== "all" && group.latest.item.sourceKind !== sourceFilter) return null;
        if (!q) return { group, activeEntry: group.latest, matchedGenNumber: undefined as number | undefined };
        // Prefer latest generation if it matches, otherwise jump to the newest matching predecessor.
        for (let i = group.generations.length - 1; i >= 0; i -= 1) {
          const gen = group.generations[i];
          if (matchesItemQuery(gen.item, q, speakerCatalog)) {
            const matchedGenNumber =
              group.generations.length > 1 && i < group.generations.length - 1 ? i + 1 : undefined;
            return { group, activeEntry: gen, matchedGenNumber };
          }
        }
        return null;
      })
      .filter(
        (
          entry,
        ): entry is {
          group: SessionGenerationGroup<KeyedGenerationRecord>;
          activeEntry: KeyedGenerationRecord;
          matchedGenNumber: number | undefined;
        } => Boolean(entry),
      );
  }, [groups, query, sourceFilter, speakerCatalog]);

  const toggleGroupExpanded = useCallback((groupKey: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const handleResumeWorkbench = useCallback(
    async (item: WorkspaceSessionHistoryItem, key: string) => {
      if (!bridge || resumingKey) return;
      if (!resolveWorkspaceTuiResumeState(item.targetId, adapterCapabilities).supported) return;
      setResumingKey(key);
      try {
        const result = await invokeResumeWorkbench(
          bridge,
          preferences.defaultTerminalApp ?? "cli-workbench",
          detail.rootPath,
          item,
          speakerCatalog,
        );
        onResumedWorkbench(result);
      } catch (err) {
        const msg = errorText(err);
        toast.push({ tone: "error", text: msg });
        onStatus(msg, true);
      } finally {
        setResumingKey(null);
      }
    },
    [
      adapterCapabilities,
      bridge,
      detail.rootPath,
      onResumedWorkbench,
      onStatus,
      preferences.defaultTerminalApp,
      resumingKey,
      speakerCatalog,
      toast,
    ],
  );

  const filterChips: ReadonlyArray<{ id: SourceFilter; label: string }> = useMemo(
    () => [
      { id: "all", label: t("library.history.filterAll", "全部") },
      { id: "workspace", label: t("library.history.sourceWorkspace", "项目组席位") },
      { id: "relay", label: t("library.history.sourceRelay", "多身份接力") },
      { id: "standalone", label: t("library.history.sourceStandalone", "CLI 工作台") },
      { id: "native", label: t("library.history.sourceNative", "本机原生") },
    ],
    [locale],
  );

  const visibleWarningText = useMemo(() => {
    void locale;
    return filterVisibleHistoryWarnings(warnings, sourceFilter)
      .map((w) => formatHistoryWarningMessage(w, speakerCatalog))
      .filter(Boolean)
      .join(" · ");
  }, [locale, sourceFilter, speakerCatalog, warnings]);

  if (detail.rootMissing) {
    return (
      <Notice
        tone="warn"
        text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在「概览与清理」重绑根目录后再查看历史会话。")}
      />
    );
  }

  return (
    <ConfigSectionCard
      title={t("library.history.cardTitle", "工作区历史会话")}
      subtitle={t(
        "library.history.cardSub",
        "聚合本工作区下的项目组席位、多身份接力与工作台/本机原生会话，点击进入全宽独立阅读页，并严格沿原身份续接。",
      )}
      count={groups.length}
      actions={
        <Button
          size="small"
          variant="quiet"
          busy={loading}
          onClick={() => void loadSessions(detail.id)}
        >
          {t("library.action.refresh", "刷新")}
        </Button>
      }
    >
      <div className="library-history-pane" data-history-pane="">
        <div className="library-history-toolbar">
          <div className="library-history-filters" role="group" aria-label={t("library.history.filterAria", "按来源筛选会话")}>
            {filterChips.map((chip) => {
              const selected = sourceFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  className={`library-filter-pill${selected ? " is-active" : ""}`}
                  aria-pressed={selected}
                  data-history-filter={chip.id}
                  onClick={() => setSourceFilter(chip.id)}
                >
                  <span>{chip.label}</span>
                  <span className="library-filter-pill-count">{counts[chip.id]}</span>
                </button>
              );
            })}
          </div>
          <input
            type="search"
            className="sp-input library-history-search"
            value={query}
            placeholder={t("library.history.searchPh", "搜索标题、身份、成员或路径…")}
            aria-label={t("library.history.searchPh", "搜索标题、身份、成员或路径…")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {Boolean(loadError) && loadedWorkspaceRef.current !== detail.id && (
          <ActionableErrorNotice
            error={loadError}
            title={t("library.history.loadFailed", "读取历史会话失败")}
            overrides={libraryErrorOverrides()}
            onRetry={() => void loadSessions(detail.id)}
          />
        )}
        {visibleWarningText && (
          <Notice tone="warn" text={visibleWarningText} />
        )}

        {loading && items.length === 0 ? (
          <EmptyState center loading loadingText={t("library.history.loading", "正在汇总工作区历史会话…")} />
        ) : filtered.length === 0 ? (
          <EmptyState
            center
            title={
              groups.length > 0
                ? t("library.history.emptyMatchTitle", "没有匹配的历史会话")
                : t("library.history.emptyTitle", "暂无历史会话记录")
            }
            text={
              groups.length > 0
                ? t("library.history.emptyMatchText", "可切换来源筛选或清空搜索关键词。")
                : t("library.history.emptyText", "在项目组、多身份接力或 CLI 工作台于此目录开展会话后，将自动汇总于此。")
            }
            actions={
              groups.length > 0 ? (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    setSourceFilter("all");
                    setQuery("");
                  }}
                >
                  {t("library.action.resetFilter", "重置筛选")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="library-history-list" role="list" aria-label={t("library.history.listAria", "工作区历史会话列表")}>
            {filtered.map(({ group, activeEntry, matchedGenNumber }) => {
              const item = activeEntry.item;
              const key = activeEntry.key;
              const genCount = group.generations.length;
              const isMultiGen = genCount > 1;
              const isExpanded = isMultiGen && expandedGroups.has(group.groupKey);
              const isBusy = resumingKey === key;
              const identityLabel = resolveHistorySpeakerLabel(item, speakerCatalog, {
                includeSeat: false,
                fallback: formatHistoryIdentityLabel(item),
              });
              const engineLabel = item.targetId
                ? formatTargetDisplayLabel(
                    item.targetId,
                    speakerCatalog.targetNames?.[item.targetId] ??
                      (item.harnessId ? speakerCatalog.harnessNames?.[item.harnessId] : undefined),
                    t("library.history.engineFallback", "本机引擎"),
                  )
                : "";
              const memberLabel = t("library.history.memberGeneric", "成员");
              const identityRef = resolveHistoryIdentityRef(item);
              const canWorkbenchResume = Boolean(item.recordId?.trim() || identityRef);
              const { supported: tuiSupported, hint: tuiHint } = resolveWorkspaceTuiResumeState(
                item.targetId,
                adapterCapabilities,
              );
              const isWorkspaceSeat = item.sourceKind === "workspace";
              const titleText = historyTitle(item, speakerCatalog);
              const timeText = shortTime(
                matchedGenNumber !== undefined
                  ? item.updatedAt || item.createdAt
                  : group.sortTimestamp || item.updatedAt || item.createdAt,
              );

              const readerGenerations: WorkspaceHistoryGenerationEntry[] = group.generations.map((g) => ({
                key: g.key,
                item: g.item,
              }));

              const openReaderForKey = (targetKey: string) =>
                onOpenReader({
                  workspaceId: detail.id,
                  workspaceName: detail.name,
                  rootPath: detail.rootPath,
                  generations: readerGenerations,
                  initialKey: targetKey,
                  groupKey: group.groupKey,
                  adapterCapabilities,
                  speakerCatalog,
                });

              const openDefaultReader = () => openReaderForKey(activeEntry.key);

              return (
                <article
                  key={group.groupKey}
                  role="listitem"
                  className="library-history-row"
                  data-history-source={item.sourceKind}
                  data-gen-count={genCount}
                >
                  <div className="library-history-row-head">
                    <button
                      type="button"
                      className="library-history-row-toggle"
                      data-action="open-history-reader"
                      onClick={openDefaultReader}
                    >
                      <span className="library-history-row-title" title={titleText}>
                        {titleText}
                      </span>
                      <span className="library-history-row-badges">
                        {group.active && (
                          <StatusBadge tone="working">{t("library.history.active", "运行中")}</StatusBadge>
                        )}
                        {isMultiGen && (
                          <span className="library-history-gen-badge" data-history-gen-badge="">
                            {t("library.history.genTotal", "共 {count} 代", { count: genCount })}
                          </span>
                        )}
                        {matchedGenNumber !== undefined && (
                          <StatusBadge tone="waiting" data-history-hit-gen={matchedGenNumber}>
                            {t("library.history.hitGen", "命中第 {gen} 代", { gen: matchedGenNumber })}
                          </StatusBadge>
                        )}
                        <StatusBadge tone={isWorkspaceSeat ? "ok" : "idle"}>
                          {sessionSourceLabel(item.sourceKind)}
                        </StatusBadge>
                        <span className="library-history-row-time">{timeText}</span>
                      </span>
                    </button>
                  </div>

                  <div className="library-history-row-meta">
                    <span className="library-history-meta-pill" title={identityLabel}>
                      {t("library.history.originIdentity", "原身份：{name}", { name: identityLabel })}
                    </span>
                    {item.targetId && (
                      <span className="library-history-meta-pill" title={item.targetId}>{engineLabel}</span>
                    )}
                    {item.memberId && (
                      <span className="library-history-meta-pill" title={item.memberId}>
                        {t("library.history.memberLabel", "席位：{member}", { member: memberLabel })}
                      </span>
                    )}
                    {item.relayThreadId && (
                      <span className="library-history-meta-pill sp-mono">
                        {t("library.history.threadLabel", "线程：{thread}", { thread: item.relayThreadId })}
                      </span>
                    )}
                    {item.cwd && (
                      <span className="library-history-row-cwd sp-mono" title={item.cwd}>
                        {item.cwd}
                      </span>
                    )}
                  </div>

                  {item.summary && (
                    <p className="library-history-row-summary" title={item.summary}>
                      {item.summary}
                    </p>
                  )}

                  {isMultiGen && isExpanded && (
                    <div
                      className="library-history-gen-list"
                      role="list"
                      aria-label={t("library.history.genListAria", "换代世代列表")}
                      data-history-gen-list=""
                    >
                      {[...group.generations].reverse().map((gen, revIdx) => {
                        const genNum = genCount - revIdx;
                        const isLatestGen = revIdx === 0;
                        const genSpeaker = resolveHistorySpeakerLabel(gen.item, speakerCatalog, {
                          includeSeat: false,
                          fallback: formatHistoryIdentityLabel(gen.item),
                        });
                        const genTime = shortTime(gen.item.updatedAt || gen.item.createdAt);
                        return (
                          <button
                            key={gen.key}
                            type="button"
                            role="listitem"
                            className={`library-history-gen-item${isLatestGen ? " is-latest" : ""}`}
                            data-action="open-generation"
                            data-generation={genNum}
                            onClick={() => openReaderForKey(gen.key)}
                          >
                            <span className="library-history-gen-item-label">
                              {isLatestGen
                                ? t("library.history.genLatestOption", "第 {gen} 代（当前）", { gen: genNum })
                                : t("library.history.genPrevOption", "第 {gen} 代", { gen: genNum })}
                            </span>
                            {gen.item.active && (
                              <StatusBadge tone="working">{t("library.history.active", "运行中")}</StatusBadge>
                            )}
                            <span className="library-history-gen-item-meta">
                              {genSpeaker}
                              {gen.item.recordId ? ` · ${gen.item.recordId.slice(0, 8)}` : ""}
                            </span>
                            <span className="library-history-gen-item-time">{genTime}</span>
                            <span className="library-history-gen-item-cta">
                              {t("library.history.genRead", "回看")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="library-history-row-actions">
                    <Button
                      size="small"
                      variant="primary"
                      data-action="view-context"
                      onClick={openDefaultReader}
                    >
                      {t("library.history.viewContext", "查看上下文")}
                    </Button>
                    {isMultiGen && (
                      <Button
                        size="small"
                        variant="quiet"
                        data-action="toggle-generations"
                        aria-expanded={isExpanded}
                        onClick={() => toggleGroupExpanded(group.groupKey)}
                      >
                        {isExpanded
                          ? t("library.history.genCollapse", "收起世代列表")
                          : t("library.history.genExpand", "查看全部 {count} 代", { count: genCount })}
                      </Button>
                    )}
                    {isWorkspaceSeat ? (
                      <>
                        {embedded ? (
                          <Button
                            size="small"
                            data-action="resume-seat"
                            disabled={!item.memberId}
                            onClick={() => {
                              if (item.memberId) {
                                onNavigateResumeSeat(detail.id, item.memberId, item.recordId);
                              }
                            }}
                          >
                            {t("library.history.resumeSeatPrimary", "去项目组接管原席位")}
                          </Button>
                        ) : (
                          <span className="library-history-standalone-hint" data-standalone-seat-hint="">
                            {t("library.history.standaloneSeatHint", "请在 Hikoo 项目组页接管席位")}
                          </span>
                        )}
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="resume-workbench"
                          busy={isBusy}
                          disabled={!canWorkbenchResume || !tuiSupported || Boolean(resumingKey && !isBusy)}
                          title={
                            tuiHint ??
                            t("library.history.resumeWorkbenchNote", "工作台身份域续接（群 MCP 请在项目组接管）")
                          }
                          onClick={() => void handleResumeWorkbench(item, key)}
                        >
                          {t("library.history.resumeWorkbenchSecondary", "工作台续接")}
                        </Button>
                        <span className="library-history-mcp-note">
                          {t("library.history.mcpGroupOnly", "群 MCP 请在项目组接管")}
                        </span>
                      </>
                    ) : (
                      <Button
                        size="small"
                        data-action="resume-original"
                        busy={isBusy}
                        disabled={!canWorkbenchResume || !tuiSupported || Boolean(resumingKey && !isBusy)}
                        title={tuiHint}
                        onClick={() => void handleResumeWorkbench(item, key)}
                      >
                        {t("library.history.resumeOriginal", "沿原身份续接")}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </ConfigSectionCard>
  );
});

export interface WorkspaceHistoryReaderProps {
  request: WorkspaceHistoryReaderRequest | null;
  embedded: boolean;
  onBack: () => void;
  onNavigateResumeSeat: (workspaceId: string, memberId: string, recordId?: string) => void;
  onResumedWorkbench: (result: WorkspaceHistoryResumeResult) => void;
  onStatus: (text: string, isError?: boolean) => void;
}

/** Full-width dedicated transcript reader mounted inside `WorkspacesTab` (#6 + #8 + R2). */
export const WorkspaceHistoryReader = memo(function WorkspaceHistoryReader({
  request,
  embedded,
  onBack,
  onNavigateResumeSeat,
  onResumedWorkbench,
  onStatus,
}: WorkspaceHistoryReaderProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();

  const [selectedGenKey, setSelectedGenKey] = useState<string>("");
  const [historyState, setHistoryState] = useState<{ key: string; data: WorkspaceSessionHistory } | null>(null);
  const historyStateRef = useRef(historyState);
  historyStateRef.current = historyState;
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [errorState, setErrorState] = useState<{ key: string; error: unknown } | null>(null);
  const [resuming, setResuming] = useState(false);
  const toast = usePaperToast();
  const readSeqRef = useRef(0);

  const requestOpenSignature = request ? `${request.workspaceId}:${request.groupKey}:${request.initialKey}` : "";

  useEffect(() => {
    setSelectedGenKey(request?.initialKey ?? "");
  }, [requestOpenSignature, request?.initialKey]);

  const generations = request?.generations ?? [];
  const activeGenIndex = useMemo(() => {
    if (generations.length === 0) return -1;
    const idx = generations.findIndex((g) => g.key === selectedGenKey);
    if (idx >= 0) return idx;
    const fallbackIdx = request ? generations.findIndex((g) => g.key === request.initialKey) : -1;
    return fallbackIdx >= 0 ? fallbackIdx : generations.length - 1;
  }, [generations, request, selectedGenKey]);

  const activeEntry = activeGenIndex >= 0 ? generations[activeGenIndex] : null;
  const activeItem = activeEntry?.item ?? null;
  const activeKey = activeEntry?.key ?? "";

  const loadTranscript = useCallback(
    async (
      workspaceId: string,
      targetItem: WorkspaceSessionHistoryItem,
      targetLoadKey: string,
      beforeId?: string,
    ) => {
      if (!bridge) return;
      const seq = ++readSeqRef.current;
      if (beforeId) {
        setLoadingOlder(true);
      } else {
        setLoading(true);
        setErrorState(null);
      }
      try {
        const res = await bridge.invoke<WorkspaceSessionHistory>(
          "workspaces.sessions.read",
          buildSessionReadParams(workspaceId, targetItem, beforeId),
        );
        if (seq !== readSeqRef.current) return;
        setHistoryState((prev) => {
          if (beforeId && prev && prev.key === targetLoadKey) {
            const existingIds = new Set(prev.data.messages.map((m) => m.id));
            const prepended = res.messages.filter((m) => !existingIds.has(m.id));
            return {
              key: targetLoadKey,
              data: { ...res, messages: [...prepended, ...prev.data.messages] },
            };
          }
          return { key: targetLoadKey, data: res };
        });
      } catch (err) {
        if (seq !== readSeqRef.current) return;
        const msg = errorText(err);
        const hasLoaded = Boolean(historyStateRef.current && historyStateRef.current.key === targetLoadKey);
        if (beforeId || hasLoaded) {
          toast.push({ tone: "error", text: msg });
        } else {
          setErrorState({ key: targetLoadKey, error: err });
        }
      } finally {
        if (seq === readSeqRef.current) {
          setLoading(false);
          setLoadingOlder(false);
        }
      }
    },
    [bridge, toast],
  );

  const sessionLoadKey = request && activeKey ? `${request.workspaceId}:${activeKey}` : "";
  const activeHistory = historyState && historyState.key === sessionLoadKey ? historyState.data : null;
  const activeError = errorState && errorState.key === sessionLoadKey ? errorState.error : null;
  const isLoadingCurrent = loading || (Boolean(sessionLoadKey) && !activeHistory && !activeError);
  const activeItemRef = useRef(activeItem);
  activeItemRef.current = activeItem;
  const workspaceIdRef = useRef(request?.workspaceId ?? "");
  workspaceIdRef.current = request?.workspaceId ?? "";

  useEffect(() => {
    readSeqRef.current += 1;
    setHistoryState(null);
    setErrorState(null);
    setLoading(false);
    setLoadingOlder(false);
    if (workspaceIdRef.current && activeItemRef.current && sessionLoadKey) {
      void loadTranscript(workspaceIdRef.current, activeItemRef.current, sessionLoadKey);
    }
  }, [loadTranscript, sessionLoadKey]);

  const handleResume = useCallback(async () => {
    if (!bridge || !request || !activeItem || resuming) return;
    if (!resolveWorkspaceTuiResumeState(activeItem.targetId, request.adapterCapabilities).supported) return;
    setResuming(true);
    try {
      const result = await invokeResumeWorkbench(
        bridge,
        preferences.defaultTerminalApp ?? "cli-workbench",
        request.rootPath,
        activeItem,
        request.speakerCatalog,
      );
      onResumedWorkbench(result);
    } catch (err) {
      const msg = errorText(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setResuming(false);
    }
  }, [activeItem, bridge, onResumedWorkbench, onStatus, preferences.defaultTerminalApp, request, resuming, toast]);

  const generationOptions = useMemo<PaperSelectOption[]>(() => {
    const total = generations.length;
    if (total <= 1) return [];
    const opts: PaperSelectOption[] = [];
    for (let i = total - 1; i >= 0; i -= 1) {
      const entry = generations[i];
      const genNum = i + 1;
      const isLatest = i === total - 1;
      const stamp = shortTime(entry.item.updatedAt || entry.item.createdAt);
      const speaker = resolveHistorySpeakerLabel(entry.item, request?.speakerCatalog, {
        includeSeat: false,
        fallback: formatHistoryIdentityLabel(entry.item),
      });
      const desc = [
        stamp,
        entry.item.active ? t("library.history.active", "运行中") : undefined,
        speaker,
        entry.item.recordId ? entry.item.recordId.slice(0, 8) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      opts.push({
        value: entry.key,
        label: isLatest
          ? t("library.history.genLatestOption", "第 {gen} 代（当前）", { gen: genNum })
          : t("library.history.genPrevOption", "第 {gen} 代", { gen: genNum }),
        description: desc,
      });
    }
    return opts;
  }, [generations, locale, request?.speakerCatalog]);

  if (!request || !activeItem) {
    return (
      <TranscriptReaderPage open={false} title="" onBack={onBack}>
        {null}
      </TranscriptReaderPage>
    );
  }

  const item = activeItem;
  const totalGens = generations.length;
  const isMultiGen = totalGens > 1;
  const isLatestGen = activeGenIndex === totalGens - 1;
  const latestEntry = generations[totalGens - 1];
  const titleText = historyTitle(item, request.speakerCatalog);
  const resolvedRoleLabel = resolveHistoryAssistantRoleLabel(item, request.speakerCatalog);
  const roleLabels = resolvedRoleLabel ? { assistant: resolvedRoleLabel } : undefined;
  const identityLabel = resolveHistorySpeakerLabel(item, request.speakerCatalog, {
    includeSeat: false,
    fallback: formatHistoryIdentityLabel(item),
  });
  const identityRef = resolveHistoryIdentityRef(item);
  const canWorkbenchResume = Boolean(item.recordId?.trim() || identityRef);
  const { supported: tuiSupported, hint: tuiHint } = resolveWorkspaceTuiResumeState(
    item.targetId,
    request.adapterCapabilities,
  );
  const isWorkspaceSeat = item.sourceKind === "workspace";

  const metaParts = [sessionSourceLabel(item.sourceKind)];
  if (isMultiGen) {
    metaParts.push(
      isLatestGen
        ? t("library.history.genLatestOption", "第 {gen} 代（当前）", { gen: activeGenIndex + 1 })
        : t("library.history.genPrevOption", "第 {gen} 代", { gen: activeGenIndex + 1 }),
    );
  }
  if (item.targetId) metaParts.push(item.targetId);
  if (activeHistory) metaParts.push(t("library.history.msgCount", "{count} 条", { count: activeHistory.messages.length }));

  return (
    <TranscriptReaderPage
      open
      sessionKey={sessionLoadKey}
      title={titleText}
      backLabel={t("library.history.backList", "返回")}
      onBack={onBack}
      metaSummary={metaParts.join(" · ")}
      metaDetails={
        <>
          {item.summary && (
            <div className="library-history-summary-box">
              <span className="library-history-summary-label">
                {t("library.history.summaryLabel", "会话摘要")}
              </span>
              <p className="library-history-summary-body">{item.summary}</p>
            </div>
          )}
          <FactList
            items={[
              { label: t("library.history.factSource", "来源类型"), value: sessionSourceLabel(item.sourceKind) },
              {
                label: t("library.history.factIdentity", "原始身份（只读）"),
                value: identityRef?.identity
                  ? `${identityLabel} (identity:${identityRef.identity})`
                  : identityRef?.harness
                    ? `${identityLabel} (harness:${identityRef.harness})`
                    : identityLabel,
                mono: Boolean(identityRef),
              },
              { label: t("library.history.factEngine", "适配引擎"), value: item.targetId || "—", mono: true },
              ...(item.memberId
                ? [{ label: t("library.history.factMember", "项目组席位"), value: item.memberId, mono: true }]
                : []),
              ...(item.relayThreadId
                ? [{ label: t("library.history.factThread", "接力线程"), value: item.relayThreadId, mono: true }]
                : []),
              { label: t("library.history.factCwd", "工作目录"), value: item.cwd || request.rootPath, mono: true },
              ...(item.recordId
                ? [{ label: t("library.history.factRecordId", "记录 ID"), value: item.recordId, mono: true }]
                : []),
              ...(item.nativeSessionId
                ? [{ label: t("library.history.factNativeId", "原生会话 ID"), value: item.nativeSessionId, mono: true }]
                : []),
              {
                label: t("library.history.factTime", "最近更新 / 创建"),
                value: `${shortTime(item.updatedAt)} / ${shortTime(item.createdAt)}`,
              },
            ]}
          />
        </>
      }
      actions={
        <>
          {isWorkspaceSeat ? (
            <>
              {embedded && (
                <Button
                  size="small"
                  variant="primary"
                  data-action="reader-resume-seat"
                  disabled={!item.memberId}
                  onClick={() => {
                    if (item.memberId) {
                      onNavigateResumeSeat(request.workspaceId, item.memberId, item.recordId);
                    }
                  }}
                >
                  {t("library.history.resumeSeatPrimary", "去项目组接管原席位")}
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                data-action="reader-resume-workbench"
                busy={resuming}
                disabled={!canWorkbenchResume || !tuiSupported}
                title={
                  tuiHint ??
                  t("library.history.resumeWorkbenchNote", "工作台身份域续接（群 MCP 请在项目组接管）")
                }
                onClick={() => void handleResume()}
              >
                {t("library.history.resumeWorkbenchSecondary", "工作台续接")}
              </Button>
            </>
          ) : (
            <Button
              size="small"
              variant="primary"
              data-action="reader-resume-original"
              busy={resuming}
              disabled={!canWorkbenchResume || !tuiSupported}
              title={tuiHint}
              onClick={() => void handleResume()}
            >
              {t("library.history.resumeOriginal", "沿原身份续接")}
            </Button>
          )}
          <Button
            size="small"
            variant="quiet"
            busy={isLoadingCurrent}
            onClick={() => void loadTranscript(request.workspaceId, item, sessionLoadKey)}
          >
            {t("library.action.refresh", "刷新")}
          </Button>
        </>
      }
    >
      {isMultiGen && (
        <div className="library-reader-gen-bar" data-reader-gen-bar="" data-gen-count={totalGens}>
          <div className="library-reader-gen-lead">
            <StatusBadge tone={isLatestGen ? "ok" : "waiting"}>
              {isLatestGen
                ? t("library.history.genTotal", "共 {count} 代", { count: totalGens })
                : t("library.history.genViewingPrev", "回看前代 · 共 {count} 代", { count: totalGens })}
            </StatusBadge>
            <div className="library-reader-gen-select">
              <PaperSelect
                size="small"
                allowEmpty={false}
                hideLabel
                label={t("library.history.genSwitcherLabel", "会话世代")}
                options={generationOptions}
                values={[activeKey]}
                onChange={(vals) => {
                  const next = vals[0];
                  if (next && next !== activeKey) setSelectedGenKey(next);
                }}
              />
            </div>
          </div>
          {!isLatestGen && latestEntry && (
            <Button
              size="small"
              variant="quiet"
              data-action="reader-gen-back-latest"
              onClick={() => setSelectedGenKey(latestEntry.key)}
            >
              {t("library.history.genBackLatest", "回到最新代")}
            </Button>
          )}
        </div>
      )}
      {isLoadingCurrent && !activeHistory ? (
        <EmptyState center loading loadingText={t("library.history.transcriptLoading", "正在读取对话内容…")} />
      ) : Boolean(activeError) && !activeHistory ? (
        <ActionableErrorNotice
          error={activeError}
          overrides={libraryErrorOverrides()}
          onRetry={() => void loadTranscript(request.workspaceId, item, sessionLoadKey)}
        />
      ) : activeHistory ? (
        <SessionTranscriptView
          messages={activeHistory.messages}
          mode="history"
          roleLabels={roleLabels}
          hasOlder={Boolean(activeHistory.truncated && activeHistory.oldestId)}
          loadingOlder={loadingOlder}
          onLoadOlder={() => {
            if (activeHistory.oldestId) {
              void loadTranscript(request.workspaceId, item, sessionLoadKey, activeHistory.oldestId);
            }
          }}
          loadOlderLabel={t("library.history.loadOlder", "加载更早消息")}
          emptyText={t("library.history.transcriptEmpty", "该会话暂无可预览的文本消息。")}
          formatTime={shortTime}
        />
      ) : null}
    </TranscriptReaderPage>
  );
});
