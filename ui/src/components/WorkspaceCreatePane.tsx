import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  isHistorianFeatureEnabled,
  resolveDefaultWorkspacesDir,
  type WorkspaceTargetMode,
} from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ConfigSectionCard,
  CreateGuideBanner,
  DetailBar,
  DirectoryPickerField,
  Field,
  LockedPreviewGrid,
  Notice,
  PageSaveBar,
  PaperSegmented,
  ResourceIdField,
  UserTagEditor,
  WorkspaceTargetsEditor,
  buildWorkspaceCreateTargetsPayload,
  focusFormField,
  getTargetsBlockingError,
  resolveEffectiveTargetPreview,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useUiPreferences,
  validateHikooIdInput,
  type PageSaveValidationIssue,
  type WorkspaceTargetsInspectionState,
} from "@hikoo-core/ai-weaver-ui/react";
import { shouldIgnoreFormEsc, type DraftPreview } from "../draft-motion.js";
import { t } from "../i18n.js";
import { errorText, getErrorDetailCode } from "../library-types.js";
import { validateWorkspaceName } from "../library-validation.js";
import { isAbsoluteFilesystemPath, pathBasename } from "../workspace-relay-summary.js";

interface WorkspaceCreateDraft {
  targetPaths: string[];
  targetMode: WorkspaceTargetMode;
  storageParentDir: string;
  wsId: string;
  name: string;
  userTags: string[];
}

const EMPTY_CREATE_DRAFT: WorkspaceCreateDraft = {
  targetPaths: [],
  targetMode: "isolated-copy",
  storageParentDir: "",
  wsId: "",
  name: "",
  userTags: [],
};

function sameCreateDraft(a: WorkspaceCreateDraft, b: WorkspaceCreateDraft): boolean {
  if (a.wsId.trim() !== b.wsId.trim()) return false;
  if (a.name.trim() !== b.name.trim()) return false;
  if (a.storageParentDir.trim() !== b.storageParentDir.trim()) return false;
  if (a.targetPaths.length !== b.targetPaths.length) return false;
  for (let i = 0; i < a.targetPaths.length; i += 1) {
    if (a.targetPaths[i] !== b.targetPaths[i]) return false;
  }
  if (a.targetPaths.length > 0 && a.targetMode !== b.targetMode) return false;
  if (a.userTags.length !== b.userTags.length) return false;
  for (let i = 0; i < a.userTags.length; i += 1) {
    if (a.userTags[i] !== b.userTags[i]) return false;
  }
  return true;
}

export interface WorkspaceCreatedMeta {
  id: string;
  title: string;
  meta: string;
  rootPath?: string;
  sourceRect: DOMRect | null;
}

export function WorkspaceCreatePane({
  exiting = false,
  allUserTags = [],
  existingRootPaths = [],
  existingWorkspaceIds = [],
  onBack,
  onCancel,
  onDirtyChange,
  onPreviewChange,
  onCreated,
  onOpenSettings,
}: {
  exiting?: boolean;
  allUserTags?: readonly string[];
  existingRootPaths?: readonly string[];
  existingWorkspaceIds?: readonly string[];
  onBack?: () => void;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onPreviewChange: (preview: DraftPreview) => void;
  onCreated: (meta: WorkspaceCreatedMeta) => Promise<void> | void;
  onOpenSettings?: () => void;
}) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const toast = usePaperToast();
  const idPrefix = useId();
  const targetsFieldId = `${idPrefix}-targets`;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const targetInputRef = useRef<HTMLInputElement | null>(null);
  const pendingTargetRef = useRef("");

  const pageDraft = usePageDraftState(EMPTY_CREATE_DRAFT, {
    entityKey: "workspace-create",
    isEqual: sameCreateDraft,
  });
  const { targetPaths, targetMode, storageParentDir, wsId, name, userTags } = pageDraft.draft;
  const [createMode, setCreateMode] = useState<"new" | "existing">("new");
  const [existingRootPath, setExistingRootPath] = useState("");
  const [targetInspection, setTargetInspection] = useState<WorkspaceTargetsInspectionState>({
    loading: false,
    result: null,
    error: null,
  });
  const [pendingTargetInput, setPendingTargetInput] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [defaultDirError, setDefaultDirError] = useState<{ dir: string; reason: string } | null>(null);

  const resolveTargetInput = useCallback((): HTMLInputElement | null => {
    const cached = targetInputRef.current;
    if (cached && cached.isConnected && cached.id === targetsFieldId) return cached;
    const el = typeof document !== "undefined" ? document.getElementById(targetsFieldId) : null;
    if (el instanceof HTMLInputElement) {
      targetInputRef.current = el;
      return el;
    }
    return null;
  }, [targetsFieldId]);

  const readLivePendingTarget = useCallback((): string => {
    const input = resolveTargetInput();
    return input ? input.value : pendingTargetRef.current;
  }, [resolveTargetInput]);

  const syncPendingTarget = useCallback(
    (explicitValue?: string) => {
      const next = explicitValue ?? readLivePendingTarget();
      pendingTargetRef.current = next;
      setPendingTargetInput((prev) => (prev === next ? prev : next));
    },
    [readLivePendingTarget],
  );

  useEffect(() => {
    syncPendingTarget();
  }, [targetPaths, syncPendingTarget]);

  const handleQuickLinkRepo = useCallback(async () => {
    if (busy) return;
    if (bridge?.chooseDirectory) {
      const chosen = await bridge
        .chooseDirectory({
          title: t("library.create.linkRepoTitle", "选择要关联的代码仓或项目目录"),
          defaultPath: bridge.homeDir || undefined,
        })
        .catch(() => null);
      if (chosen) {
        const trimmed = chosen.trim();
        if (trimmed && !targetPaths.includes(trimmed)) {
          pageDraft.patchDraft({
            targetPaths: [...targetPaths, trimmed],
            ...(!nameEdited && !name.trim() ? { name: pathBasename(trimmed) || name } : {}),
          });
        }
      }
      return;
    }
    focusFormField(targetsFieldId);
  }, [bridge, busy, name, nameEdited, pageDraft, targetPaths, targetsFieldId]);

  const hasPendingTarget = createMode === "new" && pendingTargetInput.trim().length > 0;
  const dirty = createMode === "existing" ? existingRootPath.trim().length > 0 : pageDraft.dirty || hasPendingTarget;

  useEffect(() => {
    setSubmitError(null);
    setDefaultDirError(null);
  }, [createMode, existingRootPath, pageDraft.changeToken, targetInspection, pendingTargetInput]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const effectiveTargetCount = targetInspection.result
    ? targetInspection.result.normalizedTargets.length
    : targetPaths.length;

  useEffect(() => {
    const title = name.trim() || t("library.ws.untitled", "未命名工作区");
    const targetSummary =
      effectiveTargetCount > 0
        ? t("library.ws.targetsCount", "{count} 个目标目录", { count: effectiveTargetCount })
        : t("library.ws.blankWorkspace", "空白工作区");
    onPreviewChange({
      title,
      meta: targetSummary,
    });
  }, [effectiveTargetCount, locale, name, onPreviewChange]);

  const pendingTargetMessage = useMemo(() => {
    void locale;
    const trimmed = pendingTargetInput.trim();
    if (!trimmed) return null;
    return t(
      "library.create.pendingTargetPath",
      "目录输入框中尚有未添加的路径「{path}」，请先点击「添加」将其纳入目标目录，或清空后再创建工作区。",
      { path: trimmed },
    );
  }, [locale, pendingTargetInput]);

  const nameError = useMemo(() => {
    void locale;
    const issue = validateWorkspaceName(name);
    if (issue === "too_long") {
      return t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。");
    }
    if (issue === "empty" && submitAttempted) {
      return t("library.create.nameRequired", "请填写工作区名称。");
    }
    return undefined;
  }, [locale, name, submitAttempted]);

  const existingPathError = useMemo(() => {
    void locale;
    if (createMode !== "existing") return undefined;
    const trimmed = existingRootPath.trim();
    if (!trimmed) {
      return submitAttempted ? t("library.create.existingPathRequired", "请选择已存在的工作区目录。") : undefined;
    }
    if (!isAbsoluteFilesystemPath(trimmed)) {
      return t("library.create.existingPathAbsolute", "目录路径必须为绝对路径。");
    }
    return undefined;
  }, [createMode, existingRootPath, locale, submitAttempted]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (createMode === "existing") {
      const trimmed = existingRootPath.trim();
      if (!trimmed) {
        if (!submitAttempted) return [];
        return [{
          fieldId: `${idPrefix}-existing-root`,
          label: t("library.create.existingPathLabel", "已有工作区目录"),
          message: t("library.create.existingPathRequired", "请选择已存在的工作区目录。"),
        }];
      }
      if (!isAbsoluteFilesystemPath(trimmed)) {
        return [{
          fieldId: `${idPrefix}-existing-root`,
          label: t("library.create.existingPathLabel", "已有工作区目录"),
          message: t("library.create.existingPathAbsolute", "目录路径必须为绝对路径。"),
        }];
      }
      return [];
    }
    const issues: PageSaveValidationIssue[] = [];
    if (pendingTargetMessage) {
      issues.push({
        fieldId: `${idPrefix}-targets`,
        label: t("library.create.targetsCard", "目标项目与工作区配置"),
        message: pendingTargetMessage,
      });
    }
    const blockingMsg = getTargetsBlockingError(targetInspection, targetPaths.length);
    if (blockingMsg) {
      issues.push({
        fieldId: `${idPrefix}-targets`,
        label: t("library.create.targetsCard", "目标项目与工作区配置"),
        message: blockingMsg,
      });
    }
    const nameIssue = validateWorkspaceName(name);
    if (nameIssue === "empty") {
      issues.push({
        fieldId: `${idPrefix}-name`,
        label: t("library.detail.fieldName", "工作区名称"),
        message: t("library.create.nameRequired", "请填写工作区名称。"),
      });
    } else if (nameIssue === "too_long") {
      issues.push({
        fieldId: `${idPrefix}-name`,
        label: t("library.detail.fieldName", "工作区名称"),
        message: t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。"),
      });
    }
    const idCheck = validateHikooIdInput(wsId, {
      required: false,
      existingIds: existingWorkspaceIds,
    });
    if (!idCheck.valid) {
      issues.push({
        fieldId: `${idPrefix}-id`,
        label: t("library.create.idLabel", "工作区 ID（可选）"),
        message: idCheck.message,
      });
    }
    return issues;
  }, [createMode, existingRootPath, existingWorkspaceIds, idPrefix, locale, name, pendingTargetMessage, submitAttempted, targetInspection, targetPaths.length, wsId]);

  useEffect(() => {
    if (shellRef.current) shellRef.current.inert = Boolean(exiting);
  }, [exiting]);

  const handleSubmit = async () => {
    if (!bridge || busy || exiting) return;
    setSubmitAttempted(true);
    setSubmitError(null);
    setDefaultDirError(null);
    if (createMode === "existing") {
      const trimmedPath = existingRootPath.trim();
      if (!trimmedPath) {
        const msg = t("library.create.existingPathRequired", "请选择已存在的工作区目录。");
        setSubmitError(msg);
        toast.push({ tone: "error", text: msg });
        focusFormField(`${idPrefix}-existing-root`);
        return;
      }
      if (!isAbsoluteFilesystemPath(trimmedPath)) {
        const msg = t("library.create.existingPathAbsolute", "目录路径必须为绝对路径。");
        setSubmitError(msg);
        toast.push({ tone: "error", text: msg });
        focusFormField(`${idPrefix}-existing-root`);
        return;
      }
      setBusy(true);
      const sourceRect = shellRef.current?.getBoundingClientRect() ?? null;
      try {
        const result = await bridge.invoke<{ id: string; rootPath: string }>("workspaces.registerExisting", {
          rootPath: trimmedPath,
        });
        onDirtyChange(false);
        await onCreated({
          id: result.id,
          title: pathBasename(result.rootPath) || result.id,
          meta: result.rootPath,
          rootPath: result.rootPath,
          sourceRect,
        });
      } catch (err) {
        const msg = errorText(err);
        setSubmitError(msg);
        toast.push({ tone: "error", text: msg });
      } finally {
        setBusy(false);
      }
      return;
    }
    const livePending = readLivePendingTarget().trim();
    if (livePending) {
      setPendingTargetInput(livePending);
      const msg = t(
        "library.create.pendingTargetPath",
        "目录输入框中尚有未添加的路径「{path}」，请先点击「添加」将其纳入目标目录，或清空后再创建工作区。",
        { path: livePending },
      );
      setSubmitError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-targets`);
      return;
    }
    const blockingMsg = getTargetsBlockingError(targetInspection, targetPaths.length);
    if (blockingMsg) {
      setSubmitError(blockingMsg);
      toast.push({ tone: "error", text: blockingMsg });
      focusFormField(`${idPrefix}-targets`);
      return;
    }
    const trimmedName = name.trim();
    const nameIssue = validateWorkspaceName(trimmedName);
    if (nameIssue === "empty") {
      const msg = t("library.create.nameRequired", "请填写工作区名称。");
      setSubmitError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-name`);
      return;
    }
    if (nameIssue === "too_long") {
      const msg = t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。");
      setSubmitError(msg);
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-name`);
      return;
    }
    const idCheck = validateHikooIdInput(wsId, {
      required: false,
      existingIds: existingWorkspaceIds,
    });
    if (!idCheck.valid) {
      setSubmitError(idCheck.message);
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(`${idPrefix}-id`);
      return;
    }

    setBusy(true);
    const sourceRect = shellRef.current?.getBoundingClientRect() ?? null;
    let effectiveStorageParentDir = "";
    try {
      const trimmedId = wsId.trim();
      const targets = buildWorkspaceCreateTargetsPayload(targetPaths);
      const { isDirectSingleInPlace } = resolveEffectiveTargetPreview(
        targetPaths,
        targetInspection.result,
        targetMode,
      );
      effectiveStorageParentDir = !isDirectSingleInPlace ? storageParentDir.trim() : "";

      const result = await bridge.invoke<{ id: string; rootPath?: string }>("workspaces.create", {
        ...(trimmedId ? { id: trimmedId } : {}),
        name: trimmedName,
        ...(targets.length ? { targets, targetMode } : { repos: [] }),
        ...(effectiveStorageParentDir ? { storageParentDir: effectiveStorageParentDir } : {}),
        ...(userTags.length ? { tags: userTags } : {}),
      });
      onDirtyChange(false);
      const metaLabel =
        targets.length > 0
          ? t("library.ws.targetsCount", "{count} 个目标目录", { count: targets.length })
          : t("library.ws.blankWorkspace", "空白工作区");
      await onCreated({
        id: result.id,
        title: trimmedName || result.id,
        meta: metaLabel,
        ...(result.rootPath ? { rootPath: result.rootPath } : {}),
        sourceRect,
      });
    } catch (err) {
      const msg = errorText(err);
      const code = getErrorDetailCode(err);
      const errObj = err as { details?: Record<string, unknown>; message?: string } | null | undefined;
      const sysCode = typeof errObj?.details?.sysCode === "string" ? errObj.details.sysCode : "";
      const isDefaultDirFailure =
        !effectiveStorageParentDir &&
        (code === "DEFAULT_WORKSPACES_DIR_INVALID" ||
          /^(?:ENOENT|EACCES|EPERM|EROFS)$/i.test(sysCode) ||
          /\b(?:ENOENT|EACCES|EPERM|EROFS)\b/i.test(errObj?.message ?? ""));
      if (isDefaultDirFailure) {
        const detailPath = typeof errObj?.details?.path === "string" ? errObj.details.path.trim() : "";
        const resolvedDefaultDir =
          detailPath ||
          preferences.defaultWorkspacesDir?.trim() ||
          resolveDefaultWorkspacesDir(preferences.defaultWorkspacesDir, bridge?.homeDir, bridge?.platform) ||
          "~/hikoo-workspaces";
        setDefaultDirError({ dir: resolvedDefaultDir, reason: msg });
        const fullMsg = t(
          "library.create.defaultDirFailed",
          "默认工作区目录（{dir}）当前不可用或无写入权限：{reason}。请前往「设置 → 常规与对话」修改默认工作区目录，或在上方展开改选本次存放位置。",
          { dir: resolvedDefaultDir, reason: msg },
        );
        setSubmitError(fullMsg);
        toast.push({ tone: "error", text: fullMsg });
      } else {
        setSubmitError(msg);
        toast.push({ tone: "error", text: msg });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={shellRef}
      className="sp-inspector paper-create-shell library-create-shell"
      data-exiting={exiting ? "true" : undefined}
      onKeyDown={(event) => {
        if (!busy && !shouldIgnoreFormEsc(event)) {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <DetailBar
        leading={
          <span className="library-leading-badge library-leading-badge--workspace" aria-hidden="true">
            <svg className="icon"><use href="#i-folder" /></svg>
          </span>
        }
        title={
          createMode === "existing"
            ? t("library.create.modeExisting", "登记已有目录")
            : t("library.create.title", "新建工作区")
        }
        subtitle={
          createMode === "existing"
            ? undefined
            : t(
                "library.create.subInverted",
                "选择目标项目目录（或留空建空白工作区），默认在托管目录创建零拷贝隔离副本，不改动原始代码目录。",
              )
        }
        actions={
          <PaperSegmented<"new" | "existing">
            size="small"
            ariaLabel={t("library.create.title", "新建工作区")}
            value={createMode}
            onChange={(next) => {
              setCreateMode(next);
              setSubmitAttempted(false);
              setSubmitError(null);
            }}
            options={[
              { value: "new", label: t("library.create.modeNew", "新建工作区") },
              { value: "existing", label: t("library.create.modeExisting", "登记已有目录") },
            ]}
          />
        }
        onBack={onBack}
      />

      <form
        className="spc-panel library-detail-cards library-create-form"
        id="workspace-inline-create-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {createMode === "existing" ? (
          <ConfigSectionCard dirty={dirty} title={t("library.create.existingPathLabel", "已有工作区目录")}>
            <div className="library-config-form">
              <Field
                htmlFor={`${idPrefix}-existing-root`}
                fieldId={`${idPrefix}-existing-root`}
                reserveMessageSlot
                error={existingPathError}
              >
                <DirectoryPickerField
                  id={`${idPrefix}-existing-root`}
                  name="existingRootPath"
                  value={existingRootPath}
                  title={t("library.create.existingPathLabel", "已有工作区目录")}
                  chooseLabel={t("library.action.chooseDir", "选择目录…")}
                  placeholder={t("library.create.existingPathPh", "选择含 .hikoo/workspace.json 的目录")}
                  disabled={busy}
                  onChange={(next) => setExistingRootPath(next)}
                />
              </Field>
            </div>
          </ConfigSectionCard>
        ) : (
        <>
        <CreateGuideBanner>
          {isHistorianFeatureEnabled()
            ? t(
                "library.create.guideInverted",
                "先选择 1 个或多个目标项目/代码目录（也可留空直接创建空白工作区）。默认通过系统零拷贝在 Hikoo 托管目录创建隔离副本，安全保护原目录；创建后即可使用并行分支副本、安全导出与 AI 知识库。",
              )
            : t(
                "library.create.guideNoHistorianInverted",
                "先选择 1 个或多个目标项目/代码目录（也可留空直接创建空白工作区）。默认通过系统零拷贝在 Hikoo 托管目录创建隔离副本，安全保护原目录；创建后即可使用并行分支副本与安全导出。",
              )}
        </CreateGuideBanner>

        <ConfigSectionCard
          dirty={dirty}
          title={t("library.create.targetsCard", "目标项目与工作区配置")}
          actions={
            targetPaths.length === 0 ? (
              <Button
                size="small"
                variant="quiet"
                disabled={busy}
                data-action="quick-link-repo"
                onClick={() => void handleQuickLinkRepo()}
              >
                {t("library.action.linkRepo", "+ 关联代码仓")}
              </Button>
            ) : undefined
          }
          footHint={t("library.detail.footHint", "按 Esc 取消编辑，未保存改动会弹出确认。")}
        >
          <div className="library-config-form">
            <div
              data-field-id={targetsFieldId}
              onFocusCapture={(event) => {
                if (event.target instanceof HTMLInputElement && event.target.id === targetsFieldId) {
                  targetInputRef.current = event.target;
                }
              }}
              onChange={(event) => {
                if (event.target instanceof HTMLInputElement && event.target.id === targetsFieldId) {
                  targetInputRef.current = event.target;
                  syncPendingTarget(event.target.value);
                }
              }}
              onPaste={(event) => {
                if (event.target instanceof HTMLInputElement && event.target.id === targetsFieldId) {
                  targetInputRef.current = event.target;
                  window.setTimeout(() => syncPendingTarget(), 0);
                }
              }}
              onClick={() => window.setTimeout(() => syncPendingTarget(), 0)}
              onKeyUp={(event) => {
                if (event.target instanceof HTMLInputElement && event.target.id === targetsFieldId) {
                  targetInputRef.current = event.target;
                  syncPendingTarget(event.target.value);
                }
              }}
            >
              <WorkspaceTargetsEditor
                id={targetsFieldId}
                paths={targetPaths}
                onPathsChange={(next) => {
                  pageDraft.patchDraft({ targetPaths: next });
                  if (next.length > targetPaths.length) {
                    syncPendingTarget("");
                  }
                }}
                targetMode={targetMode}
                onTargetModeChange={(mode) => {
                  pageDraft.patchDraft({ targetMode: mode });
                }}
                storageParentDir={storageParentDir}
                onStorageParentDirChange={(nextDir) => {
                  pageDraft.patchDraft({ storageParentDir: nextDir });
                }}
                nameOrIdSeed={wsId.trim() || name.trim()}
                existingRootPaths={existingRootPaths}
                onInspectionChange={setTargetInspection}
                onSuggestedName={(suggested) => {
                  if (!nameEdited && suggested) {
                    pageDraft.patchDraft({ name: suggested });
                  }
                }}
                disabled={busy}
              />
              {pendingTargetMessage && (
                <Notice tone={submitAttempted ? "error" : "warn"} text={pendingTargetMessage} />
              )}
            </div>

            {defaultDirError && (
              <Notice
                tone="error"
                text={t(
                  "library.create.defaultDirFailed",
                  "默认工作区目录（{dir}）当前不可用或无写入权限：{reason}。请前往「设置 → 常规与对话」修改默认工作区目录，或在上方展开改选本次存放位置。",
                  { dir: defaultDirError.dir, reason: defaultDirError.reason },
                )}
                actions={
                  onOpenSettings ? (
                    <Button size="small" variant="primary" onClick={onOpenSettings}>
                      {t("library.create.goSettings", "前往设置修改")}
                    </Button>
                  ) : undefined
                }
              />
            )}

            <div className="sp-form-row">
              <Field
                label={t("library.detail.fieldName", "工作区名称")}
                htmlFor={`${idPrefix}-name`}
                fieldId={`${idPrefix}-name`}
                required
                reserveMessageSlot
                error={nameError}
              >
                <input
                  id={`${idPrefix}-name`}
                  className="sp-input"
                  name="name"
                  value={name}
                  required
                  aria-invalid={nameError ? "true" : undefined}
                  disabled={busy}
                  placeholder="Website Redesign"
                  onChange={(event) => {
                    const val = event.target.value;
                    pageDraft.patchDraft({ name: val });
                    setNameEdited(Boolean(val.trim()));
                  }}
                />
              </Field>
              <ResourceIdField
                id={`${idPrefix}-id`}
                name="id"
                label={t("library.create.idLabel", "工作区 ID（可选）")}
                value={wsId}
                onChange={(nextId) => pageDraft.patchDraft({ wsId: nextId })}
                sourceName={name}
                fallbackPrefix="ws"
                existingIds={existingWorkspaceIds}
                required={false}
                disabled={busy}
                placeholder="my-workspace"
                hint={t("library.create.idHint", "仅小写字母、数字与连字符 -，留空或随名称自动生成")}
              />
            </div>

            <UserTagEditor
              itemKey="new-workspace"
              userTags={userTags}
              suggestions={allUserTags}
              hint={t(
                "library.ws.tagsHintUnified",
                "随底部「保存」一并落盘本机，同步出现在工作区选择器与项目组/多身份工作台，升级不覆盖、导出不外泄。",
              )}
              onChange={(nextTags) => pageDraft.patchDraft({ userTags: nextTags })}
            />
          </div>
        </ConfigSectionCard>

        <LockedPreviewGrid
          lockedLabel={t("library.pill.afterCreate", "创建后可配置")}
          items={[
            {
              id: "worktrees",
              title: t("library.create.locked1Title", "并行分支独立副本"),
              description: t(
                "library.create.locked1Desc",
                "为多位 AI 成员检出互不干扰的独立分支目录，支持快速克隆与一键启动终端或桌面端。",
              ),
            },
            {
              id: "cow-export",
              title: t("library.create.locked2Title", "缓存加速与安全导出"),
              description: t(
                "library.create.locked2Desc",
                "自定义依赖缓存复用目录与导出排除规则，始终自动隔离登录凭据与浏览器资料。",
              ),
            },
            ...(isHistorianFeatureEnabled()
              ? [
                  {
                    id: "historian",
                    title: t("library.create.locked3Title", "AI 知识库与三层文档"),
                    description: t(
                      "library.create.locked3Desc",
                      "从项目讨论与提交提炼结构化 Markdown 知识文档，按工作区/仓库/全局三层沉淀。",
                    ),
                  },
                ]
              : []),
          ]}
        />
        </>
        )}
      </form>

      <PageSaveBar
        mode="create"
        dirty={dirty}
        saving={busy}
        canSave={!busy && !exiting}
        validationIssues={validationIssues}
        changeToken={createMode === "existing" ? existingRootPath : pageDraft.changeToken}
        errorText={submitError}
        saveLabel={
          createMode === "existing"
            ? t("library.action.registerExisting", "登记工作区")
            : t("library.action.createWorkspace", "创建工作区")
        }
        cancelLabel={t("library.action.cancel", "取消")}
        onCancel={onCancel}
        onSave={() => void handleSubmit()}
      />
    </div>
  );
}
