import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isMacShortcutPlatform } from "@hikoo-core/ai-weaver-ui";
import {
  ActionMenu,
  ActionableErrorNotice,
  Button,
  canOfferSystemDefaultOpen,
  EmptyState,
  Field,
  isUnrecognizedKeyRpcError,
  LightDialog,
  LocalFileFallbackActions,
  LocalMediaPlayer,
  MarkdownContent,
  Notice,
  StatusBadge,
  dialogStack,
  useKeepViewAlive,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import {
  errorText,
  formatByteSize,
  libraryErrorOverrides,
  localizeWorkspaceReason,
  parseDirtyGitConfirmation,
  shortTime,
  type WorkspaceDetailData,
  type WorkspaceExternalRoot,
  type WorkspaceFileCreateResponse,
  type WorkspaceFileEntry,
  type WorkspaceFileReadResponse,
  type WorkspaceFileWriteResponse,
  type WorkspaceFilesListResponse,
  type WorkspaceFilesTrashResponse,
  type WorkspaceRepoGitSummary,
} from "../library-types.js";
import {
  buildSelectionIndex,
  collapseSelectedPaths,
  getWorkspaceFileCheckState,
  isWorkspaceFileSelectable,
  pruneSelectedPaths,
  reconcilePendingTrashPaths,
  resolveWorkspaceFilesReloadFilter,
  selectAllRootSelectable,
  type DirectoryListingMeta,
} from "../../../src/workspace-files-selection.js";
import {
  detectTextEol,
  normalizeTextToLf,
  restoreTextEol,
  type TextEol,
} from "../library-validation.js";
import {
  EMPTY_BATCH_SELECTION,
  expandEvictedRolledUpParents,
  pruneBatchSelectionAfterTrash,
  reconcileBatchSelection,
  toggleBatchSelection,
  type WorkspaceBatchSelection,
} from "../workspace-batch-selection.js";
import {
  MAX_RENDERED_DIR_ENTRIES,
  ancestorDirsForPath,
  buildCreatedFileReadState,
  buildExternalRootDisplayMap,
  classifyWorkspaceFileSaveError,
  describeConfirmTarget,
  filterDirtyWorkspaceRepos,
  formatWorkspaceDisplayPath,
  isExternalRootKey,
  isProtectedWorkspaceFilePath,
  normalizeNewWorkspaceFilePath,
  pathMatchesDeleted,
  pruneDirectoryCacheForRefresh,
  pruneOversizedExpandedDirs,
  readonlyLabelSpec,
  removeDirectorySubtreeCache,
  sliceRenderedDirEntries,
  splitEntryPath,
  summarizeVisibleHiddenCount,
} from "../workspace-files-model.js";
import { WorkspaceFileRow, type WorkspaceFileRowActions } from "./WorkspaceFileRow.js";
import {
  WorkspaceFilesConfirmDialogs,
  type PendingDiscardAction,
  type PendingTrashState,
} from "./WorkspaceFilesConfirmDialogs.js";

type DirectoryLoadOutcome =
  | { kind: "ok"; data: WorkspaceFilesListResponse; seq: number }
  | { kind: "stale" }
  | { kind: "not_found" }
  | { kind: "error"; error: unknown };

function isDirectoryNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; details?: { code?: unknown } };
  const detailCode = typeof e.details?.code === "string" ? e.details.code : "";
  return (
    e.code === "NOT_FOUND" ||
    detailCode === "WORKSPACE_FILE_NOT_FOUND" ||
    detailCode === "LOCATION_REMOVED" ||
    detailCode === "NOT_FOUND"
  );
}

export interface WorkspaceFilesPaneProps {
  active: boolean;
  detail: WorkspaceDetailData;
  focusDocsSeq: number;
  refreshSignal: number;
  onDirtyChange?: (dirty: boolean, filePath?: string | null) => void;
  saveEditorRef?: { current: (() => Promise<boolean>) | null };
  onGoRebindRoot: () => void;
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean }) => void;
  onWorkspaceChanged: () => void;
  onRefreshEntries?: () => void;
  onStatus?: (text: string, isError?: boolean) => void;
}

const LEGACY_WORKSPACE_FILE_READ_KEYS = ["includeMedia", "includeMediaStream"] as const;

export const WorkspaceFilesPane = memo(function WorkspaceFilesPane({
  active,
  detail,
  focusDocsSeq,
  refreshSignal,
  onDirtyChange,
  saveEditorRef,
  onGoRebindRoot,
  onUnregister,
  onWorkspaceChanged,
  onRefreshEntries,
  onStatus,
}: WorkspaceFilesPaneProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const isLocalRuntime = Boolean(bridge) && (bridge?.nodeId ?? "local") === "local";
  const canNativeDesktopOpen = isLocalRuntime;
  const isMac = isMacShortcutPlatform(bridge?.platform);

  const [onlyChanged, setOnlyChanged] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [imageErrorKey, setImageErrorKey] = useState<string | null>(null);

  const [rootData, setRootData] = useState<WorkspaceFilesListResponse | null>(null);
  const [knownExternalRoots, setKnownExternalRoots] = useState<WorkspaceExternalRoot[]>([]);
  const [rootLoading, setRootLoading] = useState(false);
  const [dirStatsLoading, setDirStatsLoading] = useState<Record<string, boolean>>({});
  const [rootStatsFailed, setRootStatsFailed] = useState(false);
  const [rootError, setRootError] = useState<unknown>(null);
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [dirMeta, setDirMeta] = useState<Record<string, DirectoryListingMeta>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});

  const [batchMode, setBatchMode] = useState(false);
  const [batchSelection, setBatchSelection] = useState<WorkspaceBatchSelection>(EMPTY_BATCH_SELECTION);
  const selectedPaths = batchSelection.paths;
  const [activePath, setActivePath] = useState<string | null>(null);
  const [activeDeleted, setActiveDeleted] = useState(false);
  const [fileData, setFileData] = useState<WorkspaceFileReadResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<unknown>(null);

  const [editMode, setEditMode] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [fileEol, setFileEol] = useState<TextEol>("\n");
  const [saving, setSaving] = useState(false);

  const [pendingTrash, setPendingTrash] = useState<PendingTrashState | null>(null);
  const [trashing, setTrashing] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createPath, setCreatePath] = useState("");
  const [createError, setCreateError] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingTrashRootRef = useRef<string | null>(null);

  const listSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const lastFocusDocsRef = useRef(0);
  const lastRefreshSignalRef = useRef(refreshSignal);
  const pendingRefreshRef = useRef(false);
  const selfMutateUntilRef = useRef(0);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const rootDataRef = useRef(rootData);
  rootDataRef.current = rootData;
  const onlyChangedRef = useRef(onlyChanged);
  onlyChangedRef.current = onlyChanged;
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
  const dirMetaRef = useRef(dirMeta);
  dirMetaRef.current = dirMeta;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const oversizedDirsRef = useRef<Set<string>>(new Set());
  const lastHiddenSummaryRef = useRef<{ count: number; hasUnloadedExternal: boolean }>({
    count: 0,
    hasUnloadedExternal: false,
  });
  const subdirStatsActiveRef = useRef(0);
  const subdirStatsQueueRef = useRef<Array<() => void>>([]);
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const activeDeletedRef = useRef(activeDeleted);
  activeDeletedRef.current = activeDeleted;
  const fileDataRef = useRef(fileData);
  fileDataRef.current = fileData;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const detailIdRef = useRef(detail.id);
  detailIdRef.current = detail.id;
  const detailRootMissingRef = useRef(detail.rootMissing);
  detailRootMissingRef.current = detail.rootMissing;
  const detailRootPathRef = useRef(detail.rootPath);
  detailRootPathRef.current = detail.rootPath;
  const fileRootPathRef = useRef<string | null>(null);
  const lastWorkspaceIdRef = useRef<string | null>(null);
  const prevRootMissingRef = useRef<boolean>(detail.rootMissing);
  const prevRootPathRef = useRef<string>(detail.rootPath);
  const conflictToastIdRef = useRef<string | null>(null);
  const dismissConflictToast = useCallback(() => {
    if (conflictToastIdRef.current) {
      toast.dismiss(conflictToastIdRef.current);
      conflictToastIdRef.current = null;
    }
  }, [toast]);

  useEffect(() => {
    dismissConflictToast();
    return () => {
      dismissConflictToast();
    };
  }, [detail.id, activePath, dismissConflictToast]);

  const editBaseContent = useMemo(() => normalizeTextToLf(fileData?.content ?? ""), [fileData?.content]);

  const canEditActiveFile = Boolean(
    !activeDeleted &&
      !fileLoading &&
      fileData &&
      fileData.relativePath === activePath &&
      fileData.kind === "text" &&
      fileData.editable &&
      !fileData.tooLarge,
  );

  const editorDirty = Boolean(
    editMode &&
      canEditActiveFile &&
      editDraft !== editBaseContent,
  );
  const editorDirtyRef = useRef(editorDirty);
  editorDirtyRef.current = editorDirty;

  useKeepViewAlive(editorDirty || saving, "dirty");

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    const dirtyFile = editorDirty ? (fileData?.relativePath ?? activePath) : null;
    onDirtyChangeRef.current?.(editorDirty, dirtyFile);
  }, [activePath, editorDirty, fileData?.relativePath]);

  useEffect(() => () => onDirtyChangeRef.current?.(false, null), []);

  const setPathStatsLoading = useCallback((pathKey: string, loading: boolean) => {
    setDirStatsLoading((prev) => {
      if (loading) {
        return prev[pathKey] ? prev : { ...prev, [pathKey]: true };
      }
      if (!prev[pathKey]) return prev;
      const next = { ...prev };
      delete next[pathKey];
      return next;
    });
  }, []);

  const drainSubdirStatsQueue = useCallback(() => {
    const MAX_CONCURRENT_SUBDIR_STATS = 3;
    while (subdirStatsActiveRef.current < MAX_CONCURRENT_SUBDIR_STATS && subdirStatsQueueRef.current.length > 0) {
      const next = subdirStatsQueueRef.current.shift();
      if (next) next();
    }
  }, []);

  const reconcileFilterSelections = useCallback(
    (
      nextDirEntries: Readonly<Record<string, readonly WorkspaceFileEntry[]>>,
      nextDirMeta: Readonly<Record<string, DirectoryListingMeta>>,
      nextShowHidden: boolean,
      nextOnlyChanged: boolean,
      nextExternalRoots?: readonly WorkspaceExternalRoot[],
    ) => {
      const fullCtx = {
        dirEntries: nextDirEntries,
        dirMeta: nextDirMeta,
        showHidden: nextShowHidden,
        onlyChanged: nextOnlyChanged,
        externalRoots: nextExternalRoots,
      };
      setBatchSelection((prev) => {
        if (prev.paths.length === 0) return prev;
        const rolledDirs = Object.keys(prev.rolledUpSources);
        const canReconcileRollups =
          nextOnlyChanged ||
          rolledDirs.length === 0 ||
          rolledDirs.every((dir) => Object.hasOwn(nextDirMeta, dir));
        let next: WorkspaceBatchSelection;
        if (canReconcileRollups) {
          next = reconcileBatchSelection(prev, fullCtx);
        } else {
          const kept = pruneSelectedPaths(prev.paths, fullCtx);
          if (kept.length === 0) {
            next = EMPTY_BATCH_SELECTION;
          } else {
            const keptSet = new Set(kept);
            const nextRolled: Record<string, string[]> = {};
            for (const [dir, sources] of Object.entries(prev.rolledUpSources)) {
              if (keptSet.has(dir)) nextRolled[dir] = sources;
            }
            next = { paths: kept, rolledUpSources: nextRolled };
          }
        }
        if (
          next.paths.length === prev.paths.length &&
          next.paths.every((p, idx) => p === prev.paths[idx]) &&
          Object.keys(next.rolledUpSources).length === Object.keys(prev.rolledUpSources).length
        ) {
          return prev;
        }
        return next;
      });
      setPendingTrash((prev) => {
        const next = reconcilePendingTrashPaths(prev, fullCtx);
        if (!next && prev?.filterScoped) pendingTrashRootRef.current = null;
        return next;
      });
    },
    [],
  );

  const invalidateDirectoryCache = useCallback((mode: "all-subdirs" | "collapsed-subdirs") => {
    const prunedEntries = pruneDirectoryCacheForRefresh(dirEntriesRef.current, expandedDirsRef.current, mode);
    dirEntriesRef.current = prunedEntries;
    dirMetaRef.current = {};
    setDirEntries((prev) => pruneDirectoryCacheForRefresh(prev, expandedDirsRef.current, mode));
    // Clear directory completeness metadata until fresh responses for the current filter/refresh arrive.
    setDirMeta((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setLoadingDirs((prev) => pruneDirectoryCacheForRefresh(prev, expandedDirsRef.current, mode));
    setDirStatsLoading((prev) => pruneDirectoryCacheForRefresh(prev, expandedDirsRef.current, mode));
    setBatchSelection((prev) => expandEvictedRolledUpParents(prev, prunedEntries));
  }, []);

  const evictSubdirCache = useCallback((dirPaths: readonly string[]) => {
    if (dirPaths.length === 0) return;
    const prunedEntries = removeDirectorySubtreeCache(dirEntriesRef.current, dirPaths);
    dirEntriesRef.current = prunedEntries;
    dirMetaRef.current = removeDirectorySubtreeCache(dirMetaRef.current, dirPaths);
    setDirEntries((prev) => removeDirectorySubtreeCache(prev, dirPaths));
    setDirMeta((prev) => removeDirectorySubtreeCache(prev, dirPaths));
    setLoadingDirs((prev) => removeDirectorySubtreeCache(prev, dirPaths));
    setDirStatsLoading((prev) => removeDirectorySubtreeCache(prev, dirPaths));
    setBatchSelection((prev) => expandEvictedRolledUpParents(prev, prunedEntries));
  }, []);

  const invalidateDirectoryListing = useCallback((nextOnlyChanged: boolean) => {
    listSeqRef.current += 1;
    subdirStatsQueueRef.current = [];
    onlyChangedRef.current = nextOnlyChanged;
    rootDataRef.current = null;
    dirEntriesRef.current = {};
    dirMetaRef.current = {};
    setRootLoading(true);
    setRootData(null);
    setDirEntries({});
    setDirMeta({});
    setLoadingDirs({});
    setDirStatsLoading({});
    setRootStatsFailed(false);
    setRootError(null);
    setBatchSelection(EMPTY_BATCH_SELECTION);
    setPendingTrash((prev) => {
      if (!prev?.filterScoped) return prev;
      pendingTrashRootRef.current = null;
      return null;
    });
  }, []);

  const loadDirectory = useCallback(
    async (
      workspaceId: string,
      relativePath: string,
      opts: {
        showHidden: boolean;
        onlyChanged: boolean;
        silentSubdirError?: boolean;
        shallow?: boolean;
        expectedSeq?: number;
      },
    ): Promise<DirectoryLoadOutcome> => {
      if (!bridge || !workspaceId) return { kind: "error", error: new Error("bridge unavailable") };
      const isRoot = relativePath === "";
      const seq = isRoot ? ++listSeqRef.current : (opts.expectedSeq ?? listSeqRef.current);
      const useShallow = opts.shallow ?? !opts.onlyChanged;
      if (isRoot) {
        subdirStatsQueueRef.current = [];
        setRootLoading(true);
        setDirStatsLoading({});
        setRootStatsFailed(false);
        setRootError(null);
      } else {
        setLoadingDirs((prev) => ({ ...prev, [relativePath]: true }));
      }
      try {
        const res = await bridge.invoke<WorkspaceFilesListResponse>(
          "workspaces.files.list",
          {
            workspaceId,
            ...(relativePath ? { relativePath } : {}),
            showHidden: opts.showHidden,
            onlyChanged: opts.onlyChanged,
            ...(useShallow ? { shallow: true } : {}),
          },
        );
        if (
          seq !== listSeqRef.current ||
          detailIdRef.current !== workspaceId ||
          onlyChangedRef.current !== opts.onlyChanged
        ) {
          return { kind: "stale" };
        }
        if (!isRoot && !expandedDirsRef.current[relativePath]) {
          return { kind: "stale" };
        }
        const meta: DirectoryListingMeta = {
          hiddenCount: res.hiddenCount ?? 0,
          truncated: Boolean(res.truncated),
        };
        if (isRoot) {
          const nextEntries: Record<string, WorkspaceFileEntry[]> = opts.onlyChanged
            ? { "": res.entries }
            : { ...dirEntriesRef.current, "": res.entries };
          const nextMeta: Record<string, DirectoryListingMeta> = opts.onlyChanged
            ? { "": meta }
            : { ...dirMetaRef.current, "": meta };
          rootDataRef.current = res;
          dirEntriesRef.current = nextEntries;
          dirMetaRef.current = nextMeta;
          setRootData(res);
          setKnownExternalRoots(res.externalRoots ?? []);
          setDirEntries(nextEntries);
          setDirMeta(nextMeta);
          reconcileFilterSelections(nextEntries, nextMeta, opts.showHidden, opts.onlyChanged, res.externalRoots);
          if (useShallow && !opts.onlyChanged && res.statsPending) {
            setPathStatsLoading("", true);
            setRootStatsFailed(false);
            void bridge
              .invoke<WorkspaceFilesListResponse>("workspaces.files.list", {
                workspaceId,
                showHidden: opts.showHidden,
                onlyChanged: false,
                shallow: false,
              })
              .then((fullRes) => {
                if (seq !== listSeqRef.current || detailIdRef.current !== workspaceId) return;
                const fullMeta: DirectoryListingMeta = {
                  hiddenCount: fullRes.hiddenCount ?? 0,
                  truncated: Boolean(fullRes.truncated),
                };
                const nextFullEntries = { ...dirEntriesRef.current, "": fullRes.entries };
                const nextFullMeta = { ...dirMetaRef.current, "": fullMeta };
                rootDataRef.current = { ...fullRes, statsPending: false };
                dirEntriesRef.current = nextFullEntries;
                dirMetaRef.current = nextFullMeta;
                setRootStatsFailed(false);
                setRootData({ ...fullRes, statsPending: false });
                setKnownExternalRoots(fullRes.externalRoots ?? []);
                setDirEntries(nextFullEntries);
                setDirMeta(nextFullMeta);
                reconcileFilterSelections(nextFullEntries, nextFullMeta, opts.showHidden, false, fullRes.externalRoots);
              })
              .catch(() => {
                // Preserve Phase 1 shallow directory entries and exit calculating state cleanly on Phase 2 failure.
                if (seq === listSeqRef.current && detailIdRef.current === workspaceId) {
                  setRootStatsFailed(true);
                  setRootData((prev) => (prev ? { ...prev, statsPending: false } : prev));
                }
              })
              .finally(() => {
                if (seq === listSeqRef.current && detailIdRef.current === workspaceId) {
                  setPathStatsLoading("", false);
                }
              });
          }
        } else {
          if (res.entries.length > MAX_RENDERED_DIR_ENTRIES) {
            oversizedDirsRef.current.add(relativePath);
          } else {
            oversizedDirsRef.current.delete(relativePath);
          }
          const nextSubEntries = { ...dirEntriesRef.current, [relativePath]: res.entries };
          const nextSubMeta = { ...dirMetaRef.current, [relativePath]: meta };
          dirEntriesRef.current = nextSubEntries;
          dirMetaRef.current = nextSubMeta;
          setDirEntries(nextSubEntries);
          setDirMeta(nextSubMeta);
          reconcileFilterSelections(
            nextSubEntries,
            nextSubMeta,
            opts.showHidden,
            opts.onlyChanged,
            rootDataRef.current?.externalRoots,
          );
          if (useShallow && !opts.onlyChanged && res.statsPending) {
            const runSubdirPhase2 = () => {
              if (
                seq !== listSeqRef.current ||
                detailIdRef.current !== workspaceId ||
                !expandedDirsRef.current[relativePath]
              ) {
                setPathStatsLoading(relativePath, false);
                drainSubdirStatsQueue();
                return;
              }
              subdirStatsActiveRef.current += 1;
              void bridge
                .invoke<WorkspaceFilesListResponse>("workspaces.files.list", {
                  workspaceId,
                  relativePath,
                  showHidden: opts.showHidden,
                  onlyChanged: false,
                  shallow: false,
                })
                .then((fullSub) => {
                  if (
                    seq !== listSeqRef.current ||
                    detailIdRef.current !== workspaceId ||
                    !expandedDirsRef.current[relativePath]
                  ) {
                    return;
                  }
                  if (fullSub.entries.length > MAX_RENDERED_DIR_ENTRIES) {
                    oversizedDirsRef.current.add(relativePath);
                  } else {
                    oversizedDirsRef.current.delete(relativePath);
                  }
                  const fullSubMeta: DirectoryListingMeta = {
                    hiddenCount: fullSub.hiddenCount ?? 0,
                    truncated: Boolean(fullSub.truncated),
                  };
                  const nextFullSubEntries = { ...dirEntriesRef.current, [relativePath]: fullSub.entries };
                  const nextFullSubMeta = { ...dirMetaRef.current, [relativePath]: fullSubMeta };
                  dirEntriesRef.current = nextFullSubEntries;
                  dirMetaRef.current = nextFullSubMeta;
                  setDirEntries(nextFullSubEntries);
                  setDirMeta(nextFullSubMeta);
                  reconcileFilterSelections(
                    nextFullSubEntries,
                    nextFullSubMeta,
                    opts.showHidden,
                    false,
                    rootDataRef.current?.externalRoots,
                  );
                })
                .catch(() => {
                  // Keep Phase 1 direct entries intact if subtree Git/size enrichment fails.
                })
                .finally(() => {
                  subdirStatsActiveRef.current = Math.max(0, subdirStatsActiveRef.current - 1);
                  if (seq === listSeqRef.current && detailIdRef.current === workspaceId) {
                    setPathStatsLoading(relativePath, false);
                  }
                  drainSubdirStatsQueue();
                });
            };
            setPathStatsLoading(relativePath, true);
            subdirStatsQueueRef.current.push(runSubdirPhase2);
            drainSubdirStatsQueue();
          }
        }
        onStatus?.("", false);
        return { kind: "ok", data: res, seq };
      } catch (err) {
        if (seq !== listSeqRef.current || detailIdRef.current !== workspaceId) return { kind: "stale" };
        const notFoundDir = isDirectoryNotFoundError(err);
        const msg = errorText(err);
        if (isRoot) {
          if (rootDataRef.current) {
            onStatus?.(msg, true);
            toast.push({ tone: "error", text: msg });
          } else {
            setRootError(err);
          }
        } else {
          evictSubdirCache([relativePath]);
          if (!opts.silentSubdirError) {
            onStatus?.(msg, true);
            toast.push({ tone: "error", text: msg });
          }
        }
        return notFoundDir ? { kind: "not_found" } : { kind: "error", error: err };
      } finally {
        if (isRoot) {
          if (seq === listSeqRef.current) setRootLoading(false);
        } else if (seq === listSeqRef.current) {
          setLoadingDirs((prev) => {
            if (!prev[relativePath]) return prev;
            const next = { ...prev };
            delete next[relativePath];
            return next;
          });
        }
      }
    },
    [bridge, drainSubdirStatsQueue, evictSubdirCache, onStatus, reconcileFilterSelections, setPathStatsLoading, toast],
  );

  const openFile = useCallback(
    async (workspaceId: string, relativePath: string, opts?: { deleted?: boolean; preserveEditMode?: boolean }) => {
      if (!workspaceId || !relativePath) return;
      if (opts?.deleted) {
        readSeqRef.current += 1;
        activePathRef.current = relativePath;
        setActivePath(relativePath);
        activeDeletedRef.current = true;
        setActiveDeleted(true);
        setFileLoading(false);
        fileDataRef.current = null;
        fileRootPathRef.current = null;
        setFileData(null);
        setFileError(null);
        setEditMode(false);
        setEditDraft("");
        setFileEol("\n");
        return;
      }
      if (!bridge) return;
      const preserveEditMode = Boolean(opts?.preserveEditMode);
      const sameOpenFile = Boolean(preserveEditMode && fileDataRef.current?.relativePath === relativePath);
      const seq = ++readSeqRef.current;
      const loadRootPath = detailRootPathRef.current;
      if (!sameOpenFile) {
        setEditMode(false);
        fileDataRef.current = null;
        fileRootPathRef.current = null;
        setFileData(null);
        setEditDraft("");
        setFileEol("\n");
      }
      activePathRef.current = relativePath;
      setActivePath(relativePath);
      activeDeletedRef.current = false;
      setActiveDeleted(false);
      setFileLoading(true);
      setFileError(null);
      try {
        let res: WorkspaceFileReadResponse;
        try {
          res = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
            workspaceId,
            relativePath,
            includeMedia: true,
            includeMediaStream: isLocalRuntime,
          });
        } catch (err) {
          if (isUnrecognizedKeyRpcError(err, LEGACY_WORKSPACE_FILE_READ_KEYS)) {
            res = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
              workspaceId,
              relativePath,
            });
          } else {
            throw err;
          }
        }
        if (seq !== readSeqRef.current) return;
        if (detailIdRef.current !== workspaceId || activePathRef.current !== relativePath) return;
        if (preserveEditMode && editorDirtyRef.current) return;
        const rawText = res.content ?? "";
        fileDataRef.current = res;
        fileRootPathRef.current = loadRootPath;
        setFileData(res);
        setFileEol(detectTextEol(rawText));
        setEditDraft(normalizeTextToLf(rawText));
        if (preserveEditMode && (res.kind !== "text" || !res.editable)) {
          setEditMode(false);
        }
        onStatus?.("", false);
      } catch (err) {
        if (seq !== readSeqRef.current) return;
        if (detailIdRef.current !== workspaceId || activePathRef.current !== relativePath) return;
        if (preserveEditMode && editorDirtyRef.current) {
          onStatus?.(errorText(err), true);
          return;
        }
        fileDataRef.current = null;
        fileRootPathRef.current = null;
        setFileData(null);
        setEditDraft("");
        setFileEol("\n");
        setEditMode(false);
        setFileError(err);
      } finally {
        if (seq === readSeqRef.current) setFileLoading(false);
      }
    },
    [bridge, isLocalRuntime, onStatus],
  );

  const handleRefreshMediaStream = useCallback(async (): Promise<string | null> => {
    const workspaceId = detailIdRef.current;
    const relativePath = activePathRef.current;
    if (!bridge || !isLocalRuntime || !workspaceId || !relativePath) return null;
    const seq = readSeqRef.current;
    const res = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
      workspaceId,
      relativePath,
      includeMedia: true,
      includeMediaStream: true,
    });
    if (
      seq !== readSeqRef.current ||
      detailIdRef.current !== workspaceId ||
      activePathRef.current !== relativePath
    ) {
      return null;
    }
    const nextUrl = res.mediaStreamUrl?.trim() ? res.mediaStreamUrl : null;
    if (nextUrl) {
      fileDataRef.current = res;
      setFileData(res);
    }
    return nextUrl;
  }, [bridge, isLocalRuntime]);

  const guardEditorThen = useCallback(
    (run: () => void) => {
      if (editorDirty && fileData) {
        const fallbackName = formatWorkspaceDisplayPath(
          fileData.relativePath,
          externalRootDisplayMapRef.current,
        ).displayPath;
        setPendingDiscard({ fileName: fileData.name || fallbackName, run });
        return;
      }
      run();
    },
    [editorDirty, fileData],
  );
  const guardEditorThenRef = useRef(guardEditorThen);
  guardEditorThenRef.current = guardEditorThen;

  const reloadAll = useCallback(
    async (opts?: {
      showHidden?: boolean;
      onlyChanged?: boolean;
      keepExpanded?: boolean;
      syncOpenFile?: boolean;
      invalidateAllSubdirs?: boolean;
    }): Promise<{ hasDocsDir: boolean; seq: number } | null> => {
      if (detailRootMissingRef.current) return null;
      const reloadWsId = detailIdRef.current;
      const { showHidden: nextShowHidden, onlyChanged: nextOnlyChanged } = resolveWorkspaceFilesReloadFilter(
        { showHidden: showHiddenRef.current, onlyChanged: onlyChangedRef.current },
        opts,
      );
      const prunedOversized = pruneOversizedExpandedDirs(
        expandedDirsRef.current,
        dirEntriesRef.current,
        MAX_RENDERED_DIR_ENTRIES,
        oversizedDirsRef.current,
      );
      if (prunedOversized.droppedDirs.length > 0) {
        expandedDirsRef.current = prunedOversized.expandedDirs;
        setExpandedDirs(prunedOversized.expandedDirs);
        for (const dir of prunedOversized.droppedDirs) oversizedDirsRef.current.delete(dir);
      }
      const invalidateMode = opts?.invalidateAllSubdirs || nextOnlyChanged ? "all-subdirs" : "collapsed-subdirs";
      invalidateDirectoryCache(invalidateMode);
      const expandedToReload =
        !nextOnlyChanged && opts?.keepExpanded !== false
          ? Object.keys(expandedDirsRef.current).filter((k) => expandedDirsRef.current[k])
          : [];
      const rootOutcome = await loadDirectory(reloadWsId, "", { showHidden: nextShowHidden, onlyChanged: nextOnlyChanged });
      if (rootOutcome.kind !== "ok") return null;
      const reloadSeq = rootOutcome.seq;
      if (detailIdRef.current !== reloadWsId || listSeqRef.current !== reloadSeq) return null;
      const freshEntries: Record<string, WorkspaceFileEntry[]> = {
        "": rootOutcome.data.entries,
      };
      const freshMeta: Record<string, DirectoryListingMeta> = {
        "": {
          hiddenCount: rootOutcome.data.hiddenCount ?? 0,
          truncated: Boolean(rootOutcome.data.truncated),
        },
      };
      const completeParents = new Set<string>();
      if (!rootOutcome.data.truncated && !nextOnlyChanged) {
        completeParents.add("");
      }
      const availableExternalRoots = new Set(
        (rootOutcome.data.externalRoots ?? [])
          .filter((root) => !root.unavailable)
          .map((root) => root.relativePath),
      );
      if (expandedToReload.length > 0) {
        const sortedDirs = [...expandedToReload].sort(
          (a, b) => a.split("/").length - b.split("/").length,
        );
        const staleDirs: string[] = [];
        const reloadableDirs: string[] = [];
        for (const dir of sortedDirs) {
          const firstSeg = dir.includes("/") ? dir.slice(0, dir.indexOf("/")) : dir;
          if (isExternalRootKey(firstSeg) && !availableExternalRoots.has(firstSeg)) {
            staleDirs.push(dir);
          } else {
            reloadableDirs.push(dir);
          }
        }
        const subResults = await Promise.all(
          reloadableDirs.map(async (dir) => {
            const sub = await loadDirectory(reloadWsId, dir, {
              showHidden: nextShowHidden,
              onlyChanged: false,
              silentSubdirError: true,
              expectedSeq: reloadSeq,
            });
            return [dir, sub] as const;
          }),
        );
        if (detailIdRef.current !== reloadWsId || listSeqRef.current !== reloadSeq) return null;
        const succeededSubdirs = new Set<string>();
        for (const [dir, sub] of subResults) {
          if (sub.kind === "ok") {
            freshEntries[dir] = sub.data.entries;
            freshMeta[dir] = {
              hiddenCount: sub.data.hiddenCount ?? 0,
              truncated: Boolean(sub.data.truncated),
            };
            succeededSubdirs.add(dir);
            if (!sub.data.truncated && !nextOnlyChanged) {
              completeParents.add(dir);
            }
          } else if (sub.kind === "not_found") {
            staleDirs.push(dir);
          }
        }
        for (const dir of reloadableDirs) {
          if (staleDirs.includes(dir) || succeededSubdirs.has(dir)) continue;
          if (isExternalRootKey(dir)) continue;
          const { dirPath: parentPath } = splitEntryPath(dir);
          if (!completeParents.has(parentPath)) continue;
          if (!nextShowHidden && dir.split("/").some((seg) => seg.startsWith("."))) continue;
          const parentEntries = freshEntries[parentPath];
          if (
            parentEntries &&
            !parentEntries.some((entry) => entry.kind === "dir" && entry.relativePath === dir)
          ) {
            staleDirs.push(dir);
          }
        }
        if (staleDirs.length > 0) {
          const protectedDirtyPath = editorDirtyRef.current ? activePathRef.current : null;
          const prunableDirs = protectedDirtyPath
            ? staleDirs.filter((dir) => !pathMatchesDeleted(protectedDirtyPath, [dir]))
            : staleDirs;
          if (prunableDirs.length > 0) {
            for (const key of Object.keys(freshEntries)) {
              if (key && pathMatchesDeleted(key, prunableDirs)) {
                delete freshEntries[key];
                delete freshMeta[key];
              }
            }
            evictSubdirCache(prunableDirs);
            setExpandedDirs((prev) => {
              const next = removeDirectorySubtreeCache(prev, prunableDirs);
              if (next !== prev) expandedDirsRef.current = next;
              return next;
            });
          }
          if (activePathRef.current && pathMatchesDeleted(activePathRef.current, staleDirs)) {
            if (!editorDirtyRef.current) {
              activeDeletedRef.current = true;
              setActiveDeleted(true);
            }
          }
        }
      }
      if (detailIdRef.current !== reloadWsId || listSeqRef.current !== reloadSeq) return null;
      reconcileFilterSelections(freshEntries, freshMeta, nextShowHidden, nextOnlyChanged, rootOutcome.data.externalRoots);
      if (opts?.syncOpenFile && bridge && activePathRef.current && !activeDeletedRef.current) {
        const currentWs = reloadWsId;
        const currentPath = activePathRef.current;
        if (!editorDirtyRef.current) {
          await openFile(currentWs, currentPath, { preserveEditMode: editModeRef.current });
        } else if (fileRootPathRef.current && fileRootPathRef.current !== detailRootPathRef.current) {
          dismissConflictToast();
          const id = toast.push({
            tone: "warn",
            text: t(
              "library.files.rootReboundDirty",
              "工作区根目录已重绑；为保护「{name}」的未保存改动未自动覆盖或写入，请确认后点击「刷新最新内容」重新载入。",
              { name: fileDataRef.current?.name || currentPath },
            ),
            action: {
              label: t("library.files.reloadLatest", "刷新最新内容"),
              onClick: () => {
                conflictToastIdRef.current = null;
                if (detailIdRef.current !== currentWs || activePathRef.current !== currentPath) return;
                guardEditorThenRef.current(() => {
                  onStatus?.("", false);
                  void openFile(currentWs, currentPath);
                  void reloadAllRef.current({ keepExpanded: true });
                });
              },
            },
            durationMs: 6000,
          });
          if (id) conflictToastIdRef.current = id;
        } else {
          try {
            const latest = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
              workspaceId: currentWs,
              relativePath: currentPath,
            });
            if (
              detailIdRef.current === currentWs &&
              listSeqRef.current === reloadSeq &&
              activePathRef.current === currentPath &&
              latest.etag &&
              fileDataRef.current?.etag &&
              latest.etag !== fileDataRef.current.etag
            ) {
              dismissConflictToast();
              const id = toast.push({
                tone: "warn",
                text: t(
                  "library.files.externalChangedDirty",
                  "「{name}」已在外部被修改；为保护你的未保存改动未自动覆盖，可点击「刷新最新内容」重新载入。",
                  { name: fileDataRef.current.name || currentPath },
                ),
                action: {
                  label: t("library.files.reloadLatest", "刷新最新内容"),
                  onClick: () => {
                    conflictToastIdRef.current = null;
                    if (detailIdRef.current !== currentWs || activePathRef.current !== currentPath) return;
                    guardEditorThenRef.current(() => {
                      onStatus?.("", false);
                      void openFile(currentWs, currentPath);
                      void reloadAllRef.current({ keepExpanded: true });
                    });
                  },
                },
                durationMs: 6000,
              });
              if (id) conflictToastIdRef.current = id;
            }
          } catch {
            // Keep existing draft intact when background probe fails.
          }
        }
      }
      return { hasDocsDir: Boolean(rootOutcome.data.hasDocsDir), seq: reloadSeq };
    },
    [bridge, dismissConflictToast, evictSubdirCache, invalidateDirectoryCache, loadDirectory, onStatus, openFile, reconcileFilterSelections, toast],
  );
  const reloadAllRef = useRef(reloadAll);
  reloadAllRef.current = reloadAll;

  // Reset state on workspace ID change; preserve unsaved draft across same-ID transient rootMissing disconnect/recovery.
  useEffect(() => {
    const isSameWorkspace = lastWorkspaceIdRef.current === detail.id;
    const prevMissing = prevRootMissingRef.current;
    const prevRootPath = prevRootPathRef.current;
    lastWorkspaceIdRef.current = detail.id;
    prevRootMissingRef.current = detail.rootMissing;
    prevRootPathRef.current = detail.rootPath;

    listSeqRef.current += 1;
    readSeqRef.current += 1;
    pendingRefreshRef.current = false;
    subdirStatsQueueRef.current = [];

    const resetTree = () => {
      setCreateOpen(false);
      setCreatePath("");
      setCreateError("");
      setCreatingFile(false);
      rootDataRef.current = null;
      dirEntriesRef.current = {};
      dirMetaRef.current = {};
      expandedDirsRef.current = {};
      oversizedDirsRef.current.clear();
      lastHiddenSummaryRef.current = { count: 0, hasUnloadedExternal: false };
      pendingTrashRootRef.current = null;
      setRootData(null);
      setKnownExternalRoots([]);
      setDirStatsLoading({});
      setRootStatsFailed(false);
      setRootError(null);
      setDirEntries({});
      setDirMeta({});
      setExpandedDirs({});
      setLoadingDirs({});
      setBatchMode(false);
      setBatchSelection(EMPTY_BATCH_SELECTION);
      setPendingTrash(null);
      setPendingDiscard(null);
    };

    const resetEditor = () => {
      activePathRef.current = null;
      activeDeletedRef.current = false;
      fileDataRef.current = null;
      fileRootPathRef.current = null;
      setActivePath(null);
      setActiveDeleted(false);
      setFileData(null);
      setFileError(null);
      setEditMode(false);
      setEditDraft("");
      setFileEol("\n");
    };

    if (!isSameWorkspace) {
      onlyChangedRef.current = false;
      showHiddenRef.current = false;
      setOnlyChanged(false);
      setShowHidden(false);
      resetTree();
      resetEditor();
      if (!detail.rootMissing) {
        void loadDirectory(detail.id, "", { showHidden: false, onlyChanged: false });
      }
      return;
    }

    const rootChanged = prevRootPath !== detail.rootPath;
    if (rootChanged) {
      resetTree();
      if (!editorDirtyRef.current) {
        resetEditor();
      }
    }

    if (detail.rootMissing) {
      setRootLoading(false);
      setLoadingDirs({});
      setFileLoading(false);
      return;
    }

    if (prevMissing || rootChanged) {
      void reloadAllRef.current({ keepExpanded: !rootChanged, syncOpenFile: Boolean(activePathRef.current) });
    }
  }, [detail.id, detail.rootMissing, detail.rootPath, loadDirectory]);

  // React to external workspace file change signal (dedupe self-emitted save/trash events;
  // defer reload until user returns to the Files tab when triggered while inactive).
  useEffect(() => {
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (detail.rootMissing) return;
    if (Date.now() < selfMutateUntilRef.current) return;
    if (!active) {
      pendingRefreshRef.current = true;
      return;
    }
    pendingRefreshRef.current = false;
    void reloadAll({ keepExpanded: true });
  }, [active, detail.rootMissing, refreshSignal, reloadAll]);

  useEffect(() => {
    if (!active || detail.rootMissing || !pendingRefreshRef.current) return;
    pendingRefreshRef.current = false;
    void reloadAll({ keepExpanded: true });
  }, [active, detail.rootMissing, reloadAll]);

  // Handle shell.focus({ tab: "docs" })
  useEffect(() => {
    if (!active || detail.rootMissing || focusDocsSeq <= 0 || focusDocsSeq === lastFocusDocsRef.current) return;
    lastFocusDocsRef.current = focusDocsSeq;
    void (async () => {
      const wasOnlyChanged = onlyChangedRef.current;
      if (wasOnlyChanged) {
        setOnlyChanged(false);
        invalidateDirectoryListing(false);
      } else {
        setOnlyChanged(false);
      }
      const res = await reloadAll({
        showHidden: showHiddenRef.current,
        onlyChanged: false,
        keepExpanded: true,
        invalidateAllSubdirs: wasOnlyChanged,
      });
      if (res?.hasDocsDir) {
        const docsLoaded = Boolean(expandedDirsRef.current.docs && dirEntriesRef.current.docs);
        if (!expandedDirsRef.current.docs) {
          expandedDirsRef.current = { ...expandedDirsRef.current, docs: true };
          setExpandedDirs((prev) => ({ ...prev, docs: true }));
        }
        if (!docsLoaded) {
          await loadDirectory(detail.id, "docs", {
            showHidden: showHiddenRef.current,
            onlyChanged: false,
            expectedSeq: res.seq,
          });
        }
        window.requestAnimationFrame(() => {
          treeRef.current
            ?.querySelector<HTMLElement>('[data-file-path="docs"]')
            ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      }
    })();
  }, [active, detail.id, detail.rootMissing, focusDocsSeq, invalidateDirectoryListing, loadDirectory, reloadAll]);

  const handleToggleOnlyChanged = () => {
    const next = !onlyChanged;
    const prunedOversized = pruneOversizedExpandedDirs(
      expandedDirsRef.current,
      dirEntriesRef.current,
      MAX_RENDERED_DIR_ENTRIES,
      oversizedDirsRef.current,
    );
    if (prunedOversized.droppedDirs.length > 0) {
      expandedDirsRef.current = prunedOversized.expandedDirs;
      setExpandedDirs(prunedOversized.expandedDirs);
      for (const dir of prunedOversized.droppedDirs) oversizedDirsRef.current.delete(dir);
    }
    setOnlyChanged(next);
    invalidateDirectoryListing(next);
    if (next) {
      void loadDirectory(detail.id, "", { showHidden: showHiddenRef.current, onlyChanged: true });
    } else {
      void reloadAll({ showHidden: showHiddenRef.current, onlyChanged: false, keepExpanded: true, invalidateAllSubdirs: true });
    }
  };

  const handleToggleShowHidden = () => {
    const next = !showHidden;
    showHiddenRef.current = next;
    setShowHidden(next);
    setBatchSelection(EMPTY_BATCH_SELECTION);
    void reloadAll({ showHidden: next, onlyChanged: onlyChangedRef.current, keepExpanded: true, invalidateAllSubdirs: true });
  };

  const handleJumpDocs = async () => {
    expandedDirsRef.current = { ...expandedDirsRef.current, docs: true };
    setExpandedDirs((prev) => ({ ...prev, docs: true }));
    if (onlyChangedRef.current) {
      setOnlyChanged(false);
      invalidateDirectoryListing(false);
      await reloadAll({ showHidden: showHiddenRef.current, onlyChanged: false, keepExpanded: true, invalidateAllSubdirs: true });
    } else if (!dirEntriesRef.current.docs) {
      await loadDirectory(detail.id, "docs", { showHidden: showHiddenRef.current, onlyChanged: false });
    }
    window.requestAnimationFrame(() => {
      treeRef.current
        ?.querySelector<HTMLElement>('[data-file-path="docs"]')
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const handleToggleDirPath = (path: string) => {
    const nextOpen = !expandedDirs[path];
    if (nextOpen) {
      expandedDirsRef.current = { ...expandedDirsRef.current, [path]: true };
      setExpandedDirs((prev) => ({ ...prev, [path]: true }));
      if (!dirEntriesRef.current[path]) {
        void loadDirectory(detail.id, path, { showHidden, onlyChanged: false });
      }
    } else {
      const collapsed = removeDirectorySubtreeCache(expandedDirsRef.current, [path]);
      expandedDirsRef.current = collapsed;
      setExpandedDirs((prev) => removeDirectorySubtreeCache(prev, [path]));
      setLoadingDirs((prev) => removeDirectorySubtreeCache(prev, [path]));
      setDirStatsLoading((prev) => removeDirectorySubtreeCache(prev, [path]));
    }
  };

  const handleToggleDir = (entry: WorkspaceFileEntry) => {
    handleToggleDirPath(entry.relativePath);
  };

  const handleToggleExternalRoot = (ext: WorkspaceExternalRoot) => {
    if (ext.unavailable) return;
    handleToggleDirPath(ext.relativePath);
  };

  const externalRoots = rootData?.externalRoots ?? [];
  const effectiveExternalRoots = rootData ? externalRoots : knownExternalRoots;
  const externalRootDisplayMap = useMemo(
    () => buildExternalRootDisplayMap(effectiveExternalRoots),
    [effectiveExternalRoots],
  );
  const externalRootDisplayMapRef = useRef(externalRootDisplayMap);
  externalRootDisplayMapRef.current = externalRootDisplayMap;
  const formatReadablePath = useCallback(
    (relativePath: string) => formatWorkspaceDisplayPath(relativePath, externalRootDisplayMap).displayPath,
    [externalRootDisplayMap],
  );
  const describeTrashTarget = useCallback(
    (relativePath: string) => describeConfirmTarget(relativePath, externalRootDisplayMap),
    [externalRootDisplayMap],
  );

  const rootListReady =
    !rootLoading && rootData !== null && Object.prototype.hasOwnProperty.call(dirEntries, "");

  const selectionCtx = useMemo(
    () => ({ dirEntries, dirMeta, showHidden, onlyChanged, externalRoots }),
    [dirEntries, dirMeta, externalRoots, onlyChanged, showHidden],
  );

  const validSelectedPaths = useMemo(
    () => (rootListReady ? pruneSelectedPaths(selectedPaths, selectionCtx) : []),
    [rootListReady, selectedPaths, selectionCtx],
  );

  const selectionIndex = useMemo(
    () => buildSelectionIndex(validSelectedPaths, selectionCtx),
    [validSelectedPaths, selectionCtx],
  );

  const selectableRootPaths = useMemo(
    () => (rootListReady ? selectAllRootSelectable(dirEntries) : []),
    [dirEntries, rootListReady],
  );

  const allRootSelected = useMemo(
    () =>
      selectableRootPaths.length > 0 &&
      selectableRootPaths.every((p) => selectionIndex.selectedSet.has(p)),
    [selectableRootPaths, selectionIndex.selectedSet],
  );

  const handleEnterBatchMode = useCallback(() => {
    setBatchMode(true);
    setBatchSelection(EMPTY_BATCH_SELECTION);
  }, []);

  const handleExitBatchMode = useCallback(() => {
    setBatchMode(false);
    setBatchSelection(EMPTY_BATCH_SELECTION);
  }, []);

  const handleRequestCreateFile = useCallback(() => {
    if (detail.rootMissing || detailRootMissingRef.current || creatingFile) return;
    guardEditorThen(() => {
      setCreatePath("");
      setCreateError("");
      setCreateOpen(true);
    });
  }, [creatingFile, detail.rootMissing, guardEditorThen]);

  const handleCloseCreateDialog = useCallback(() => {
    if (creatingFile) return;
    setCreateOpen(false);
    setCreateError("");
  }, [creatingFile]);

  const handleSubmitCreateFile = useCallback(async () => {
    if (!bridge || creatingFile || detail.rootMissing || detailRootMissingRef.current) return;
    const validated = normalizeNewWorkspaceFilePath(createPath);
    if (!validated.ok) {
      setCreateError(
        validated.code === "EMPTY"
          ? t("library.files.newFileErrEmpty", "请输入相对文件路径（例如 README.md 或 docs/notes.md）。")
          : validated.code === "INTERNAL_PATH"
            ? t("library.files.newFileErrInternal", "禁止在 .git、.hikoo 或 node_modules 目录内新建文件。")
            : t("library.files.newFileErrInvalid", "路径不合法：请使用工作区内相对路径，不能包含「..」、绝对路径或以「/」结尾。"),
      );
      return;
    }
    const createWsId = detail.id;
    const createRootPath = detailRootPathRef.current;
    setCreatingFile(true);
    setCreateError("");
    selfMutateUntilRef.current = Date.now() + 1500;
    try {
      const created = await bridge.invoke<WorkspaceFileCreateResponse>("workspaces.files.create", {
        workspaceId: createWsId,
        relativePath: validated.relativePath,
        content: "",
      });
      if (detailIdRef.current !== createWsId || detailRootPathRef.current !== createRootPath) return;

      setCreateOpen(false);
      setCreatePath("");
      setCreateError("");
      if (batchMode) {
        setBatchMode(false);
        setBatchSelection(EMPTY_BATCH_SELECTION);
      }
      const nextOnlyChanged = false;
      if (onlyChanged) {
        setOnlyChanged(false);
        invalidateDirectoryListing(false);
      }

      readSeqRef.current += 1;
      const nextFile = buildCreatedFileReadState(created, "");
      const dirsToExpand = ancestorDirsForPath(nextFile.relativePath);
      if (dirsToExpand.length > 0) {
        const nextExpanded = { ...expandedDirsRef.current };
        for (const dir of dirsToExpand) nextExpanded[dir] = true;
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs(nextExpanded);
      }
      activePathRef.current = nextFile.relativePath;
      setActivePath(nextFile.relativePath);
      activeDeletedRef.current = false;
      setActiveDeleted(false);
      fileDataRef.current = nextFile;
      fileRootPathRef.current = createRootPath;
      setFileData(nextFile);
      setFileError(null);
      setFileLoading(false);
      setFileEol("\n");
      setEditDraft("");
      setEditMode(true);
      dismissConflictToast();

      const msg = t("library.files.createdToast", "已新建 {path}", { path: nextFile.relativePath });
      onStatus?.(msg, false);
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => editorRef.current?.focus());
      }
      void reloadAll({
        keepExpanded: true,
        syncOpenFile: false,
        onlyChanged: nextOnlyChanged,
        showHidden,
      });
    } catch (err) {
      if (detailIdRef.current !== createWsId || detailRootPathRef.current !== createRootPath) return;
      const msg = errorText(err);
      setCreateError(msg);
      onStatus?.(msg, true);
    } finally {
      setCreatingFile(false);
    }
  }, [batchMode, bridge, createPath, creatingFile, detail.id, detail.rootMissing, dismissConflictToast, invalidateDirectoryListing, onStatus, onlyChanged, reloadAll, showHidden, toast]);

  // Escape exits batch delete mode when no confirm dialog is open
  useEffect(() => {
    if (!active || !batchMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pendingDiscard || pendingTrash || trashing || dialogStack.size() > 0) return;
      event.preventDefault();
      handleExitBatchMode();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, batchMode, handleExitBatchMode, pendingDiscard, pendingTrash, trashing]);

  const handleToggleCheck = useCallback(
    (relativePath: string, checked: boolean) => {
      if (!rootListReady) return;
      setBatchSelection((prev) =>
        toggleBatchSelection(prev, relativePath, checked, selectionCtx),
      );
    },
    [rootListReady, selectionCtx],
  );

  const handleSelectEntry = (entry: WorkspaceFileEntry) => {
    if (entry.kind === "dir") {
      handleToggleDir(entry);
      return;
    }
    if (batchMode) {
      if (!isWorkspaceFileSelectable(entry)) return;
      const state = getWorkspaceFileCheckState(selectionIndex, entry, onlyChanged);
      handleToggleCheck(entry.relativePath, !state.checked);
      return;
    }
    const isDeleted = entry.gitStatus === "D";
    if (entry.relativePath === activePath && isDeleted === activeDeleted) return;
    guardEditorThen(() => {
      void openFile(detail.id, entry.relativePath, { deleted: isDeleted });
    });
  };

  const handleReveal = useCallback(
    async (relativePath?: string) => {
      if (!bridge || !canNativeDesktopOpen) return;
      try {
        await bridge.invoke("workspaces.files.reveal", {
          workspaceId: detail.id,
          ...(relativePath ? { relativePath } : {}),
        });
        onStatus?.(t("shared.localMedia.revealed", "已在文件管理器中定位。"), false);
      } catch (err) {
        const msg = errorText(err);
        onStatus?.(msg, true);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, canNativeDesktopOpen, detail.id, onStatus, toast],
  );

  const handleOpenFile = useCallback(
    async (relativePath: string, chooseApp = false) => {
      if (!bridge || !canNativeDesktopOpen || !relativePath) return;
      if (fileRootPathRef.current && fileRootPathRef.current !== detailRootPathRef.current) return;
      try {
        const res = await bridge.invoke<{ opened?: boolean; canceled?: boolean }>("workspaces.files.open", {
          workspaceId: detail.id,
          relativePath,
          ...(chooseApp ? { chooseApp: true } : {}),
        });
        if (res && (res.canceled === true || res.opened === false)) return;
        onStatus?.(
          chooseApp
            ? t("library.files.openedWithApp", "已使用所选应用打开。")
            : t("shared.localMedia.openedDefaultApp", "已使用系统默认应用打开。"),
          false,
        );
      } catch (err) {
        const msg = errorText(err);
        onStatus?.(msg, true);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, canNativeDesktopOpen, detail.id, onStatus, toast],
  );

  const handleOpenDefaultApp = useCallback(
    (relativePath: string) => handleOpenFile(relativePath, false),
    [handleOpenFile],
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!editorDirty) return true;
    if (
      !bridge ||
      detail.rootMissing ||
      detailRootMissingRef.current ||
      fileLoading ||
      !fileData ||
      !fileData.editable ||
      !fileData.etag ||
      fileData.relativePath !== activePathRef.current ||
      detail.id !== detailIdRef.current ||
      saving
    ) {
      return false;
    }
    if (fileRootPathRef.current && fileRootPathRef.current !== detailRootPathRef.current) {
      const msg = t(
        "library.files.rootReboundBlockSave",
        "工作区根目录已变更为新路径，为避免误覆写目标目录，请先「刷新最新内容」核对后再保存。",
      );
      onStatus?.(msg, true);
      toast.push({ tone: "warn", text: msg });
      return false;
    }
    const saveWsId = detail.id;
    const savePath = fileData.relativePath;
    const saveRootPath = detailRootPathRef.current;
    setSaving(true);
    selfMutateUntilRef.current = Date.now() + 1500;
    const wireContent = restoreTextEol(editDraft, fileEol);
    try {
      const saved = await bridge.invoke<WorkspaceFileWriteResponse>("workspaces.files.write", {
        workspaceId: saveWsId,
        relativePath: savePath,
        content: wireContent,
        expectedEtag: fileData.etag,
      });
      if (detailIdRef.current === saveWsId && activePathRef.current === savePath) {
        fileRootPathRef.current = saveRootPath;
        setFileData((prev) =>
          prev && prev.relativePath === saved.relativePath
            ? { ...prev, content: wireContent, size: saved.size, mtime: saved.mtime, etag: saved.etag }
            : prev,
        );
      }
      const msg = t("library.files.savedToast", "已保存 {path}", {
        path: formatWorkspaceDisplayPath(saved.relativePath, externalRootDisplayMapRef.current).displayPath,
      });
      dismissConflictToast();
      onStatus?.(msg, false);
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      if (detailIdRef.current === saveWsId) {
        void reloadAllRef.current({ keepExpanded: true });
      }
      return true;
    } catch (err) {
      const saveErr = classifyWorkspaceFileSaveError(err);
      const msg = errorText(err);
      const conflictWsId = detail.id;
      const conflictPath = fileData.relativePath;
      onStatus?.(msg, true);
      if (saveErr.kind === "conflict" || saveErr.kind === "not_found") dismissConflictToast();
      const id = toast.push({
        tone: "error",
        text: msg,
        ...(saveErr.kind === "conflict"
          ? {
              action: {
                label: t("library.files.reloadLatest", "刷新最新内容"),
                onClick: () => {
                  conflictToastIdRef.current = null;
                  if (detailIdRef.current !== conflictWsId || activePathRef.current !== conflictPath) return;
                  guardEditorThenRef.current(() => {
                    onStatus?.("", false);
                    void openFile(conflictWsId, conflictPath);
                    void reloadAllRef.current({ keepExpanded: true });
                  });
                },
              },
              durationMs: 6000,
            }
          : saveErr.kind === "not_found"
            ? {
                action: {
                  label: t("library.files.refreshTree", "刷新文件树"),
                  onClick: () => {
                    conflictToastIdRef.current = null;
                    if (detailIdRef.current !== conflictWsId) return;
                    void reloadAllRef.current({ keepExpanded: true, syncOpenFile: false });
                  },
                },
                durationMs: 7000,
              }
            : {}),
      });
      if ((saveErr.kind === "conflict" || saveErr.kind === "not_found") && id) conflictToastIdRef.current = id;
      return false;
    } finally {
      setSaving(false);
    }
  }, [bridge, detail.id, detail.rootMissing, dismissConflictToast, editDraft, editorDirty, fileData, fileEol, fileLoading, onStatus, openFile, saving, toast]);

  useEffect(() => {
    if (!saveEditorRef) return;
    saveEditorRef.current = handleSave;
    return () => {
      if (saveEditorRef.current === handleSave) saveEditorRef.current = null;
    };
  }, [handleSave, saveEditorRef]);

  // Cmd/Ctrl+S shortcut while editing (blocked whenever any confirm dialog is open or root is disconnected)
  useEffect(() => {
    if (!active || detail.rootMissing || !editMode || !editorDirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (detailRootMissingRef.current || pendingDiscard || pendingTrash || dialogStack.size() > 0) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, detail.rootMissing, editMode, editorDirty, handleSave, pendingDiscard, pendingTrash]);

  const requestTrashPaths = (paths: string[], opts?: { filterScoped?: boolean }) => {
    const filterScoped = opts?.filterScoped !== false;
    if (filterScoped && !rootListReady) return;
    const clean = filterScoped
      ? pruneSelectedPaths(paths.filter(Boolean), selectionCtx)
      : collapseSelectedPaths(paths.filter(Boolean));
    if (clean.length === 0) return;
    const reqWsId = detail.id;
    const reqRootPath = detailRootPathRef.current;
    const reqListSeq = listSeqRef.current;
    const openTrashConfirm = () => {
      if (
        detailIdRef.current !== reqWsId ||
        detailRootPathRef.current !== reqRootPath ||
        (filterScoped && listSeqRef.current !== reqListSeq)
      ) {
        return;
      }
      pendingTrashRootRef.current = reqRootPath;
      setPendingTrash({ paths: clean, filterScoped });
    };
    if (activePath && editorDirty && pathMatchesDeleted(activePath, clean)) {
      guardEditorThen(openTrashConfirm);
      return;
    }
    openTrashConfirm();
  };

  const executeTrash = async () => {
    if (!bridge || !pendingTrash || trashing) return;
    const trashWsId = detail.id;
    const trashRootPath = detailRootPathRef.current;
    if (pendingTrashRootRef.current !== null && pendingTrashRootRef.current !== trashRootPath) {
      pendingTrashRootRef.current = null;
      setPendingTrash(null);
      return;
    }
    const { paths, dirtyConfirm, filterScoped = false } = pendingTrash;
    const submitSeq = listSeqRef.current;
    if (filterScoped) {
      const reconciled = reconcilePendingTrashPaths(pendingTrash, {
        dirEntries: dirEntriesRef.current,
        onlyChanged: onlyChangedRef.current,
        externalRoots: rootDataRef.current?.externalRoots,
      });
      if (!reconciled) {
        pendingTrashRootRef.current = null;
        setPendingTrash(null);
        setBatchSelection(EMPTY_BATCH_SELECTION);
        return;
      }
      if (reconciled !== pendingTrash) {
        // Keep confirm list and submitted paths strictly 1:1; stale dirtyConfirm token was dropped.
        setPendingTrash(reconciled);
        setBatchSelection((prev) =>
          reconcileBatchSelection(prev, {
            dirEntries: dirEntriesRef.current,
            dirMeta: dirMetaRef.current,
            showHidden: showHiddenRef.current,
            onlyChanged: onlyChangedRef.current,
            externalRoots: rootDataRef.current?.externalRoots,
          }),
        );
        return;
      }
    }
    setTrashing(true);
    selfMutateUntilRef.current = Date.now() + 1500;
    try {
      const res = await bridge.invoke<WorkspaceFilesTrashResponse>("workspaces.files.trash", {
        workspaceId: trashWsId,
        paths,
        ...(dirtyConfirm ? { confirmDirtyGit: true, confirmToken: dirtyConfirm.confirmToken } : {}),
      });
      if (detailIdRef.current !== trashWsId || detailRootPathRef.current !== trashRootPath) return;
      pendingTrashRootRef.current = null;
      setPendingTrash(null);
      const nextSelection = pruneBatchSelectionAfterTrash(batchSelection, res.trashed);
      setBatchSelection(nextSelection);
      if (batchMode && res.trashed.length > 0 && res.skipped.length === 0 && nextSelection.paths.length === 0) {
        setBatchMode(false);
      }
      if (activePath && pathMatchesDeleted(activePath, res.trashed)) {
        readSeqRef.current += 1;
        setActivePath(null);
        setActiveDeleted(false);
        setFileData(null);
        setEditMode(false);
        setEditDraft("");
      }
      if (res.trashed.length > 0) {
        const sizeText = formatByteSize(res.freedBytes);
        const msg = sizeText
          ? t("library.files.trashDone", "已将 {count} 项移入系统废纸篓（释放约 {size}）。", {
              count: res.trashed.length,
              size: sizeText,
            })
          : t("library.files.trashDoneNoSize", "已将 {count} 项移入系统废纸篓。", {
              count: res.trashed.length,
            });
        onStatus?.(msg, false);
        toast.push({ tone: "ok", text: msg, sound: "thud" });
      }
      if (res.skipped.length > 0) {
        const skippedSummary = res.skipped
          .map(
            (item) =>
              `${formatReadablePath(item.path)}（${localizeWorkspaceReason(item.reasonCode, item.code, item.reason)}）`,
          )
          .join("；");
        toast.push({
          tone: "warn",
          title: t("library.files.trashSkippedTitle", "部分条目已跳过"),
          text: skippedSummary,
          durationMs: 6000,
        });
      }
      await reloadAllRef.current({ keepExpanded: true });
      if (res.prunedRepoIds.length > 0) {
        onWorkspaceChanged();
      }
    } catch (err) {
      if (detailIdRef.current !== trashWsId || detailRootPathRef.current !== trashRootPath) return;
      const dirty = parseDirtyGitConfirmation(err);
      if (dirty) {
        if (filterScoped && listSeqRef.current !== submitSeq) {
          const reconciled = reconcilePendingTrashPaths(
            { paths, dirtyConfirm: dirty, filterScoped: true },
            {
              dirEntries: dirEntriesRef.current,
              onlyChanged: onlyChangedRef.current,
              externalRoots: rootDataRef.current?.externalRoots,
            },
          );
          pendingTrashRootRef.current = reconciled ? trashRootPath : null;
          setPendingTrash(reconciled);
          return;
        }
        pendingTrashRootRef.current = trashRootPath;
        setPendingTrash({ paths, dirtyConfirm: dirty, filterScoped });
        return;
      }
      const msg = errorText(err);
      pendingTrashRootRef.current = null;
      setPendingTrash(null);
      onStatus?.(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setTrashing(false);
    }
  };

  const repoSummaryByPath = useMemo(() => {
    const map = new Map<string, WorkspaceRepoGitSummary>();
    for (const r of rootData?.repos ?? []) {
      map.set(r.relativePath, r);
    }
    return map;
  }, [rootData?.repos]);

  const dirtyReposStrip = useMemo(() => filterDirtyWorkspaceRepos(rootData?.repos), [rootData?.repos]);

  const rowActionsRef = useRef<WorkspaceFileRowActions | null>(null);
  rowActionsRef.current = {
    select: handleSelectEntry,
    toggleCheck: handleToggleCheck,
    reveal: handleReveal,
    trash: requestTrashPaths,
  };

  const renderTreeRows = (parentPath: string, depth: number): ReactNode[] => {
    const list = dirEntries[parentPath] ?? [];
    const isTruncated = Boolean(dirMeta[parentPath]?.truncated);
    const { visible, capNotice } = sliceRenderedDirEntries(list, MAX_RENDERED_DIR_ENTRIES, isTruncated);
    const nodes: ReactNode[] = [];
    for (const entry of visible) {
      const isDir = entry.kind === "dir";
      const isExpanded = Boolean(expandedDirs[entry.relativePath]);
      const isLoadingDir = Boolean(loadingDirs[entry.relativePath]);
      const checkState = batchMode
        ? getWorkspaceFileCheckState(selectionIndex, entry, onlyChanged)
        : { checked: false, indeterminate: false, coveredByParent: false };
      const pathInfo =
        externalRootDisplayMap.size > 0
          ? formatWorkspaceDisplayPath(entry.relativePath, externalRootDisplayMap)
          : undefined;

      nodes.push(
        <WorkspaceFileRow
          key={entry.relativePath}
          entry={entry}
          depth={depth}
          onlyChanged={onlyChanged}
          batchMode={batchMode}
          canReveal={canNativeDesktopOpen}
          isMac={isMac}
          isActive={activePath === entry.relativePath}
          isExpanded={isExpanded}
          checked={checkState.checked}
          indeterminate={checkState.indeterminate}
          coveredByParent={checkState.coveredByParent}
          sizePending={Boolean(dirStatsLoading[parentPath])}
          repoInfo={repoSummaryByPath.get(entry.relativePath)}
          displayPath={pathInfo?.isExternal ? pathInfo.displayPath : undefined}
          fullPath={pathInfo?.isExternal ? pathInfo.fullPath : undefined}
          isExternal={pathInfo?.isExternal}
          locale={locale}
          actions={rowActionsRef}
        />,
      );

      if (isDir && !onlyChanged && isExpanded) {
        if (isLoadingDir && !dirEntries[entry.relativePath]) {
          nodes.push(
            <div
              key={`${entry.relativePath}:loading`}
              className="library-file-row library-file-row--loading"
              style={{ "--file-depth": depth + 1 } as React.CSSProperties}
            >
              <span className="sp-meta">{t("library.files.loading", "正在读取工作区文件…")}</span>
            </div>,
          );
        } else {
          nodes.push(...renderTreeRows(entry.relativePath, depth + 1));
        }
      }
    }
    if (capNotice.kind === "truncated") {
      nodes.push(
        <div
          key={`${parentPath || "__root__"}:render-cap`}
          className="library-file-row library-files-render-capped sp-meta"
          style={{ "--file-depth": depth } as React.CSSProperties}
        >
          {isMac
            ? t(
                "library.files.renderCappedTruncatedFinder",
                "已展示前 {shown} 项，目录项过多，其余未显示（可在访达中查看全部）",
                { shown: capNotice.shown },
              )
            : t(
                "library.files.renderCappedTruncatedFileManager",
                "已展示前 {shown} 项，目录项过多，其余未显示（可在文件管理器中查看全部）",
                { shown: capNotice.shown },
              )}
        </div>,
      );
    } else if (capNotice.kind === "exact") {
      nodes.push(
        <div
          key={`${parentPath || "__root__"}:render-cap`}
          className="library-file-row library-files-render-capped sp-meta"
          style={{ "--file-depth": depth } as React.CSSProperties}
        >
          {isMac
            ? t(
                "library.files.renderCappedFinder",
                "已展示前 {shown} 项，另有 {omitted} 项未显示（可在访达中查看全部）",
                { shown: capNotice.shown, omitted: capNotice.omitted },
              )
            : t(
                "library.files.renderCappedFileManager",
                "已展示前 {shown} 项，另有 {omitted} 项未显示（可在文件管理器中查看全部）",
                { shown: capNotice.shown, omitted: capNotice.omitted },
              )}
        </div>,
      );
    }
    return nodes;
  };

  const renderExternalRootRow = (ext: WorkspaceExternalRoot): ReactNode[] => {
    const isUnavailable = Boolean(ext.unavailable);
    const isExpanded = !isUnavailable && Boolean(expandedDirs[ext.relativePath]);
    const isLoadingDir = Boolean(loadingDirs[ext.relativePath]);
    const repoInfo = repoSummaryByPath.get(ext.relativePath);
    const isGitRepo = Boolean(ext.isGitRepo || repoInfo);
    const dirtyCount = ext.dirtyCount ?? repoInfo?.dirtyCount ?? 0;
    const displayInfo = externalRootDisplayMap.get(ext.relativePath);
    const parentSubtitle = displayInfo?.parentDisplay || "";
    const accessibleName = displayInfo?.label || ext.name;
    const revealTip = isMac
      ? t("shared.localMedia.revealFinder", "在访达中显示")
      : t("shared.localMedia.revealFileManager", "在文件管理器中显示");
    const rootDisabledTip = t("library.files.externalRootProtectedTip", "外部目标根目录不可选中或移入废纸篓");
    const hasMetaBadges = Boolean(
      isUnavailable ||
        repoInfo?.branch ||
        dirtyCount > 0 ||
        (repoInfo && (repoInfo.unpushedCount > 0 || repoInfo.gitStatusUnknown || !repoInfo.hasUpstream)),
    );
    const nodes: ReactNode[] = [
      <div
        key={ext.relativePath}
        role="treeitem"
        aria-expanded={!isUnavailable && !onlyChanged ? isExpanded : undefined}
        aria-disabled={isUnavailable || undefined}
        data-file-path={ext.relativePath}
        data-external-root="true"
        data-external-unavailable={isUnavailable ? "true" : undefined}
        className={[
          "library-file-row",
          "is-external-root",
          isUnavailable ? "is-unavailable" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ "--file-depth": 0 } as React.CSSProperties}
      >
        {batchMode && (
          <label
            className="library-file-check is-disabled"
            title={rootDisabledTip}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="checkbox"
              checked={false}
              disabled
              aria-label={accessibleName}
            />
          </label>
        )}

        <button
          type="button"
          className="library-file-main"
          disabled={isUnavailable || onlyChanged}
          title={
            isUnavailable
              ? t("library.files.externalUnavailableTip", "目录不存在或无法访问：{path}", { path: ext.path })
              : ext.path
          }
          onClick={() => handleToggleExternalRoot(ext)}
        >
          <span
            className={`library-file-chevron-slot${!isUnavailable && !onlyChanged ? "" : " is-spacer"}`}
            aria-hidden="true"
          >
            {!isUnavailable && !onlyChanged && (
              <svg className={`library-file-chevron${isExpanded ? " is-open" : ""}`}>
                <use href="#i-chevron-right" />
              </svg>
            )}
          </span>

          <span className="library-file-icon" aria-hidden="true">
            <svg className="icon">
              <use href={isGitRepo ? "#i-branch" : "#i-folder"} />
            </svg>
          </span>

          <span className="library-file-label">
            <span className="library-file-name-wrap">
              <span className="library-file-name">{ext.name}</span>
              {parentSubtitle && (
                <span className="library-file-dir sp-mono" title={ext.path}>
                  {parentSubtitle}
                </span>
              )}
            </span>

            {hasMetaBadges && (
              <span className="library-file-badges">
                {isUnavailable ? (
                  <StatusBadge tone="error">
                    {t("library.files.externalUnavailable", "不可访问")}
                  </StatusBadge>
                ) : (
                  <>
                    {repoInfo?.branch && (
                      <span className="library-file-tag library-file-tag--branch sp-mono" title={repoInfo.branch}>
                        {repoInfo.branch}
                      </span>
                    )}
                    {dirtyCount > 0 && (
                      <span title={t("library.files.gitStatusDirty", "包含未提交改动")}>
                        <StatusBadge tone="waiting">
                          {t("library.files.badgeDirtyCount", "{count} 处改动", { count: dirtyCount })}
                        </StatusBadge>
                      </span>
                    )}
                    {repoInfo && repoInfo.unpushedCount > 0 && (
                      <span className="library-file-tag library-file-tag--warn">
                        {t("library.files.repoUnpushed", "{count} 未推", { count: repoInfo.unpushedCount })}
                      </span>
                    )}
                    {repoInfo && repoInfo.gitStatusUnknown ? (
                      <span className="library-file-tag library-file-tag--warn">
                        {t("library.files.repoGitUnknown", "Git 状态未知")}
                      </span>
                    ) : (
                      repoInfo && !repoInfo.hasUpstream && (
                        <span className="library-file-tag library-file-tag--warn">
                          {t("library.files.repoNoUpstream", "无远端跟踪")}
                        </span>
                      )
                    )}
                  </>
                )}
              </span>
            )}
          </span>
        </button>

        {!batchMode && !isUnavailable && canNativeDesktopOpen && (
          <span className="library-file-row-actions">
            <button
              type="button"
              className="library-file-icon-btn"
              title={revealTip}
              aria-label={`${revealTip} ${accessibleName}`}
              onClick={() => void handleReveal(ext.relativePath)}
            >
              <svg className="icon"><use href="#i-external" /></svg>
            </button>
          </span>
        )}
      </div>,
    ];

    if (!isUnavailable && !onlyChanged && isExpanded) {
      if (isLoadingDir && !dirEntries[ext.relativePath]) {
        nodes.push(
          <div
            key={`${ext.relativePath}:loading`}
            className="library-file-row library-file-row--loading"
            style={{ "--file-depth": 1 } as React.CSSProperties}
          >
            <span className="sp-meta">{t("library.files.loading", "正在读取工作区文件…")}</span>
          </div>,
        );
      } else {
        const childList = dirEntries[ext.relativePath] ?? [];
        if (childList.length === 0) {
          nodes.push(
            <div
              key={`${ext.relativePath}:empty`}
              className="library-file-row library-file-row--loading"
              style={{ "--file-depth": 1 } as React.CSSProperties}
            >
              <span className="sp-meta">{t("library.files.emptySubdir", "目录为空")}</span>
            </div>,
          );
        } else {
          nodes.push(...renderTreeRows(ext.relativePath, 1));
          if (dirMeta[ext.relativePath]?.truncated && childList.length <= MAX_RENDERED_DIR_ENTRIES) {
            nodes.push(
              <div
                key={`${ext.relativePath}:truncated`}
                className="library-files-truncated library-files-truncated--nested sp-meta"
              >
                {t("library.files.truncatedHint", "当前目录文件较多，仅展示部分内容，可在访达中查看全部。")}
              </div>,
            );
          }
        }
      }
    }

    return nodes;
  };

  if (detail.rootMissing) {
    const missingText = t(
      "library.files.rootMissingText",
      "原目录（{path}）不存在或无法访问，无法浏览工作区文件。请前往「概览与清理」重绑新目录，或移除该失效登记（不删磁盘文件）。",
      { path: detail.rootPath },
    );
    return (
      <div className="library-files-missing">
        <ActionableErrorNotice
          error={{
            code: "FAILED_PRECONDITION",
            message: missingText,
            details: { code: "LOCATION_REMOVED", path: detail.rootPath },
          }}
          title={t("library.files.rootMissingTitle", "工作区根目录不可访问")}
          overrides={{ ...libraryErrorOverrides(), LOCATION_REMOVED: missingText }}
          primaryAction={{
            label: t("library.files.goRebind", "前往重绑根目录"),
            variant: "primary",
            onClick: onGoRebindRoot,
          }}
        />
      </div>
    );
  }

  const rootEntries = dirEntries[""] ?? [];
  const hasExternalRoots = externalRoots.length > 0;
  const unavailableExternalRoots = externalRoots.filter((r) => r.unavailable);
  const hasAvailableExternalRoots = externalRoots.some((r) => !r.unavailable);
  const canBatchDelete = selectableRootPaths.length > 0 || (!onlyChanged && hasAvailableExternalRoots);
  const dirHiddenCounts: Record<string, number> = {};
  for (const [k, meta] of Object.entries(dirMeta)) {
    if (k) dirHiddenCounts[k] = meta.hiddenCount;
  }
  const hiddenSummary = rootData
    ? (() => {
        const next = summarizeVisibleHiddenCount({
          rootHiddenCount: rootData.hiddenCount ?? 0,
          dirHiddenCounts,
          expandedDirs,
          externalRoots,
          onlyChanged,
        });
        lastHiddenSummaryRef.current = next;
        return next;
      })()
    : lastHiddenSummaryRef.current;
  const rootStatsPending = Boolean(!onlyChanged && dirStatsLoading[""]);
  const showRootStatsUnavailable = Boolean(!onlyChanged && !rootStatsPending && rootStatsFailed);
  const totalBytesText =
    rootData?.totalBytes !== undefined ? formatByteSize(rootData.totalBytes, rootData.totalBytesPartial) : "";
  const currentFileData = activePath && fileData?.relativePath === activePath ? fileData : null;
  const roSpec = readonlyLabelSpec(currentFileData?.readonlyReason, currentFileData?.kind);
  const roBadge = roSpec ? t(roSpec[0], roSpec[1]) : null;
  const viewerOpen = Boolean(activePath);
  const activeFileRootMismatch = Boolean(
    fileRootPathRef.current && fileRootPathRef.current !== detail.rootPath,
  );
  const isSymlinkActive = currentFileData?.readonlyReason === "SYMLINK";
  const activeTargetPath = currentFileData?.relativePath ?? activePath ?? "";
  const activePathInfo = formatWorkspaceDisplayPath(activeTargetPath, externalRootDisplayMap);
  const activeDisplayPath = activePathInfo.displayPath;
  const activeFullPath = activePathInfo.fullPath;
  const activeDisplayName = currentFileData?.name || activeDisplayPath;
  const symlinkParentDir = activeTargetPath ? splitEntryPath(activeTargetPath).dirPath || undefined : undefined;
  const canTrashActive =
    !activeDeleted &&
    !activeFileRootMismatch &&
    !isProtectedWorkspaceFilePath(activePath, currentFileData?.readonlyReason);
  const canOpenActive = Boolean(
    canNativeDesktopOpen &&
      currentFileData &&
      !activeDeleted &&
      !activeFileRootMismatch &&
      !isProtectedWorkspaceFilePath(currentFileData.relativePath, currentFileData.readonlyReason) &&
      !isSymlinkActive,
  );
  const canOfferOpen = canOpenActive && canOfferSystemDefaultOpen(activeDisplayName);
  const revealLabel = isMac
    ? t("shared.localMedia.revealFinder", "在访达中显示")
    : t("shared.localMedia.revealFileManager", "在文件管理器中显示");
  const openWithLabel = t("library.files.openWith", "打开方式");
  const openDefaultLabel = t("shared.localMedia.openDefaultApp", "用系统默认应用打开");
  const chooseOtherAppLabel = t("library.files.chooseOtherApp", "选择其他应用打开…");
  const activeImageKey =
    currentFileData?.kind === "image"
      ? `${detail.id}\0${currentFileData.relativePath}\0${currentFileData.imageDataUrl ?? ""}`
      : "";
  const imageDecodeError = Boolean(activeImageKey && imageErrorKey === activeImageKey);
  const showingCardReveal = Boolean(
    currentFileData &&
      (isSymlinkActive ||
        currentFileData.kind === "binary" ||
        currentFileData.tooLarge ||
        (currentFileData.kind === "image" &&
          (currentFileData.imageTooLarge || !currentFileData.imageDataUrl || imageDecodeError))),
  );
  const fallbackActions =
    canNativeDesktopOpen && currentFileData ? (
      <LocalFileFallbackActions
        fileName={activeDisplayName}
        onOpenDefaultApp={
          canOpenActive ? () => handleOpenDefaultApp(currentFileData.relativePath) : undefined
        }
        onRevealInFolder={() => handleReveal(currentFileData.relativePath)}
      />
    ) : undefined;

  const effectiveSelectedCount = selectionIndex.effectivePaths.length;

  return (
    <div
      className={`library-files-pane${viewerOpen ? " has-active-file" : ""}${batchMode ? " is-batch-mode" : ""}`}
      data-workspace-files-pane=""
    >
      <div className="library-files-toolbar">
        <div className="library-files-toolbar-left">
          <span className="library-files-root-path sp-mono" title={detail.rootPath}>
            {detail.rootPath}
          </span>
          {totalBytesText ? (
            <span className="library-files-total-pill sp-mono">
              {t("library.files.totalSize", "总占用 {size}", { size: totalBytesText })}
            </span>
          ) : rootStatsPending ? (
            <span className="library-files-total-pill sp-meta" data-stats-pending="true">
              {t("library.files.statsPending", "大小与 Git 状态计算中…")}
            </span>
          ) : showRootStatsUnavailable ? (
            <span className="library-files-total-pill sp-meta" data-stats-failed="true">
              {t("library.files.statsUnavailable", "大小与 Git 状态暂不可用")}
            </span>
          ) : null}
        </div>

        <div className="library-files-toolbar-controls">
          <button
            type="button"
            className={`library-filter-pill${onlyChanged ? " is-active" : ""}`}
            aria-pressed={onlyChanged}
            onClick={handleToggleOnlyChanged}
          >
            {t("library.files.onlyChanged", "仅看改动")}
          </button>

          <button
            type="button"
            className={`library-filter-pill${showHidden ? " is-active" : ""}`}
            aria-pressed={showHidden}
            onClick={handleToggleShowHidden}
          >
            {hiddenSummary.count > 0 && !showHidden
              ? hiddenSummary.hasUnloadedExternal
                ? t("library.files.showHiddenCountPlus", "隐藏 ({count}+)", { count: hiddenSummary.count })
                : t("library.files.showHiddenCount", "隐藏 ({count})", { count: hiddenSummary.count })
              : t("library.files.showHidden", "显示隐藏")}
          </button>

          {rootData?.hasDocsDir && (
            <Button size="small" variant="quiet" onClick={() => void handleJumpDocs()}>
              {t("library.files.jumpDocs", "定位 docs/")}
            </Button>
          )}

          {canNativeDesktopOpen && (
            <Button size="small" variant="quiet" onClick={() => void handleReveal()}>
              {revealLabel}
            </Button>
          )}

          <Button
            size="small"
            variant="quiet"
            data-action="new-workspace-file"
            disabled={batchMode || creatingFile}
            onClick={handleRequestCreateFile}
          >
            {t("library.files.newFileBtn", "+ 新建文件")}
          </Button>

          <Button
            size="small"
            variant="quiet"
            busy={rootLoading}
            onClick={() => {
              void reloadAll({ keepExpanded: true, syncOpenFile: true });
              onRefreshEntries?.();
            }}
          >
            {t("library.action.refresh", "刷新")}
          </Button>

          <Button
            size="small"
            variant="quiet"
            className={`library-files-batch-trigger${batchMode ? " is-active" : ""}`}
            aria-pressed={batchMode}
            disabled={!batchMode && (!rootListReady || !canBatchDelete)}
            data-batch-toggle=""
            onClick={() => {
              if (batchMode) handleExitBatchMode();
              else handleEnterBatchMode();
            }}
          >
            {!batchMode && (
              <svg className="icon" aria-hidden="true">
                <use href="#i-trash" />
              </svg>
            )}
            <span>
              {batchMode
                ? t("library.files.exitBatch", "退出批量")
                : t("library.files.batchDelete", "批量删除")}
            </span>
          </Button>
        </div>
      </div>

      {dirtyReposStrip.length > 0 && (
        <div className="library-files-repo-strip" role="region" aria-label="Git status">
          {dirtyReposStrip.map((repo) => {
            const repoPathInfo = formatWorkspaceDisplayPath(repo.relativePath, externalRootDisplayMap);
            return (
              <span
                key={repo.relativePath}
                className="library-files-repo-chip"
                title={repo.clonedFrom || repoPathInfo.fullPath}
              >
                <svg className="icon" aria-hidden="true"><use href="#i-branch" /></svg>
                <span className="sp-mono">{repoPathInfo.displayPath}</span>
                {repoPathInfo.isExternal && (
                  <span className="library-file-tag library-file-tag--external">
                    {t("library.files.badgeExternalTarget", "外部目标")}
                  </span>
                )}
                {repo.branch && <span className="library-files-repo-branch sp-mono">{repo.branch}</span>}
                {repo.dirtyCount > 0 && (
                  <span className="library-files-repo-warn">
                    {t("library.files.badgeDirtyCount", "{count} 处改动", { count: repo.dirtyCount })}
                  </span>
                )}
                {repo.unpushedCount > 0 && (
                  <span className="library-files-repo-warn">
                    {t("library.files.repoUnpushed", "{count} 未推", { count: repo.unpushedCount })}
                  </span>
                )}
                {repo.gitStatusUnknown ? (
                  <span className="library-files-repo-warn">
                    {t("library.files.repoGitUnknown", "Git 状态未知")}
                  </span>
                ) : (
                  !repo.hasUpstream && (
                    <span className="library-files-repo-warn">
                      {t("library.files.repoNoUpstream", "无远端跟踪")}
                    </span>
                  )
                )}
              </span>
            );
          })}
        </div>
      )}

      {batchMode && (
        <div
          className={`library-files-bulk-bar${effectiveSelectedCount > 0 ? " has-selection" : ""}`}
          role="region"
          aria-live="polite"
          data-batch-bar=""
        >
          <div className="library-files-bulk-summary">
            {!rootListReady ? (
              <span className="library-files-bulk-hint">
                {t("library.files.loading", "正在读取工作区文件…")}
              </span>
            ) : effectiveSelectedCount > 0 ? (
              <>
                <span className="library-files-bulk-count">
                  {t("library.files.selectedCount", "已选 {count} 项", { count: effectiveSelectedCount })}
                </span>
                {selectionIndex.dirCount > 0 && (
                  <span className="library-files-bulk-dedup">
                    {t("library.files.selectedDirDedup", "含 {dirs} 个目录，子项自动去重", {
                      dirs: selectionIndex.dirCount,
                    })}
                  </span>
                )}
              </>
            ) : (
              <span className="library-files-bulk-hint">
                {t("library.files.batchHintEmpty", "勾选要移入废纸篓的文件或目录")}
              </span>
            )}
          </div>
          <div className="library-files-bulk-actions">
            {(!rootListReady || (selectableRootPaths.length > 0 && !allRootSelected)) && (
              <Button
                size="small"
                variant="quiet"
                disabled={!rootListReady || trashing || selectableRootPaths.length === 0}
                onClick={() => setBatchSelection({ paths: selectableRootPaths, rolledUpSources: {} })}
              >
                {t("library.files.selectAll", "全选")}
              </Button>
            )}
            {effectiveSelectedCount > 0 && (
              <Button
                size="small"
                variant="quiet"
                disabled={trashing}
                onClick={() => setBatchSelection(EMPTY_BATCH_SELECTION)}
              >
                {t("library.files.clearSelection", "清空")}
              </Button>
            )}
            <Button
              size="small"
              variant="primary"
              className="sp-button--danger"
              busy={trashing}
              disabled={!rootListReady || effectiveSelectedCount === 0 || trashing}
              onClick={() => requestTrashPaths(selectionIndex.effectivePaths, { filterScoped: true })}
            >
              {effectiveSelectedCount > 0
                ? t("library.files.trashSelected", "移入废纸篓 ({count})", { count: effectiveSelectedCount })
                : t("library.files.trashSelectedEmpty", "移入废纸篓")}
            </Button>
            <Button size="small" variant="quiet" disabled={trashing} onClick={handleExitBatchMode}>
              {t("library.action.cancel", "取消")}
            </Button>
          </div>
        </div>
      )}

      {Boolean(rootError) && !rootData && (
        <ActionableErrorNotice
          error={rootError}
          title={t("library.files.loadFailed", "读取文件目录失败")}
          overrides={libraryErrorOverrides()}
          onRetry={() => void reloadAll({ keepExpanded: true })}
        />
      )}

      <div className="library-files-split">
        <div
          ref={treeRef}
          className="library-files-tree-col"
          role="tree"
          aria-label={t("library.files.treeAria", "工作区文件目录树")}
        >
          {onlyChanged && (
            <div className="library-files-legend sp-meta">
              {t("library.files.legendChanged", "状态：M 已修改 · A 已暂存新增 · U 未跟踪 · D 已删除 · R 重命名")}
            </div>
          )}
          {rootLoading && rootEntries.length === 0 && !hasExternalRoots ? (
            <div className="library-files-placeholder">
              <span className="sp-meta">{t("library.files.loading", "正在读取工作区文件…")}</span>
            </div>
          ) : onlyChanged ? (
            <>
              {rootEntries.length === 0 ? (
                <div className="library-files-placeholder">
                  <EmptyState
                    inline
                    title={
                      unavailableExternalRoots.length > 0
                        ? t("library.files.emptyChangedScanned", "已扫描范围内无改动")
                        : t("library.files.emptyChanged", "暂无改动或最近修改文件")
                    }
                    text={
                      unavailableExternalRoots.length > 0
                        ? t(
                            "library.files.emptyChangedScannedHint",
                            "已访问的目录均无未提交改动或近期修改；下方不可访问的外部目标未纳入扫描。",
                          )
                        : t("library.files.emptyChangedHint", "所有 Git 仓当前均干净，且没有近期修改的非 Git 文件。")
                    }
                  />
                </div>
              ) : (
                <div className="library-files-tree-list">{renderTreeRows("", 0)}</div>
              )}
              {unavailableExternalRoots.length > 0 && (
                <div className="library-files-tree-list library-files-external-degraded">
                  <div className="library-files-section-head is-external-section">
                    <span>{t("library.files.sectionExternalTargets", "外部目标")}</span>
                  </div>
                  {unavailableExternalRoots.flatMap((ext) => renderExternalRootRow(ext))}
                </div>
              )}
              {rootData?.truncated && rootEntries.length <= MAX_RENDERED_DIR_ENTRIES && (
                <div className="library-files-truncated sp-meta">
                  {t("library.files.truncatedHint", "当前目录文件较多，仅展示部分内容，可在访达中查看全部。")}
                </div>
              )}
            </>
          ) : rootEntries.length === 0 && !hasExternalRoots ? (
            <div className="library-files-placeholder">
              <EmptyState
                inline
                title={t("library.files.emptyDir", "当前目录为空")}
                text={t("library.files.emptyDirHint", "工作区内的代码仓、文档与产出物都会出现在这里。")}
                actionLabel={t("library.files.newFileBtn", "+ 新建文件")}
                onAction={handleRequestCreateFile}
              />
            </div>
          ) : !hasExternalRoots ? (
            <>
              <div className="library-files-tree-list">{renderTreeRows("", 0)}</div>
              {rootData?.truncated && rootEntries.length <= MAX_RENDERED_DIR_ENTRIES && (
                <div className="library-files-truncated sp-meta">
                  {t("library.files.truncatedHint", "当前目录文件较多，仅展示部分内容，可在访达中查看全部。")}
                </div>
              )}
            </>
          ) : (
            <div className="library-files-tree-list">
              {rootEntries.length > 0 && (
                <>
                  <div className="library-files-section-head">
                    <span>{t("library.files.sectionWorkspaceRoot", "本工作区")}</span>
                  </div>
                  {renderTreeRows("", 0)}
                  {rootData?.truncated && rootEntries.length <= MAX_RENDERED_DIR_ENTRIES && (
                    <div className="library-files-truncated library-files-truncated--nested sp-meta">
                      {t("library.files.truncatedHint", "当前目录文件较多，仅展示部分内容，可在访达中查看全部。")}
                    </div>
                  )}
                </>
              )}
              <div
                className={`library-files-section-head is-external-section${rootEntries.length > 0 ? " has-divider" : ""}`}
              >
                <span>{t("library.files.sectionExternalTargets", "外部目标")}</span>
                <span className="library-files-section-count">{externalRoots.length}</span>
              </div>
              {externalRoots.flatMap((ext) => renderExternalRootRow(ext))}
            </div>
          )}
        </div>

        <div className="library-files-viewer-col" data-file-viewer="">
          {!activePath ? (
            <div className="library-files-viewer-empty">
              <EmptyState
                center
                title={t("library.files.selectPromptTitle", "选择左侧文件预览或轻编辑")}
                text={t(
                  "library.files.selectPromptText",
                  "支持文本、代码与 Markdown 原地查看及保存，图片只读预览；所有删除均安全移入系统废纸篓。",
                )}
              />
            </div>
          ) : (
            <>
              <div className="library-files-viewer-head">
                <div className="library-files-viewer-title-row">
                  <Button
                    size="small"
                    variant="quiet"
                    className="library-files-mobile-back"
                    onClick={() =>
                      guardEditorThen(() => {
                        readSeqRef.current += 1;
                        activePathRef.current = null;
                        activeDeletedRef.current = false;
                        fileDataRef.current = null;
                        fileRootPathRef.current = null;
                        setActivePath(null);
                        setActiveDeleted(false);
                        setFileData(null);
                        setFileError(null);
                        setFileLoading(false);
                        setEditMode(false);
                        setEditDraft("");
                      })
                    }
                  >
                    <svg className="icon"><use href="#i-chevron-left" /></svg>
                    <span>{t("library.files.backToList", "返回文件列表")}</span>
                  </Button>

                  <span className="library-files-viewer-path sp-mono" title={activeFullPath}>
                    {activeDisplayPath}
                  </span>
                  {activePathInfo.isExternal && (
                    <span className="library-file-tag library-file-tag--external">
                      {t("library.files.badgeExternalTarget", "外部目标")}
                    </span>
                  )}
                </div>

                <div className="library-files-viewer-meta">
                  {currentFileData && (
                    <>
                      <span className="sp-mono">{formatByteSize(currentFileData.size) || "0 B"}</span>
                      {currentFileData.mtime && <span>{shortTime(currentFileData.mtime)}</span>}
                    </>
                  )}
                  {activeDeleted && <StatusBadge tone="error">D</StatusBadge>}
                  {roBadge && <StatusBadge tone="idle">{roBadge}</StatusBadge>}
                  {editorDirty && <StatusBadge tone="waiting">{t("library.pill.unsaved", "有未保存改动")}</StatusBadge>}
                </div>

                <div className="library-files-viewer-actions">
                  {canEditActiveFile && (
                    <div className="library-files-mode-switch" role="group">
                      <button
                        type="button"
                        className={`library-files-mode-btn${!editMode ? " is-active" : ""}`}
                        aria-pressed={!editMode}
                        onClick={() => {
                          if (!editMode) return;
                          if (editorDirty) {
                            guardEditorThen(() => {
                              setEditDraft(editBaseContent);
                              setEditMode(false);
                            });
                          } else {
                            setEditMode(false);
                          }
                        }}
                      >
                        {t("library.files.modePreview", "预览")}
                      </button>
                      <button
                        type="button"
                        className={`library-files-mode-btn${editMode ? " is-active" : ""}`}
                        aria-pressed={editMode}
                        onClick={() => {
                          if (editMode) return;
                          setEditDraft(editBaseContent);
                          setEditMode(true);
                        }}
                      >
                        {t("library.files.modeEdit", "编辑")}
                      </button>
                    </div>
                  )}

                  {editMode && canEditActiveFile && (
                    <>
                      <Button
                        size="small"
                        variant="primary"
                        busy={saving}
                        disabled={!editorDirty || saving}
                        onClick={() => void handleSave()}
                      >
                        {saving ? t("library.files.saving", "保存中…") : t("library.files.save", "保存")}
                      </Button>
                      {editorDirty && (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={saving}
                          onClick={() => {
                            setEditDraft(editBaseContent);
                          }}
                        >
                          {t("library.files.discard", "放弃改动")}
                        </Button>
                      )}
                    </>
                  )}

                  {canNativeDesktopOpen && !showingCardReveal && (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={activeDeleted}
                      title={
                        activeDeleted
                          ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                          : undefined
                      }
                      onClick={() => void handleReveal(activeTargetPath)}
                    >
                      {revealLabel}
                    </Button>
                  )}

                  {canOfferOpen &&
                    (isMac ? (
                      <ActionMenu
                        ariaLabel={openWithLabel}
                        title={openWithLabel}
                        className="sp-button--quiet library-files-open-menu-trigger"
                        trigger={
                          <span className="library-files-open-trigger-inner" data-file-action="open-with">
                            <svg className="icon" aria-hidden="true"><use href="#i-external" /></svg>
                            <span>{openWithLabel}</span>
                          </span>
                        }
                        items={[
                          {
                            id: "open-default",
                            label: openDefaultLabel,
                            icon: <svg className="icon" aria-hidden="true"><use href="#i-external" /></svg>,
                            onSelect: () => void handleOpenFile(activeTargetPath, false),
                          },
                          {
                            id: "open-choose",
                            label: chooseOtherAppLabel,
                            icon: <svg className="icon" aria-hidden="true"><use href="#i-folder" /></svg>,
                            onSelect: () => void handleOpenFile(activeTargetPath, true),
                          },
                        ]}
                      />
                    ) : !showingCardReveal &&
                      currentFileData?.kind !== "video" &&
                      currentFileData?.kind !== "audio" ? (
                      <Button
                        size="small"
                        variant="quiet"
                        data-file-action="open-default"
                        onClick={() => void handleOpenFile(activeTargetPath, false)}
                      >
                        {openDefaultLabel}
                      </Button>
                    ) : null)}

                  <Button
                    size="small"
                    variant="quiet"
                    className="sp-button--danger"
                    disabled={!canTrashActive}
                    title={
                      activeDeleted
                        ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                        : !canTrashActive
                          ? t("library.files.badgeProtected", "受保护")
                          : undefined
                    }
                    onClick={() => {
                      if (fileRootPathRef.current && fileRootPathRef.current !== detailRootPathRef.current) return;
                      requestTrashPaths([activePath], { filterScoped: false });
                    }}
                  >
                    {t("library.files.trashItem", "移入废纸篓")}
                  </Button>
                </div>
              </div>

              <div className="library-files-viewer-body">
                {activeDeleted ? (
                  <EmptyState
                    center
                    title={t("library.files.deletedTitle", "该文件已在工作区删除")}
                    text={t(
                      "library.files.deletedText",
                      "该文件已在工作区删除（Git 待提交删除），磁盘上已不存在，无法预览、定位或移入废纸篓。",
                    )}
                  />
                ) : fileLoading && !currentFileData ? (
                  <div className="library-files-placeholder">
                    <span className="sp-meta">{t("library.files.reading", "正在读取文件…")}</span>
                  </div>
                ) : Boolean(fileError) ? (
                  <ActionableErrorNotice
                    error={fileError}
                    title={t("library.files.readFailed", "读取文件失败")}
                    overrides={libraryErrorOverrides()}
                    onRetry={activePath ? () => void openFile(detail.id, activePath) : undefined}
                  />
                ) : !currentFileData ? null : isSymlinkActive ? (
                  <EmptyState
                    center
                    title={t("library.files.symlinkTitle", "符号链接不跟随预览")}
                    text={t(
                      "library.files.symlinkText",
                      "为防止越界读取工作区外文件，符号链接暂不支持在线预览或编辑，可在文件管理器中打开所在目录查看。",
                    )}
                    actions={
                      canNativeDesktopOpen ? (
                        <LocalFileFallbackActions
                          revealParentFolder
                          onRevealInFolder={() => handleReveal(symlinkParentDir)}
                        />
                      ) : undefined
                    }
                  />
                ) : currentFileData.kind === "video" || currentFileData.kind === "audio" ? (
                  <LocalMediaPlayer
                    kind={currentFileData.kind}
                    src={isLocalRuntime ? currentFileData.mediaStreamUrl : undefined}
                    mimeType={currentFileData.mediaMimeType}
                    fileName={activeDisplayName}
                    fileKey={`${detail.id}\0${currentFileData.relativePath}`}
                    onRefreshStream={isLocalRuntime ? handleRefreshMediaStream : undefined}
                    unavailableReason={
                      !isLocalRuntime ? "remote" : !currentFileData.mediaStreamUrl ? "unsupported" : undefined
                    }
                    onOpenDefaultApp={
                      canOpenActive ? () => handleOpenDefaultApp(currentFileData.relativePath) : undefined
                    }
                    onRevealInFolder={
                      canNativeDesktopOpen ? () => handleReveal(currentFileData.relativePath) : undefined
                    }
                  />
                ) : currentFileData.kind === "binary" ? (
                  <EmptyState
                    center
                    title={t("library.files.binaryTitle", "二进制文件暂不支持预览")}
                    text={
                      canOfferOpen
                        ? t(
                            "shared.localMedia.binaryFallbackText",
                            "大小为 {size}，可使用系统默认应用打开或在文件管理器中查看。",
                            { size: formatByteSize(currentFileData.size) || "0 B" },
                          )
                        : canNativeDesktopOpen
                          ? t(
                              "shared.localMedia.binaryUnsafeFallbackText",
                              "大小为 {size}。出于安全保护，此类文件不支持直接用系统默认应用打开，可在文件管理器中定位查看。",
                              { size: formatByteSize(currentFileData.size) || "0 B" },
                            )
                          : t(
                              "shared.localMedia.remoteFallbackText",
                              "大小为 {size}。当前为远端或网页环境，暂不支持直接调用本机应用打开。",
                              { size: formatByteSize(currentFileData.size) || "0 B" },
                            )
                    }
                    actions={fallbackActions}
                  />
                ) : currentFileData.kind === "image" ? (
                  currentFileData.imageTooLarge || !currentFileData.imageDataUrl ? (
                    <EmptyState
                      center
                      title={t("library.files.imageTooLargeTitle", "图片超过 10 MB 预览上限")}
                      text={
                        canOfferOpen
                          ? t(
                              "shared.localMedia.binaryFallbackText",
                              "大小为 {size}，可使用系统默认应用打开或在文件管理器中查看。",
                              { size: formatByteSize(currentFileData.size) || "0 B" },
                            )
                          : canNativeDesktopOpen
                            ? t(
                                "shared.localMedia.binaryUnsafeFallbackText",
                                "大小为 {size}。出于安全保护，此类文件不支持直接用系统默认应用打开，可在文件管理器中定位查看。",
                                { size: formatByteSize(currentFileData.size) || "0 B" },
                              )
                            : t(
                                "shared.localMedia.remoteFallbackText",
                                "大小为 {size}。当前为远端或网页环境，暂不支持直接调用本机应用打开。",
                                { size: formatByteSize(currentFileData.size) || "0 B" },
                              )
                      }
                      actions={fallbackActions}
                    />
                  ) : imageDecodeError ? (
                    <EmptyState
                      center
                      title={t("shared.localMedia.imageDecodeErrorTitle", "图片无法渲染")}
                      text={
                        canOfferOpen
                          ? t(
                              "shared.localMedia.imageDecodeErrorText",
                              "该图片可能已损坏，可尝试使用系统默认应用打开或在文件管理器中查看。",
                            )
                          : canNativeDesktopOpen
                            ? t(
                                "shared.localMedia.imageDecodeErrorNoOpenText",
                                "该图片可能已损坏，可在文件管理器中定位查看。",
                              )
                            : t(
                                "shared.localMedia.imageDecodeErrorRemoteText",
                                "该图片可能已损坏；当前为远端或网页环境，暂不支持调用本机应用打开。",
                              )
                      }
                      actions={fallbackActions}
                    />
                  ) : (
                    <div className="library-files-image-stage">
                      <img
                        src={currentFileData.imageDataUrl}
                        alt={currentFileData.name}
                        className="library-files-image"
                        onError={() => setImageErrorKey(activeImageKey)}
                      />
                    </div>
                  )
                ) : currentFileData.tooLarge ? (
                  <EmptyState
                    center
                    title={t("library.files.tooLargeTitle", "文件超过 512 KB，暂不内嵌展开")}
                    text={
                      canOfferOpen
                        ? t(
                            "shared.localMedia.binaryFallbackText",
                            "大小为 {size}，可使用系统默认应用打开或在文件管理器中查看。",
                            { size: formatByteSize(currentFileData.size) || "0 B" },
                          )
                        : canNativeDesktopOpen
                          ? t(
                              "shared.localMedia.binaryUnsafeFallbackText",
                              "大小为 {size}。出于安全保护，此类文件不支持直接用系统默认应用打开，可在文件管理器中定位查看。",
                              { size: formatByteSize(currentFileData.size) || "0 B" },
                            )
                          : t(
                              "shared.localMedia.remoteFallbackText",
                              "大小为 {size}。当前为远端或网页环境，暂不支持直接调用本机应用打开。",
                              { size: formatByteSize(currentFileData.size) || "0 B" },
                            )
                    }
                    actions={fallbackActions}
                  />
                ) : editMode && canEditActiveFile ? (
                  <textarea
                    ref={editorRef}
                    className="library-files-editor sp-mono"
                    value={editDraft}
                    spellCheck={false}
                    aria-label={activeDisplayPath}
                    onChange={(e) => setEditDraft(e.target.value)}
                  />
                ) : !(currentFileData.content ?? "") ? (
                  <span className="sp-meta">{t("library.files.emptyFile", "（空文件）")}</span>
                ) : currentFileData.isMarkdown ? (
                  <MarkdownContent text={currentFileData.content ?? ""} variant="doc" />
                ) : (
                  <pre className="library-files-code sp-mono">
                    <code>{currentFileData.content}</code>
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <LightDialog
        open={createOpen}
        size="sm"
        busy={creatingFile}
        title={t("library.files.newFileTitle", "新建纯文本文件")}
        footer={
          <div className="library-new-file-dialog-foot">
            <Button size="small" variant="quiet" disabled={creatingFile} onClick={handleCloseCreateDialog}>
              {t("library.action.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              data-action="confirm-create-workspace-file"
              busy={creatingFile}
              disabled={creatingFile || !createPath.trim()}
              onClick={() => void handleSubmitCreateFile()}
            >
              {creatingFile
                ? t("library.files.newFileCreating", "正在创建…")
                : t("library.files.newFileCreate", "创建并编辑")}
            </Button>
          </div>
        }
        onClose={handleCloseCreateDialog}
      >
        <form
          className="library-new-file-dialog-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmitCreateFile();
          }}
        >
          <Field
            fieldId="library-new-file-path"
            htmlFor="library-new-file-path"
            label={t("library.files.newFilePathLabel", "相对文件路径")}
            hint={t("library.files.newFilePathHint", "支持子目录（如 docs/notes.md 或 README.md），自动创建缺失父目录，绝不覆盖同名已有文件。")}
            error={createError || undefined}
            required
          >
            <input
              id="library-new-file-path"
              data-drawer-autofocus=""
              className="sp-input sp-mono"
              value={createPath}
              disabled={creatingFile}
              placeholder={t("library.files.newFilePathPh", "例如 README.md 或 docs/notes.md")}
              aria-invalid={createError ? "true" : undefined}
              onChange={(event) => {
                setCreatePath(event.target.value);
                if (createError) setCreateError("");
              }}
            />
          </Field>
        </form>
      </LightDialog>

      <WorkspaceFilesConfirmDialogs
        pendingDiscard={pendingDiscard}
        pendingTrash={pendingTrash}
        trashing={trashing}
        selectionCtx={selectionCtx}
        describeTarget={describeTrashTarget}
        hasExternalTargets={externalRootDisplayMap.size > 0}
        onCancelDiscard={() => setPendingDiscard(null)}
        onConfirmDiscard={() => {
          const action = pendingDiscard?.run;
          setPendingDiscard(null);
          setEditDraft(normalizeTextToLf(fileData?.content ?? ""));
          setEditMode(false);
          action?.();
        }}
        onCancelTrash={() => {
          pendingTrashRootRef.current = null;
          setPendingTrash(null);
        }}
        onConfirmTrash={() => void executeTrash()}
      />
    </div>
  );
});
