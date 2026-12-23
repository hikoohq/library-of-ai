import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActionableErrorNotice,
  Button,
  EmptyState,
  MarkdownContent,
  Notice,
  StatusBadge,
  dialogStack,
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
  selectAllRootSelectable,
  toggleWorkspaceFileSelection,
  type DirectoryListingMeta,
} from "../../../src/workspace-files-selection.js";
import {
  detectTextEol,
  normalizeTextToLf,
  restoreTextEol,
  type TextEol,
} from "../library-validation.js";
import {
  buildFileEntryRowClassName,
  classifyWorkspaceFileSaveError,
  filterDirtyWorkspaceRepos,
  getFileEntryIconHref,
  gitStatusTone,
  gitStatusTooltipSpec,
  hasFileEntryBadges,
  isProtectedWorkspaceFilePath,
  pathMatchesDeleted,
  readonlyLabelSpec,
  splitEntryPath,
} from "../workspace-files-model.js";
import {
  WorkspaceFilesConfirmDialogs,
  type PendingDiscardAction,
  type PendingTrashState,
} from "./WorkspaceFilesConfirmDialogs.js";

export interface WorkspaceFilesPaneProps {
  active: boolean;
  detail: WorkspaceDetailData;
  focusDocsSeq: number;
  refreshSignal: number;
  onDirtyChange?: (dirty: boolean, filePath?: string | null) => void;
  onGoRebindRoot: () => void;
  onUnregister: (workspace: { id: string; name: string; rootMissing?: boolean }) => void;
  onWorkspaceChanged: () => void;
  onRefreshEntries?: () => void;
  onStatus?: (text: string, isError?: boolean) => void;
}

interface TriStateCheckboxProps {
  checked: boolean;
  indeterminate: boolean;
  covered?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onChange: (checked: boolean) => void;
}

function TriStateCheckbox({
  checked,
  indeterminate,
  covered = false,
  disabled = false,
  ariaLabel,
  title,
  onChange,
}: TriStateCheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate, checked]);

  return (
    <label
      className={[
        "library-file-check",
        covered ? "is-covered" : "",
        disabled ? "is-disabled" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      title={title}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-checked={indeterminate ? "mixed" : checked}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

export const WorkspaceFilesPane = memo(function WorkspaceFilesPane({
  active,
  detail,
  focusDocsSeq,
  refreshSignal,
  onDirtyChange,
  onGoRebindRoot,
  onUnregister,
  onWorkspaceChanged,
  onRefreshEntries,
  onStatus,
}: WorkspaceFilesPaneProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [onlyChanged, setOnlyChanged] = useState(false);
  const [showHidden, setShowHidden] = useState(false);

  const [rootData, setRootData] = useState<(WorkspaceFilesListResponse & { statsPending?: boolean }) | null>(null);
  const [rootLoading, setRootLoading] = useState(false);
  const [dirStatsLoading, setDirStatsLoading] = useState<Record<string, boolean>>({});
  const [rootStatsFailed, setRootStatsFailed] = useState(false);
  const [rootError, setRootError] = useState<unknown>(null);
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [dirMeta, setDirMeta] = useState<Record<string, DirectoryListingMeta>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});

  const [batchMode, setBatchMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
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

  const listSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const lastFocusDocsRef = useRef(0);
  const lastRefreshSignalRef = useRef(refreshSignal);
  const pendingRefreshRef = useRef(false);
  const selfMutateUntilRef = useRef(0);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const rootDataRef = useRef(rootData);
  rootDataRef.current = rootData;
  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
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

  const editorDirty = Boolean(
    editMode &&
      !activeDeleted &&
      fileData?.kind === "text" &&
      fileData.editable &&
      editDraft !== editBaseContent,
  );
  const editorDirtyRef = useRef(editorDirty);
  editorDirtyRef.current = editorDirty;

  useEffect(() => {
    const dirtyFile = editorDirty ? (fileData?.relativePath ?? activePath) : null;
    onDirtyChange?.(editorDirty, dirtyFile);
  }, [activePath, editorDirty, fileData?.relativePath, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false, null), [onDirtyChange]);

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

  const loadDirectory = useCallback(
    async (
      workspaceId: string,
      relativePath: string,
      opts: { showHidden: boolean; onlyChanged: boolean; silentSubdirError?: boolean; shallow?: boolean },
    ): Promise<(WorkspaceFilesListResponse & { statsPending?: boolean }) | null> => {
      if (!bridge || !workspaceId) return null;
      const isRoot = relativePath === "";
      const seq = isRoot ? ++listSeqRef.current : listSeqRef.current;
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
        const res = await bridge.invoke<WorkspaceFilesListResponse & { statsPending?: boolean }>(
          "workspaces.files.list",
          {
            workspaceId,
            ...(relativePath ? { relativePath } : {}),
            showHidden: opts.showHidden,
            onlyChanged: opts.onlyChanged,
            ...(useShallow ? { shallow: true } : {}),
          },
        );
        if (seq !== listSeqRef.current || detailIdRef.current !== workspaceId) return null;
        const meta: DirectoryListingMeta = {
          hiddenCount: res.hiddenCount ?? 0,
          truncated: Boolean(res.truncated),
        };
        if (isRoot) {
          setRootData(res);
          setDirEntries((prev) => ({ ...prev, "": res.entries }));
          setDirMeta((prev) => ({ ...prev, "": meta }));
          if (useShallow && !opts.onlyChanged && res.statsPending) {
            setPathStatsLoading("", true);
            setRootStatsFailed(false);
            void bridge
              .invoke<WorkspaceFilesListResponse & { statsPending?: boolean }>("workspaces.files.list", {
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
                setRootStatsFailed(false);
                setRootData({ ...fullRes, statsPending: false });
                setDirEntries((prev) => ({ ...prev, "": fullRes.entries }));
                setDirMeta((prev) => ({ ...prev, "": fullMeta }));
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
          setDirEntries((prev) => ({ ...prev, [relativePath]: res.entries }));
          setDirMeta((prev) => ({ ...prev, [relativePath]: meta }));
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
                .invoke<WorkspaceFilesListResponse & { statsPending?: boolean }>("workspaces.files.list", {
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
                  const fullSubMeta: DirectoryListingMeta = {
                    hiddenCount: fullSub.hiddenCount ?? 0,
                    truncated: Boolean(fullSub.truncated),
                  };
                  setDirEntries((prev) => ({ ...prev, [relativePath]: fullSub.entries }));
                  setDirMeta((prev) => ({ ...prev, [relativePath]: fullSubMeta }));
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
        return res;
      } catch (err) {
        if (isRoot && seq !== listSeqRef.current) return null;
        const msg = errorText(err);
        if (isRoot) {
          if (rootDataRef.current) {
            onStatus?.(msg, true);
            toast.push({ tone: "error", text: msg });
          } else {
            setRootError(err);
          }
        } else if (!opts.silentSubdirError) {
          onStatus?.(msg, true);
          toast.push({ tone: "error", text: msg });
        }
        return null;
      } finally {
        if (isRoot) {
          if (seq === listSeqRef.current) setRootLoading(false);
        } else {
          setLoadingDirs((prev) => {
            if (!prev[relativePath]) return prev;
            const next = { ...prev };
            delete next[relativePath];
            return next;
          });
        }
      }
    },
    [bridge, drainSubdirStatsQueue, onStatus, setPathStatsLoading, toast],
  );

  const openFile = useCallback(
    async (workspaceId: string, relativePath: string, opts?: { deleted?: boolean; preserveEditMode?: boolean }) => {
      if (!workspaceId || !relativePath) return;
      if (opts?.deleted) {
        readSeqRef.current += 1;
        activePathRef.current = relativePath;
        setActivePath(relativePath);
        setActiveDeleted(true);
        setFileLoading(false);
        setFileData(null);
        setFileError(null);
        setEditMode(false);
        setEditDraft("");
        setFileEol("\n");
        return;
      }
      if (!bridge) return;
      const preserveEditMode = Boolean(opts?.preserveEditMode);
      const seq = ++readSeqRef.current;
      if (!preserveEditMode) setEditMode(false);
      activePathRef.current = relativePath;
      setActivePath(relativePath);
      setActiveDeleted(false);
      setFileLoading(true);
      setFileError(null);
      try {
        const res = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
          workspaceId,
          relativePath,
        });
        if (seq !== readSeqRef.current) return;
        if (detailIdRef.current !== workspaceId || activePathRef.current !== relativePath) return;
        if (preserveEditMode && editorDirtyRef.current) return;
        const rawText = res.content ?? "";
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
        setFileData(null);
        setEditDraft("");
        setFileEol("\n");
        setEditMode(false);
        setFileError(err);
      } finally {
        if (seq === readSeqRef.current) setFileLoading(false);
      }
    },
    [bridge, onStatus],
  );

  const guardEditorThen = useCallback(
    (run: () => void) => {
      if (editorDirty && fileData) {
        setPendingDiscard({ fileName: fileData.name || fileData.relativePath, run });
        return;
      }
      run();
    },
    [editorDirty, fileData],
  );
  const guardEditorThenRef = useRef(guardEditorThen);
  guardEditorThenRef.current = guardEditorThen;

  const reloadAll = useCallback(
    async (opts?: { showHidden?: boolean; onlyChanged?: boolean; keepExpanded?: boolean; syncOpenFile?: boolean }) => {
      if (detail.rootMissing) return;
      const nextShowHidden = opts?.showHidden ?? showHidden;
      const nextOnlyChanged = opts?.onlyChanged ?? onlyChanged;
      const expandedToReload =
        !nextOnlyChanged && opts?.keepExpanded !== false
          ? Object.keys(expandedDirs).filter((k) => expandedDirs[k])
          : [];
      const rootRes = await loadDirectory(detail.id, "", { showHidden: nextShowHidden, onlyChanged: nextOnlyChanged });
      if (!rootRes) return;
      const freshEntries: Record<string, WorkspaceFileEntry[]> = {
        ...dirEntriesRef.current,
        "": rootRes.entries,
      };
      if (expandedToReload.length > 0) {
        const sortedDirs = [...expandedToReload].sort(
          (a, b) => a.split("/").length - b.split("/").length,
        );
        const subResults = await Promise.all(
          sortedDirs.map(async (dir) => {
            const sub = await loadDirectory(detail.id, dir, {
              showHidden: nextShowHidden,
              onlyChanged: false,
              silentSubdirError: true,
            });
            return [dir, sub] as const;
          }),
        );
        const staleDirs: string[] = [];
        for (const [dir, sub] of subResults) {
          if (sub) {
            freshEntries[dir] = sub.entries;
          } else {
            staleDirs.push(dir);
          }
        }
        for (const dir of sortedDirs) {
          if (staleDirs.includes(dir)) continue;
          const { dirPath: parentPath } = splitEntryPath(dir);
          const parentEntries = freshEntries[parentPath];
          if (
            parentEntries &&
            !parentEntries.some((entry) => entry.kind === "dir" && entry.relativePath === dir)
          ) {
            staleDirs.push(dir);
          }
        }
        if (staleDirs.length > 0) {
          for (const key of Object.keys(freshEntries)) {
            if (key && pathMatchesDeleted(key, staleDirs)) delete freshEntries[key];
          }
          setDirEntries((prev) => {
            let changed = false;
            const next: Record<string, WorkspaceFileEntry[]> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (k && pathMatchesDeleted(k, staleDirs)) {
                changed = true;
                continue;
              }
              next[k] = v;
            }
            return changed ? next : prev;
          });
          setDirMeta((prev) => {
            let changed = false;
            const next: Record<string, DirectoryListingMeta> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (k && pathMatchesDeleted(k, staleDirs)) {
                changed = true;
                continue;
              }
              next[k] = v;
            }
            return changed ? next : prev;
          });
          setExpandedDirs((prev) => {
            let changed = false;
            const next: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (k && pathMatchesDeleted(k, staleDirs)) {
                changed = true;
                continue;
              }
              next[k] = v;
            }
            return changed ? next : prev;
          });
          if (activePathRef.current && pathMatchesDeleted(activePathRef.current, staleDirs)) {
            setActiveDeleted(true);
          }
        }
      }
      setSelectedPaths((prev) =>
        pruneSelectedPaths(prev, { dirEntries: freshEntries, onlyChanged: nextOnlyChanged }),
      );
      if (opts?.syncOpenFile && bridge && activePathRef.current && !activeDeletedRef.current) {
        const currentWs = detail.id;
        const currentPath = activePathRef.current;
        if (!editorDirtyRef.current) {
          await openFile(currentWs, currentPath, { preserveEditMode: editModeRef.current });
        } else {
          try {
            const latest = await bridge.invoke<WorkspaceFileReadResponse>("workspaces.files.read", {
              workspaceId: currentWs,
              relativePath: currentPath,
            });
            if (
              detailIdRef.current === currentWs &&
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
                      void reloadAll({ keepExpanded: true });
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
    },
    [bridge, detail.id, detail.rootMissing, dismissConflictToast, expandedDirs, loadDirectory, onStatus, onlyChanged, openFile, showHidden, toast],
  );

  // Reset state on workspace change
  useEffect(() => {
    listSeqRef.current += 1;
    readSeqRef.current += 1;
    pendingRefreshRef.current = false;
    subdirStatsQueueRef.current = [];
    expandedDirsRef.current = {};
    setOnlyChanged(false);
    setShowHidden(false);
    setRootData(null);
    setDirStatsLoading({});
    setRootStatsFailed(false);
    setRootError(null);
    setDirEntries({});
    setDirMeta({});
    setExpandedDirs({});
    setLoadingDirs({});
    setBatchMode(false);
    setSelectedPaths([]);
    setActivePath(null);
    setActiveDeleted(false);
    setFileData(null);
    setFileError(null);
    setEditMode(false);
    setEditDraft("");
    setFileEol("\n");
    setPendingTrash(null);
    setPendingDiscard(null);
    if (!detail.rootMissing) {
      void loadDirectory(detail.id, "", { showHidden: false, onlyChanged: false });
    }
  }, [detail.id, detail.rootMissing, loadDirectory]);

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
      setOnlyChanged(false);
      const res = await loadDirectory(detail.id, "", { showHidden, onlyChanged: false });
      if (res?.hasDocsDir) {
        expandedDirsRef.current = { ...expandedDirsRef.current, docs: true };
        setExpandedDirs((prev) => ({ ...prev, docs: true }));
        await loadDirectory(detail.id, "docs", { showHidden, onlyChanged: false });
        window.requestAnimationFrame(() => {
          treeRef.current
            ?.querySelector<HTMLElement>('[data-file-path="docs"]')
            ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      }
    })();
  }, [active, detail.id, detail.rootMissing, focusDocsSeq, loadDirectory, showHidden]);

  const handleToggleOnlyChanged = () => {
    const next = !onlyChanged;
    setOnlyChanged(next);
    setSelectedPaths([]);
    void loadDirectory(detail.id, "", { showHidden, onlyChanged: next });
  };

  const handleToggleShowHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    setSelectedPaths([]);
    void reloadAll({ showHidden: next, onlyChanged, keepExpanded: true });
  };

  const handleJumpDocs = async () => {
    if (onlyChanged) {
      setOnlyChanged(false);
      await loadDirectory(detail.id, "", { showHidden, onlyChanged: false });
    }
    expandedDirsRef.current = { ...expandedDirsRef.current, docs: true };
    setExpandedDirs((prev) => ({ ...prev, docs: true }));
    await loadDirectory(detail.id, "docs", { showHidden, onlyChanged: false });
    window.requestAnimationFrame(() => {
      treeRef.current
        ?.querySelector<HTMLElement>('[data-file-path="docs"]')
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const handleToggleDir = (entry: WorkspaceFileEntry) => {
    const path = entry.relativePath;
    const nextOpen = !expandedDirs[path];
    expandedDirsRef.current = { ...expandedDirsRef.current, [path]: nextOpen };
    setExpandedDirs((prev) => ({ ...prev, [path]: nextOpen }));
    if (nextOpen && !dirEntries[path]) {
      void loadDirectory(detail.id, path, { showHidden, onlyChanged: false });
    } else if (!nextOpen) {
      setPathStatsLoading(path, false);
    }
  };

  const selectionCtx = useMemo(
    () => ({ dirEntries, dirMeta, showHidden, onlyChanged }),
    [dirEntries, dirMeta, onlyChanged, showHidden],
  );

  const selectionIndex = useMemo(
    () => buildSelectionIndex(selectedPaths, selectionCtx),
    [selectedPaths, selectionCtx],
  );

  const selectableRootPaths = useMemo(
    () => selectAllRootSelectable(dirEntries),
    [dirEntries],
  );

  const allRootSelected = useMemo(
    () =>
      selectableRootPaths.length > 0 &&
      selectableRootPaths.every((p) => selectionIndex.selectedSet.has(p)),
    [selectableRootPaths, selectionIndex.selectedSet],
  );

  const handleEnterBatchMode = useCallback(() => {
    setBatchMode(true);
    setSelectedPaths([]);
  }, []);

  const handleExitBatchMode = useCallback(() => {
    setBatchMode(false);
    setSelectedPaths([]);
  }, []);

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
      setSelectedPaths((prev) =>
        toggleWorkspaceFileSelection(prev, relativePath, checked, selectionCtx),
      );
    },
    [selectionCtx],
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
      if (!bridge) return;
      try {
        await bridge.invoke("workspaces.files.reveal", {
          workspaceId: detail.id,
          ...(relativePath ? { relativePath } : {}),
        });
        onStatus?.(t("library.files.revealed", "已在文件管理器中定位。"), false);
      } catch (err) {
        const msg = errorText(err);
        onStatus?.(msg, true);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, detail.id, onStatus, toast],
  );

  const handleSave = useCallback(async () => {
    if (!bridge || !fileData || !fileData.editable || !fileData.etag || saving || !editorDirty) return;
    const saveWsId = detail.id;
    const savePath = fileData.relativePath;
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
      if (detailIdRef.current === saveWsId) {
        setFileData((prev) =>
          prev && prev.relativePath === saved.relativePath
            ? { ...prev, content: wireContent, size: saved.size, mtime: saved.mtime, etag: saved.etag }
            : prev,
        );
      }
      const msg = t("library.files.savedToast", "已保存 {path}", { path: saved.relativePath });
      dismissConflictToast();
      onStatus?.(msg, false);
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      void reloadAll({ keepExpanded: true });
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
                    void reloadAll({ keepExpanded: true });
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
                    void reloadAll({ keepExpanded: true, syncOpenFile: false });
                  },
                },
                durationMs: 7000,
              }
            : {}),
      });
      if ((saveErr.kind === "conflict" || saveErr.kind === "not_found") && id) conflictToastIdRef.current = id;
    } finally {
      setSaving(false);
    }
  }, [bridge, detail.id, dismissConflictToast, editDraft, editorDirty, fileData, fileEol, onStatus, openFile, reloadAll, saving, toast]);

  // Cmd/Ctrl+S shortcut while editing (blocked whenever any confirm dialog is open)
  useEffect(() => {
    if (!active || !editMode || !editorDirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDiscard || pendingTrash || dialogStack.size() > 0) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, editMode, editorDirty, handleSave, pendingDiscard, pendingTrash]);

  const requestTrashPaths = (paths: string[]) => {
    const clean = collapseSelectedPaths(paths.filter(Boolean));
    if (clean.length === 0) return;
    if (activePath && editorDirty && pathMatchesDeleted(activePath, clean)) {
      guardEditorThen(() => setPendingTrash({ paths: clean }));
      return;
    }
    setPendingTrash({ paths: clean });
  };

  const executeTrash = async () => {
    if (!bridge || !pendingTrash || trashing) return;
    const { paths, dirtyConfirm } = pendingTrash;
    setTrashing(true);
    selfMutateUntilRef.current = Date.now() + 1500;
    try {
      const res = await bridge.invoke<WorkspaceFilesTrashResponse>("workspaces.files.trash", {
        workspaceId: detail.id,
        paths,
        ...(dirtyConfirm ? { confirmDirtyGit: true, confirmToken: dirtyConfirm.confirmToken } : {}),
      });
      setPendingTrash(null);
      const remainingSelected = selectionIndex.effectivePaths.filter(
        (p) => !pathMatchesDeleted(p, res.trashed),
      );
      setSelectedPaths(remainingSelected);
      if (batchMode && res.trashed.length > 0 && res.skipped.length === 0 && remainingSelected.length === 0) {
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
          .map((item) => `${item.path}（${localizeWorkspaceReason(item.reasonCode, item.code, item.reason)}）`)
          .join("；");
        toast.push({
          tone: "warn",
          title: t("library.files.trashSkippedTitle", "部分条目已跳过"),
          text: skippedSummary,
          durationMs: 6000,
        });
      }
      await reloadAll({ keepExpanded: true });
      if (res.prunedRepoIds.length > 0) {
        onWorkspaceChanged();
      }
    } catch (err) {
      const dirty = parseDirtyGitConfirmation(err);
      if (dirty) {
        setPendingTrash({ paths, dirtyConfirm: dirty });
        return;
      }
      const msg = errorText(err);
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

  const renderTreeRows = (parentPath: string, depth: number): ReactNode[] => {
    const list = dirEntries[parentPath] ?? [];
    const nodes: ReactNode[] = [];
    for (const entry of list) {
      const isDir = entry.kind === "dir";
      const isDeleted = entry.gitStatus === "D";
      const isExpanded = Boolean(expandedDirs[entry.relativePath]);
      const isLoadingDir = Boolean(loadingDirs[entry.relativePath]);
      const isActive = activePath === entry.relativePath;
      const checkState = batchMode
        ? getWorkspaceFileCheckState(selectionIndex, entry, onlyChanged)
        : { checked: false, indeterminate: false, coveredByParent: false };
      const checkDisabled = Boolean(entry.protected || isDeleted);
      const checkTitle = isDeleted
        ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
        : entry.protected
          ? t("library.files.badgeProtected", "受保护")
          : checkState.coveredByParent
            ? t("library.files.coveredByParentTip", "已随上级目录勾选，取消勾选将保留此项")
            : checkState.indeterminate
              ? t("library.files.partialSelectedTip", "已勾选部分子项，点击全选该目录")
              : undefined;
      const repoInfo = repoSummaryByPath.get(entry.relativePath);
      const isPendingDirSize = isDir && entry.size === 0 && Boolean(entry.sizePartial);
      const isParentStatsLoading = Boolean(dirStatsLoading[parentPath]);
      const displaySize = isDeleted
        ? ""
        : isPendingDirSize
          ? (isParentStatsLoading ? t("library.files.sizeCalculating", "计算中…") : "")
          : formatByteSize(entry.size, entry.sizePartial);
      const { fileName, dirPath } = onlyChanged
        ? splitEntryPath(entry.relativePath)
        : { fileName: entry.name, dirPath: "" };
      const hasBadges = hasFileEntryBadges(entry, onlyChanged, repoInfo);
      const gitTipSpec = gitStatusTooltipSpec(entry.gitStatus);

      nodes.push(
        <div
          key={entry.relativePath}
          role="treeitem"
          aria-expanded={isDir ? isExpanded : undefined}
          aria-selected={batchMode ? checkState.checked : isActive}
          data-file-path={entry.relativePath}
          className={buildFileEntryRowClassName({
            batchMode,
            isActive,
            checked: checkState.checked,
            coveredByParent: checkState.coveredByParent,
            indeterminate: checkState.indeterminate,
            hidden: entry.hidden,
            protectedEntry: entry.protected,
            isDeleted,
          })}
          style={{ "--file-depth": depth } as React.CSSProperties}
        >
          {batchMode && (
            <TriStateCheckbox
              checked={checkState.checked}
              indeterminate={checkState.indeterminate}
              covered={checkState.coveredByParent}
              disabled={checkDisabled}
              ariaLabel={entry.relativePath}
              title={checkTitle}
              onChange={(nextChecked) => handleToggleCheck(entry.relativePath, nextChecked)}
            />
          )}

          <button
            type="button"
            className="library-file-main"
            onClick={() => handleSelectEntry(entry)}
            title={entry.relativePath}
          >
            <span className={`library-file-chevron-slot${isDir && !onlyChanged ? "" : " is-spacer"}`} aria-hidden="true">
              {isDir && !onlyChanged && (
                <svg className={`library-file-chevron${isExpanded ? " is-open" : ""}`}>
                  <use href="#i-chevron-right" />
                </svg>
              )}
            </span>

            <span className="library-file-icon" aria-hidden="true">
              <svg className="icon">
                <use href={getFileEntryIconHref(entry)} />
              </svg>
            </span>

            <span className="library-file-label">
              <span className="library-file-name-wrap">
                <span className="library-file-name">{fileName}</span>
                {onlyChanged && dirPath && (
                  <span className="library-file-dir sp-mono" title={dirPath}>
                    {dirPath}
                  </span>
                )}
              </span>
              {hasBadges && (
                <span className="library-file-badges">
                  {entry.isCloned && (
                    <span className="library-file-tag library-file-tag--cloned">
                      {t("library.files.badgeCloned", "克隆")}
                    </span>
                  )}
                  {entry.protected && (
                    <span className="library-file-tag library-file-tag--protected">
                      {t("library.files.badgeProtected", "受保护")}
                    </span>
                  )}
                  {entry.kind === "symlink" && (
                    <span className="library-file-tag">
                      {t("library.files.badgeSymlink", "软链")}
                    </span>
                  )}
                  {entry.gitStatus && (
                    <span title={gitTipSpec ? t(gitTipSpec[0], gitTipSpec[1]) : undefined}>
                      <StatusBadge tone={gitStatusTone(entry.gitStatus)}>
                        {entry.gitStatus === "dirty"
                          ? entry.dirtyCount
                            ? t("library.files.badgeDirtyCount", "{count} 处改动", { count: entry.dirtyCount })
                            : "M"
                          : entry.gitStatus}
                      </StatusBadge>
                    </span>
                  )}
                  {onlyChanged && entry.changeReason === "recent" && !entry.gitStatus && (
                    <span className="library-file-tag">{t("library.files.badgeRecent", "最近")}</span>
                  )}
                  {repoInfo && repoInfo.unpushedCount > 0 && (
                    <span className="library-file-tag library-file-tag--warn">
                      {t("library.files.repoUnpushed", "{count} 未推", { count: repoInfo.unpushedCount })}
                    </span>
                  )}
                  {repoInfo && !repoInfo.hasUpstream && (
                    <span className="library-file-tag library-file-tag--warn">
                      {t("library.files.repoNoUpstream", "无远端跟踪")}
                    </span>
                  )}
                </span>
              )}
            </span>
          </button>

          <span className="library-file-size sp-mono" title={entry.mtime ? shortTime(entry.mtime) : undefined}>
            {displaySize || "—"}
          </span>

          {!batchMode && (
            <span className="library-file-row-actions">
              <button
                type="button"
                className="library-file-icon-btn"
                disabled={isDeleted}
                title={
                  isDeleted
                    ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                    : t("library.files.revealItem", "在访达中显示")
                }
                aria-label={`${t("library.files.revealItem", "在访达中显示")} ${entry.name}`}
                onClick={() => void handleReveal(entry.relativePath)}
              >
                <svg className="icon"><use href="#i-external" /></svg>
              </button>
              <button
                type="button"
                className="library-file-icon-btn is-danger"
                disabled={Boolean(entry.protected || isDeleted)}
                title={
                  isDeleted
                    ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                    : entry.protected
                      ? t("library.files.badgeProtected", "受保护")
                      : t("library.files.trashItem", "移入废纸篓")
                }
                aria-label={`${t("library.files.trashItem", "移入废纸篓")} ${entry.name}`}
                onClick={() => requestTrashPaths([entry.relativePath])}
              >
                <svg className="icon"><use href="#i-trash" /></svg>
              </button>
            </span>
          )}
        </div>,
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
  const rootStatsPending = Boolean(!onlyChanged && dirStatsLoading[""]);
  const showRootStatsUnavailable = Boolean(!onlyChanged && !rootStatsPending && rootStatsFailed);
  const totalBytesText =
    rootData?.totalBytes !== undefined ? formatByteSize(rootData.totalBytes, rootData.totalBytesPartial) : "";
  const roSpec = readonlyLabelSpec(fileData?.readonlyReason, fileData?.kind);
  const roBadge = roSpec ? t(roSpec[0], roSpec[1]) : null;
  const viewerOpen = Boolean(activePath);
  const canTrashActive = !activeDeleted && !isProtectedWorkspaceFilePath(activePath, fileData?.readonlyReason);

  void locale;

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
            {rootData && rootData.hiddenCount > 0 && !showHidden
              ? t("library.files.showHiddenCount", "隐藏 ({count})", { count: rootData.hiddenCount })
              : t("library.files.showHidden", "显示隐藏")}
          </button>

          {rootData?.hasDocsDir && (
            <Button size="small" variant="quiet" onClick={() => void handleJumpDocs()}>
              {t("library.files.jumpDocs", "定位 docs/")}
            </Button>
          )}

          <Button size="small" variant="quiet" onClick={() => void handleReveal()}>
            {t("library.files.revealRoot", "在访达显示")}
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
            disabled={!batchMode && selectableRootPaths.length === 0}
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
          {dirtyReposStrip.map((repo) => (
            <span key={repo.relativePath} className="library-files-repo-chip" title={repo.clonedFrom || repo.relativePath}>
              <svg className="icon" aria-hidden="true"><use href="#i-branch" /></svg>
              <span className="sp-mono">{repo.relativePath}</span>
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
              {!repo.hasUpstream && (
                <span className="library-files-repo-warn">
                  {t("library.files.repoNoUpstream", "无远端跟踪")}
                </span>
              )}
            </span>
          ))}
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
            {effectiveSelectedCount > 0 ? (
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
            {selectableRootPaths.length > 0 && !allRootSelected && (
              <Button
                size="small"
                variant="quiet"
                disabled={trashing}
                onClick={() => setSelectedPaths(selectableRootPaths)}
              >
                {t("library.files.selectAll", "全选")}
              </Button>
            )}
            {effectiveSelectedCount > 0 && (
              <Button
                size="small"
                variant="quiet"
                disabled={trashing}
                onClick={() => setSelectedPaths([])}
              >
                {t("library.files.clearSelection", "清空")}
              </Button>
            )}
            <Button
              size="small"
              variant="primary"
              className="sp-button--danger"
              busy={trashing}
              disabled={effectiveSelectedCount === 0 || trashing}
              onClick={() => requestTrashPaths(selectionIndex.effectivePaths)}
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
          {rootLoading && rootEntries.length === 0 ? (
            <div className="library-files-placeholder">
              <span className="sp-meta">{t("library.files.loading", "正在读取工作区文件…")}</span>
            </div>
          ) : rootEntries.length === 0 ? (
            <div className="library-files-placeholder">
              <EmptyState
                inline
                title={
                  onlyChanged
                    ? t("library.files.emptyChanged", "暂无改动或最近修改文件")
                    : t("library.files.emptyDir", "当前目录为空")
                }
                text={
                  onlyChanged
                    ? t("library.files.emptyChangedHint", "所有 Git 仓当前均干净，且没有近期修改的非 Git 文件。")
                    : t("library.files.emptyDirHint", "工作区内的代码仓、文档与产出物都会出现在这里。")
                }
              />
            </div>
          ) : (
            <>
              <div className="library-files-tree-list">{renderTreeRows("", 0)}</div>
              {rootData?.truncated && (
                <div className="library-files-truncated sp-meta">
                  {t("library.files.truncatedHint", "目录项较多，已按安全预算截断展示。")}
                </div>
              )}
            </>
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
                        setActivePath(null);
                        setActiveDeleted(false);
                        setFileData(null);
                        setEditMode(false);
                      })
                    }
                  >
                    <svg className="icon"><use href="#i-chevron-left" /></svg>
                    <span>{t("library.files.backToList", "返回文件列表")}</span>
                  </Button>

                  <span className="library-files-viewer-path sp-mono" title={activePath}>
                    {activePath}
                  </span>
                </div>

                <div className="library-files-viewer-meta">
                  {fileData && (
                    <>
                      <span className="sp-mono">{formatByteSize(fileData.size) || "0 B"}</span>
                      {fileData.mtime && <span>{shortTime(fileData.mtime)}</span>}
                    </>
                  )}
                  {activeDeleted && <StatusBadge tone="error">D</StatusBadge>}
                  {roBadge && <StatusBadge tone="idle">{roBadge}</StatusBadge>}
                  {editorDirty && <StatusBadge tone="waiting">{t("library.pill.unsaved", "有未保存改动")}</StatusBadge>}
                </div>

                <div className="library-files-viewer-actions">
                  {!activeDeleted && fileData?.kind === "text" && fileData.editable && !fileData.tooLarge && (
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

                  {editMode && fileData?.editable && (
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

                  <Button
                    size="small"
                    variant="quiet"
                    disabled={activeDeleted}
                    title={
                      activeDeleted
                        ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                        : undefined
                    }
                    onClick={() => void handleReveal(activePath)}
                  >
                    {t("library.files.revealRoot", "在访达显示")}
                  </Button>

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
                    onClick={() => requestTrashPaths([activePath])}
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
                ) : fileLoading && !fileData ? (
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
                ) : !fileData ? null : fileData.readonlyReason === "SYMLINK" ? (
                  <EmptyState
                    center
                    title={t("library.files.symlinkTitle", "符号链接不跟随预览")}
                    text={t(
                      "library.files.symlinkText",
                      "为防止越界读取工作区外文件，符号链接暂不支持在线预览或编辑，可在访达中定位查看。",
                    )}
                    actions={
                      <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                        {t("library.files.revealItem", "在访达中显示")}
                      </Button>
                    }
                  />
                ) : fileData.kind === "binary" ? (
                  <EmptyState
                    center
                    title={t("library.files.binaryTitle", "二进制文件暂不支持文本预览")}
                    text={t(
                      "library.files.binaryText",
                      "文件大小 {size}，可在系统文件管理器中用默认应用打开。",
                      { size: formatByteSize(fileData.size) || "0 B" },
                    )}
                    actions={
                      <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                        {t("library.files.revealItem", "在访达中显示")}
                      </Button>
                    }
                  />
                ) : fileData.kind === "image" ? (
                  fileData.imageTooLarge || !fileData.imageDataUrl ? (
                    <EmptyState
                      center
                      title={t("library.files.imageTooLargeTitle", "图片超过 10 MiB 预览上限")}
                      text={t(
                        "library.files.binaryText",
                        "文件大小 {size}，可在系统文件管理器中用默认应用打开。",
                        { size: formatByteSize(fileData.size) || "0 B" },
                      )}
                      actions={
                        <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                          {t("library.files.revealItem", "在访达中显示")}
                        </Button>
                      }
                    />
                  ) : (
                    <div className="library-files-image-stage">
                      <img src={fileData.imageDataUrl} alt={fileData.name} className="library-files-image" />
                    </div>
                  )
                ) : fileData.tooLarge ? (
                  <EmptyState
                    center
                    title={t("library.files.tooLargeTitle", "文件过大，暂不内嵌展开")}
                    text={t(
                      "library.files.tooLargeText",
                      "该文件大小为 {size}（超过 512 KiB 限制），建议在系统文件管理器或专业编辑器中打开。",
                      { size: formatByteSize(fileData.size) || "0 B" },
                    )}
                    actions={
                      <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                        {t("library.files.revealItem", "在访达中显示")}
                      </Button>
                    }
                  />
                ) : editMode && fileData.editable ? (
                  <textarea
                    className="library-files-editor sp-mono"
                    value={editDraft}
                    spellCheck={false}
                    aria-label={activePath}
                    onChange={(e) => setEditDraft(e.target.value)}
                  />
                ) : !(fileData.content ?? "") ? (
                  <span className="sp-meta">{t("library.files.emptyFile", "（空文件）")}</span>
                ) : fileData.isMarkdown ? (
                  <MarkdownContent text={fileData.content ?? ""} variant="doc" />
                ) : (
                  <pre className="library-files-code sp-mono">
                    <code>{fileData.content}</code>
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <WorkspaceFilesConfirmDialogs
        pendingDiscard={pendingDiscard}
        pendingTrash={pendingTrash}
        trashing={trashing}
        selectionCtx={selectionCtx}
        onCancelDiscard={() => setPendingDiscard(null)}
        onConfirmDiscard={() => {
          const action = pendingDiscard?.run;
          setPendingDiscard(null);
          setEditDraft(normalizeTextToLf(fileData?.content ?? ""));
          setEditMode(false);
          action?.();
        }}
        onCancelTrash={() => setPendingTrash(null)}
        onConfirmTrash={() => void executeTrash()}
      />
    </div>
  );
});
