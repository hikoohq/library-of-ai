import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  AvatarBadge,
  Button,
  Field,
  HistorianDistillDrawer,
  IdentitySelect,
  KnowledgeBrowser,
  PageSaveBar,
  StatusBadge,
  WorkspaceSelect,
  recordRecentWorkspace,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type HistorianDistillRunParams,
  type HistorianDistillSaveParams,
  type HistorianJobSnapshot,
  type HistorianJobStarted,
  type HistorianSourceItem,
  type HistorianTierOption,
  type IdentityOption,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type WorkspaceOption,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import {
  decodeIdentityKey,
  encodeIdentityKey,
  errorText,
  type HistorianStateResponse,
  type WorkspaceDetailData,
  type WorkspaceListItem,
} from "../library-types.js";

const ENTRIES_REFRESH_COALESCE_MS = 60;

export interface HistorianTabProps {
  active: boolean;
  entries: readonly WorkspaceListItem[];
  selected: string;
  detail?: WorkspaceDetailData;
  refreshSeq: number;
  knowledgeRefreshSeq: number;
  latestDistillJob: HistorianJobSnapshot | null;
  onSelectWorkspace: (id: string) => void;
  onStatus: (text: string, isError?: boolean) => void;
  onChanged: () => void;
  onBeforeWrite?: (kind: "entry" | "identity") => void;
  onWriteFailed?: (kind: "entry" | "identity") => void;
  onDirtyChange?: (dirty: boolean) => void;
  discardSignal?: number;
  onScanEngines?: () => void;
}

/**
 * Standalone-only single-dimension L1 Historian & Global Knowledge tab (`--open hikoo.library-of-ai`).
 * Automatically hidden in embedded main-app mode where bookmark #7 (`written-historian`) owns multi-workspace management.
 */
export const HistorianTab = memo(function HistorianTab({
  active,
  entries,
  selected,
  detail,
  refreshSeq,
  knowledgeRefreshSeq,
  latestDistillJob,
  onSelectWorkspace,
  onStatus,
  onChanged,
  onBeforeWrite,
  onWriteFailed,
  onDirtyChange,
  discardSignal = 0,
  onScanEngines,
}: HistorianTabProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const activeRef = useRef(active);
  activeRef.current = active;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const stateDirtyRef = useRef(true);
  const entriesDirtyRef = useRef(true);
  const stateSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const entriesTimerRef = useRef<number | null>(null);
  const appliedRefreshSeqRef = useRef(refreshSeq);
  const appliedKnowledgeSeqRef = useRef(knowledgeRefreshSeq);
  const jobsCacheRef = useRef<Map<string, HistorianJobSnapshot>>(new Map());
  const jobWorkspacesRef = useRef<Map<string, string>>(new Map());
  const workspaceJobRef = useRef<Map<string, string>>(new Map());
  const activeJobIdRef = useRef<string | null>(null);
  const lastDiscardRef = useRef(discardSignal);

  const [state, setState] = useState<HistorianStateResponse | null>(null);
  const [knowledge, setKnowledge] = useState<KnowledgeEntrySummary[]>([]);
  const [loadingEntries, setLoadingEntries] = useState(false);

  const [configOpen, setConfigOpen] = useState(false);
  const toast = usePaperToast();
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [identitySaveError, setIdentitySaveError] = useState<string | null>(null);

  const [distillOpen, setDistillOpen] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<HistorianJobSnapshot | null>(null);
  const [highlightPath, setHighlightPath] = useState<string | undefined>(undefined);

  const savedIdentityKey = useMemo(
    () => encodeIdentityKey(state?.global ?? state?.historian ?? {}),
    [state],
  );
  const identityDraft = usePageDraftState(savedIdentityKey, {
    entityKey: state ? "library-global-historian-identity" : "loading",
  });
  const { reset: resetIdentityDraft, setDraft: setIdentityDraft } = identityDraft;
  const identityDirty = Boolean(state && identityDraft.dirty);

  useEffect(() => {
    setIdentitySaveError(null);
  }, [identityDraft.changeToken]);

  useEffect(() => {
    onDirtyChange?.(identityDirty);
  }, [identityDirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    if (discardSignal === lastDiscardRef.current) return;
    lastDiscardRef.current = discardSignal;
    resetIdentityDraft();
    setIdentitySaveError(null);
  }, [discardSignal, resetIdentityDraft]);

  const handleIdentityChange = useCallback(
    (nextKey: string) => {
      setIdentityDraft(nextKey);
    },
    [setIdentityDraft],
  );

  const hydrateJobSnapshot = useCallback(
    (snap: HistorianJobSnapshot) => {
      jobsCacheRef.current.set(snap.jobId, snap);
      if (snap.workspaceId && !jobWorkspacesRef.current.has(snap.jobId)) {
        jobWorkspacesRef.current.set(snap.jobId, snap.workspaceId);
      }
      const ownerMatches = () =>
        activeJobIdRef.current === snap.jobId &&
        jobWorkspacesRef.current.get(snap.jobId) === selectedRef.current;
      if (snap.state === "ready" && !snap.draft && bridge) {
        void bridge
          .invoke<HistorianJobSnapshot>("workspaces.historian.jobGet", { jobId: snap.jobId })
          .then((full) => {
            jobsCacheRef.current.set(full.jobId, full);
            if (ownerMatches()) setActiveJob(full);
          })
          .catch((err) => {
            if (ownerMatches()) onStatus(errorText(err), true);
          });
        return;
      }
      if (ownerMatches()) setActiveJob(snap);
    },
    [bridge, onStatus],
  );

  useEffect(() => {
    if (!latestDistillJob) return;
    hydrateJobSnapshot(latestDistillJob);
  }, [activeJobId, hydrateJobSnapshot, latestDistillJob]);

  useEffect(() => {
    const jobId = workspaceJobRef.current.get(selected) ?? null;
    activeJobIdRef.current = jobId;
    setActiveJobId(jobId);
    setActiveJob(jobId ? (jobsCacheRef.current.get(jobId) ?? null) : null);
  }, [selected]);

  const loadState = useCallback(async () => {
    if (!bridge) return;
    const seq = ++stateSeqRef.current;
    try {
      const res = await bridge.invoke<HistorianStateResponse>("workspaces.historian.get", { scope: "global" });
      if (seq !== stateSeqRef.current) return;
      setState(res);
    } catch (err) {
      if (seq === stateSeqRef.current) onStatus(errorText(err), true);
    }
  }, [bridge, onStatus]);

  const loadEntries = useCallback(async () => {
    if (!bridge) return;
    const seq = ++listSeqRef.current;
    setLoadingEntries(true);
    try {
      const res = await bridge.invoke<{ entries: KnowledgeEntrySummary[] }>("workspaces.historian.listEntries", {
        tier: "global",
      });
      if (seq !== listSeqRef.current) return;
      setKnowledge(res.entries);
    } catch (err) {
      if (seq === listSeqRef.current) onStatus(errorText(err), true);
    } finally {
      if (seq === listSeqRef.current) setLoadingEntries(false);
    }
  }, [bridge, onStatus]);

  const scheduleLoadEntries = useCallback(() => {
    if (entriesTimerRef.current !== null) return;
    entriesTimerRef.current = window.setTimeout(() => {
      entriesTimerRef.current = null;
      void loadEntries();
    }, ENTRIES_REFRESH_COALESCE_MS);
  }, [loadEntries]);

  useEffect(
    () => () => {
      if (entriesTimerRef.current !== null) {
        window.clearTimeout(entriesTimerRef.current);
        entriesTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!active) return;
    if (stateDirtyRef.current) {
      stateDirtyRef.current = false;
      void loadState();
    }
    if (entriesDirtyRef.current) {
      entriesDirtyRef.current = false;
      void loadEntries();
    }
  }, [active, loadEntries, loadState]);

  useEffect(() => {
    if (refreshSeq === appliedRefreshSeqRef.current) return;
    appliedRefreshSeqRef.current = refreshSeq;
    if (!activeRef.current) {
      stateDirtyRef.current = true;
      return;
    }
    stateDirtyRef.current = false;
    void loadState();
  }, [loadState, refreshSeq]);

  useEffect(() => {
    if (knowledgeRefreshSeq === appliedKnowledgeSeqRef.current) return;
    appliedKnowledgeSeqRef.current = knowledgeRefreshSeq;
    if (!activeRef.current) {
      entriesDirtyRef.current = true;
      return;
    }
    entriesDirtyRef.current = false;
    scheduleLoadEntries();
  }, [knowledgeRefreshSeq, scheduleLoadEntries]);

  const handleSaveIdentity = async () => {
    if (!bridge || savingIdentity || !identityDirty) return;
    const submittedKey = identityDraft.draft;
    setSavingIdentity(true);
    setIdentitySaveError(null);
    onBeforeWrite?.("identity");
    try {
      const ref = decodeIdentityKey(submittedKey);
      const payload = ref
        ? "harness" in ref
          ? { scope: "global" as const, harnessId: ref.harness }
          : { scope: "global" as const, identityId: ref.identity }
        : { scope: "global" as const, identityId: "", harnessId: "" };
      const saved = await bridge.invoke<HistorianStateResponse>("workspaces.historian.save", payload);
      const nextSavedKey = encodeIdentityKey(saved.global ?? saved.historian ?? {});
      setState(saved);
      identityDraft.commit(nextSavedKey, "library-global-historian-identity");
      const msg = t("library.historian.savedIdentity", "已更新全局默认知识库身份。");
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus(msg);
      onChanged();
    } catch (err) {
      onWriteFailed?.("identity");
      const msg = errorText(err);
      setIdentitySaveError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      setSavingIdentity(false);
    }
  };

  const identityOptions = useMemo<IdentityOption[]>(() => {
    const sorted = [...(state?.identities ?? [])].sort((a, b) => Number(Boolean(b.default)) - Number(Boolean(a.default)));
    return sorted.map((item) => ({
      id: encodeIdentityKey(item.ref ?? (item.default ? { harness: item.harness || item.id } : { identity: item.id })),
      name: item.name,
      avatar: item.avatar,
      description:
        item.description ||
        (item.default ? t("library.historian.identityDefaultDesc", "直接使用本机原生配置，无需新建身份") : undefined),
      userTags: item.userTags,
      tags: item.tags,
      harness: item.targetId || item.harness,
      model: item.model,
    }));
  }, [locale, state?.identities]);

  const selectedIdentity = useMemo(
    () => identityOptions.find((item) => item.id === savedIdentityKey),
    [identityOptions, savedIdentityKey],
  );

  const displayName = selectedIdentity?.name || t("library.historian.unsetIdentity", "未设默认身份");
  const displayAvatar = selectedIdentity?.avatar || null;

  const workspaceOptions = useMemo<WorkspaceOption[]>(
    () =>
      entries.map((w) => ({
        id: w.id,
        name: w.name,
        rootPath: w.rootPath,
        description: w.description,
        userTags: w.userTags,
        archived: w.archived,
        hasGroup: Boolean(w.group),
        groupName: w.group?.name,
        groupLifecycle: w.group?.lifecycle,
        repoCount: w.repoCount,
        rootMissing: w.rootMissing,
      })),
    [entries],
  );

  const selectedWorkspace = useMemo(
    () => entries.find((w) => w.id === selected),
    [entries, selected],
  );

  const globalTiers = useMemo<HistorianTierOption[]>(
    () => [
      {
        tier: "global",
        label: t("library.historian.tierGlobal", "全局知识库"),
        pathPrefix: "~/.hikoo/knowledge",
      },
    ],
    [locale],
  );

  const hasGroup = Boolean(detail?.group);
  const canDistill = Boolean(selected && !detail?.rootMissing && !selectedWorkspace?.rootMissing);

  const workspaceSources = useMemo<HistorianSourceItem[]>(() => {
    if (!selected) return [];
    const name = detail?.workspace.name ?? selectedWorkspace?.name ?? selected;
    return [
      {
        id: `workspace:${selected}`,
        kind: "group",
        title: hasGroup
          ? t("library.historian.sourceGroup", "{name} · 群聊记录与编号文档", { name })
          : t("library.historian.sourceDocs", "{name} · docs/ 顶层 Markdown（编号优先）", { name }),
        workspaceId: selected,
      },
    ];
  }, [detail?.workspace.name, hasGroup, locale, selected, selectedWorkspace?.name]);

  const handleReadEntry = useCallback(
    async (entry: KnowledgeEntrySummary): Promise<KnowledgeEntryDetail> => {
      if (!bridge) throw new Error("UI bridge unavailable.");
      return bridge.invoke<KnowledgeEntryDetail>("workspaces.historian.readEntry", {
        tier: "global",
        relativePath: entry.relativePath,
      });
    },
    [bridge],
  );

  const handleSaveEntry = useCallback(
    async (params: HistorianDistillSaveParams): Promise<KnowledgeEntryDetail> => {
      if (!bridge) throw new Error("UI bridge unavailable.");
      onBeforeWrite?.("entry");
      try {
        const saved = await bridge.invoke<KnowledgeEntryDetail>("workspaces.historian.saveEntry", {
          tier: "global",
          relativePath: params.relativePath,
          mode: params.mode,
          content: params.content,
        });
        onStatus(t("library.historian.savedEntry", "已保存全局知识文档「{path}」。", { path: saved.relativePath }));
        scheduleLoadEntries();
        return saved;
      } catch (err) {
        onWriteFailed?.("entry");
        throw err;
      }
    },
    [bridge, onBeforeWrite, onStatus, onWriteFailed, scheduleLoadEntries],
  );

  const handleStartDistill = useCallback(
    async (params: HistorianDistillRunParams): Promise<HistorianJobStarted> => {
      const sourceWorkspaceId = selectedRef.current;
      if (!bridge || !sourceWorkspaceId) {
        throw new Error(t("library.historian.selectWsRequired", "请先选择工作区作为提炼素材来源。"));
      }
      const ref = decodeIdentityKey(params.identityId);
      const started = await bridge.invoke<HistorianJobStarted>("workspaces.historian.distill", {
        workspaceId: sourceWorkspaceId,
        ...(ref ? ("harness" in ref ? { harnessId: ref.harness } : { identityId: ref.identity }) : {}),
        instruction: params.instruction,
        targetTier: "global",
        ...(params.topic ? { topic: params.topic } : {}),
      });
      jobWorkspacesRef.current.set(started.jobId, sourceWorkspaceId);
      workspaceJobRef.current.set(sourceWorkspaceId, started.jobId);
      const stillOnSource = selectedRef.current === sourceWorkspaceId;
      if (stillOnSource) {
        activeJobIdRef.current = started.jobId;
        setActiveJobId(started.jobId);
      }
      const cached = jobsCacheRef.current.get(started.jobId);
      if (cached && (cached.state !== "ready" || cached.draft)) {
        if (stillOnSource) setActiveJob(cached);
      } else {
        void bridge
          .invoke<HistorianJobSnapshot>("workspaces.historian.jobGet", { jobId: started.jobId })
          .then((snap) => {
            jobsCacheRef.current.set(snap.jobId, snap);
            if (activeJobIdRef.current === snap.jobId && selectedRef.current === sourceWorkspaceId) {
              setActiveJob((prev) => (prev && prev.jobId === snap.jobId && prev.state === "ready" && prev.draft ? prev : snap));
            }
          })
          .catch(() => {});
      }
      onStatus(t("library.historian.jobStarted", "已派发全局知识提炼任务…"));
      return started;
    },
    [bridge, onStatus],
  );

  const handleCancelDistill = useCallback(
    async (jobId: string) => {
      if (!bridge) return;
      try {
        const snap = await bridge.invoke<HistorianJobSnapshot>("workspaces.historian.jobCancel", { jobId });
        jobsCacheRef.current.set(snap.jobId, snap);
        if (activeJobIdRef.current === jobId && jobWorkspacesRef.current.get(jobId) === selectedRef.current) {
          setActiveJob(snap);
        }
        onStatus(t("library.historian.jobCancelled", "已取消本次知识提炼。"));
      } catch (err) {
        onStatus(errorText(err), true);
      }
    },
    [bridge, onStatus],
  );

  const drawerJob =
    activeJob && jobWorkspacesRef.current.get(activeJob.jobId) === selected ? activeJob : null;

  return (
    <div className="library-tab-body">
      <div className="library-tab-toolbar">
        <div className="library-ws-picker">
          <StatusBadge tone="ok">{t("library.historian.l1Scope", "全局知识库 · ~/.hikoo/knowledge/")}</StatusBadge>
          <span className="library-historian-pill">
            <AvatarBadge src={displayAvatar} name={displayName} size="xs" />
            <span>{displayName}</span>
          </span>
        </div>
        <div className="library-tab-actions">
          {entries.length > 0 && (
            <>
              <span className="library-ws-picker-label">{t("library.historian.sourceWs", "提炼素材来源")}</span>
              <WorkspaceSelect
                label={t("library.historian.sourceWs", "提炼素材来源")}
                hideLabel
                size="small"
                align="end"
                className="library-historian-ws-select"
                options={workspaceOptions}
                value={selected}
                onChange={(nextId) => {
                  if (nextId) {
                    recordRecentWorkspace(nextId);
                    onSelectWorkspace(nextId);
                  }
                }}
              />
            </>
          )}
          <Button size="small" onClick={() => setConfigOpen((v) => !v)}>
            {configOpen
              ? t("library.historian.hideIdentityBtn", "收起默认身份")
              : t("library.historian.defaultIdentityBtn", "默认身份")}
          </Button>
        </div>
      </div>

      {configOpen && (
        <div className="library-historian-config">
          <div className="library-historian-identity-row">
            <div className="library-historian-identity-field">
              <Field
                label={t("library.historian.identityLabel", "全局默认提炼身份（仅局部更新 ~/.hikoo/historian.json）")}
                htmlFor={`${idPrefix}-id`}
              >
                <IdentitySelect
                  label={t("library.historian.defaultIdentityBtn", "默认身份")}
                  options={identityOptions}
                  value={identityDraft.draft}
                  onChange={handleIdentityChange}
                  allowEmpty
                  emptyLabel={t("library.historian.identityEmpty", "未指定默认身份")}
                  placeholder={t("library.historian.identityPh", "选择本机原生引擎或自定义身份…")}
                  searchPlaceholder={t("library.historian.identitySearchPh", "搜索名称、我的标签或引擎…")}
                  emptyAction={
                    onScanEngines
                      ? {
                          label: tr("shared.identity.emptyScanBtn", "尚未登记本机 AI 工具 · 一键扫描登记"),
                          hint: tr(
                            "shared.identity.emptyScanHint",
                            "扫描本机已装 AI 工具，完成信任签认后自动返回当前草稿并选中。",
                          ),
                          onClick: onScanEngines,
                        }
                      : undefined
                  }
                />
              </Field>
            </div>
          </div>
        </div>
      )}

      <div className="library-knowledge-wrap">
        <KnowledgeBrowser
          entries={knowledge}
          tiers={globalTiers}
          loading={loadingEntries}
          highlightPath={highlightPath}
          highlightTier={highlightPath ? "global" : undefined}
          onRead={handleReadEntry}
          onSave={handleSaveEntry}
          onRefresh={scheduleLoadEntries}
          onTriggerDistill={canDistill ? () => setDistillOpen(true) : undefined}
          distillButtonLabel={t("library.historian.distillAction", "知识提炼…")}
        />
      </div>

      <PageSaveBar
        mode="edit"
        dirty={identityDirty}
        saving={savingIdentity}
        canSave={Boolean(state) && !savingIdentity}
        dirtySections={
          identityDirty
            ? [
                {
                  id: "default-identity",
                  label: t("library.historian.defaultIdentityBtn", "默认身份"),
                  onJump: () => setConfigOpen(true),
                },
              ]
            : undefined
        }
        errorText={identitySaveError}
        changeToken={identityDraft.changeToken}
        onSave={handleSaveIdentity}
        onReset={() => {
          setIdentitySaveError(null);
          identityDraft.reset();
        }}
      />

      <HistorianDistillDrawer
        key={selected || "global"}
        open={distillOpen}
        onClose={() => setDistillOpen(false)}
        title={t("library.historian.distillTitle", "全局知识提炼（L1）")}
        eyebrow={t("library.historian.distillEyebrow", "单维度全局沉淀 · 产物固定写入 ~/.hikoo/knowledge/")}
        identities={identityOptions}
        defaultIdentityId={savedIdentityKey}
        sources={workspaceSources}
        sourceSummary={
          hasGroup
            ? t("library.historian.sourceSummaryGroup", "来源：群聊记录与编号文档（产物写入全局知识库）")
            : t("library.historian.sourceSummaryDocs", "来源：工作区 docs/ 顶层 Markdown（产物写入全局知识库）")
        }
        tiers={globalTiers}
        defaultTier="global"
        existingEntries={knowledge}
        activeJob={drawerJob}
        onStartJob={handleStartDistill}
        onCancelJob={handleCancelDistill}
        onSave={async (params) => {
          const saved = await handleSaveEntry(params);
          return { tier: "global", relativePath: saved.relativePath };
        }}
        onOpenSaved={(saved) => {
          setHighlightPath(saved.relativePath);
          setDistillOpen(false);
          workspaceJobRef.current.delete(selectedRef.current);
          activeJobIdRef.current = null;
          setActiveJobId(null);
          setActiveJob(null);
        }}
        savedActionLabel={t("library.historian.savedAction", "在知识库中查看 →")}
      />
    </div>
  );
});
