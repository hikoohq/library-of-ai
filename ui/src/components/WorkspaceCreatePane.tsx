import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  resolveDefaultWorkspacesDir,
  type WorkspaceInspectTargetsResult,
  type WorkspaceTargetMode,
} from "@hikoo-core/ai-law-contracts";
import {
  AdvancedSection,
  Button,
  ConfigSectionCard,
  DetailBar,
  DirectoryPickerField,
  Field,
  Notice,
  PageSaveBar,
  PaperSegmented,
  ResourceIdField,
  UserTagEditor,
  WorkspaceTargetsEditor,
  buildWorkspaceCreateTargetsPayload,
  deriveWorkspaceNameFromTargets,
  focusFormField,
  getTargetsBlockingError,
  resolveEffectiveTargetPreview,
  resolvePendingTargetInput,
  shouldIgnoreFormEsc,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useUiPreferences,
  validateHikooIdInput,
  type AdvancedSummaryItem,
  type DraftPreview,
  type PageSaveValidationIssue,
  type WorkspaceTargetsInspectionState,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import { errorText, formatRegisterExistingError, getErrorDetailCode } from "../library-types.js";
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
  const [createAdvOpen, setCreateAdvOpen] = useState(false);
  const [nameEdited, setNameEdited] = useState(false);
  const [nameManuallyCleared, setNameManuallyCleared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [defaultDirError, setDefaultDirError] = useState<{ dir: string; reason: string } | null>(null);
  const submitSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
    };
  }, []);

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

  const pendingTargetResolution = useMemo(
    () =>
      createMode === "new"
        ? resolvePendingTargetInput(pendingTargetInput, targetPaths, {
            homeDir: bridge?.homeDir,
            platform: bridge?.platform,
          })
        : null,
    [bridge?.homeDir, bridge?.platform, createMode, pendingTargetInput, targetPaths],
  );
  const pendingTargetError = pendingTargetResolution?.error ?? null;
  const pendingEffectivePaths = useMemo(() => {
    if (createMode !== "new") return targetPaths;
    if (!pendingTargetResolution || pendingTargetResolution.error || pendingTargetResolution.duplicate) {
      return targetPaths;
    }
    return [...targetPaths, pendingTargetResolution.expanded];
  }, [createMode, pendingTargetResolution, targetPaths]);

  const pendingDerivedName = useMemo(() => {
    if (createMode !== "new" || name.trim() || nameEdited || nameManuallyCleared) return "";
    if (!pendingTargetResolution || pendingTargetResolution.error || pendingTargetResolution.duplicate) return "";
    return deriveWorkspaceNameFromTargets(pendingEffectivePaths, null, bridge?.platform);
  }, [bridge?.platform, createMode, name, nameEdited, nameManuallyCleared, pendingEffectivePaths, pendingTargetResolution]);

  const effectiveName = name.trim() || pendingDerivedName;

  const nameError = useMemo(() => {
    void locale;
    const issue = validateWorkspaceName(effectiveName);
    if (issue === "too_long") {
      return t("library.create.nameTooLong", "工作区名称不能超过 120 个字符。");
    }
    if (issue === "empty" && submitAttempted) {
      return t("library.create.nameRequired", "请填写工作区名称。");
    }
    return undefined;
  }, [effectiveName, locale, submitAttempted]);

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
    const stripTrail = (msg: string) => msg.replace(/[。.]$/, "");
    if (createMode === "existing") {
      const trimmed = existingRootPath.trim();
      if (!trimmed) {
        return [{
          fieldId: `${idPrefix}-existing-root`,
          label: t("library.create.existingPathLabel", "已有工作区目录"),
          message: stripTrail(t("library.create.existingPathRequired", "请选择已存在的工作区目录")),
        }];
      }
      if (!isAbsoluteFilesystemPath(trimmed)) {
        return [{
          fieldId: `${idPrefix}-existing-root`,
          label: t("library.create.existingPathLabel", "已有工作区目录"),
          message: stripTrail(t("library.create.existingPathAbsolute", "目录路径必须为绝对路径")),
        }];
      }
      return [];
    }
    const issues: PageSaveValidationIssue[] = [];
    if (pendingTargetError) {
      issues.push({
        fieldId: targetsFieldId,
        label: t("library.create.targetsCard", "目标项目与工作区配置"),
        message: stripTrail(pendingTargetError),
      });
    }
    const blockingMsg = getTargetsBlockingError(targetInspection, targetPaths.length);
    if (blockingMsg) {
      issues.push({
        fieldId: targetsFieldId,
        label: t("library.create.targetsCard", "目标项目与工作区配置"),
        message: stripTrail(blockingMsg),
      });
    }
    const nameIssue = validateWorkspaceName(effectiveName);
    if (nameIssue === "empty") {
      issues.push({
        fieldId: `${idPrefix}-name`,
        label: t("library.detail.fieldName", "工作区名称"),
        message: stripTrail(t("library.create.nameRequired", "请填写工作区名称")),
      });
    } else if (nameIssue === "too_long") {
      issues.push({
        fieldId: `${idPrefix}-name`,
        label: t("library.detail.fieldName", "工作区名称"),
        message: stripTrail(t("library.create.nameTooLong", "工作区名称不能超过 120 个字符")),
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
        message: stripTrail(idCheck.message),
        tabId: "advanced",
      });
    }
    return issues;
  }, [createMode, effectiveName, existingRootPath, existingWorkspaceIds, idPrefix, locale, pendingTargetError, submitAttempted, targetInspection, targetPaths.length, targetsFieldId, wsId]);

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
      const submitSeq = ++submitSeqRef.current;
      const isStale = () => !mountedRef.current || submitSeqRef.current !== submitSeq;
      const sourceRect = shellRef.current?.getBoundingClientRect() ?? null;
      try {
        const result = await bridge.invoke<{ id: string; rootPath: string }>("workspaces.registerExisting", {
          rootPath: trimmedPath,
        });
        if (isStale()) return;
        onDirtyChange(false);
        await onCreated({
          id: result.id,
          title: pathBasename(result.rootPath) || result.id,
          meta: result.rootPath,
          rootPath: result.rootPath,
          sourceRect,
        });
      } catch (err) {
        if (isStale()) return;
        const msg = formatRegisterExistingError(err);
        setSubmitError(msg);
        toast.push({ tone: "error", text: msg });
      } finally {
        if (mountedRef.current && submitSeqRef.current === submitSeq) setBusy(false);
      }
      return;
    }
    let effectiveInspection = targetInspection.result;
    const pendingRes = pendingTargetResolution;
    if (pendingRes?.error) {
      setSubmitError(pendingRes.error);
      toast.push({ tone: "error", text: pendingRes.error });
      focusFormField(targetsFieldId);
      return;
    }
    const addedPending = Boolean(pendingRes && !pendingRes.duplicate);
    const effectivePaths = pendingEffectivePaths;
    if (pendingRes?.duplicate) {
      setPendingTargetInput("");
    }

    if (!addedPending) {
      const blockingMsg = getTargetsBlockingError(targetInspection, effectivePaths.length);
      if (blockingMsg) {
        setSubmitError(blockingMsg);
        toast.push({ tone: "error", text: blockingMsg });
        focusFormField(targetsFieldId);
        return;
      }
    }

    const derivedName = pendingDerivedName;
    const trimmedName = effectiveName.trim();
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
      setCreateAdvOpen(true);
      setSubmitError(idCheck.message);
      toast.push({ tone: "error", text: idCheck.message });
      window.setTimeout(() => focusFormField(`${idPrefix}-id`), 0);
      return;
    }

    setBusy(true);
    const submitSeq = ++submitSeqRef.current;
    const isStale = () => !mountedRef.current || submitSeqRef.current !== submitSeq;
    const commitPendingIntoDraft = () => {
      if (!addedPending) return;
      pageDraft.patchDraft({
        targetPaths: effectivePaths,
        ...(derivedName ? { name: derivedName } : {}),
      });
      setPendingTargetInput("");
    };
    const sourceRect = shellRef.current?.getBoundingClientRect() ?? null;
    let effectiveStorageParentDir = "";
    try {
      if (addedPending) {
        const customStorage = storageParentDir.trim();
        const inspected = await bridge.invoke<WorkspaceInspectTargetsResult>("workspaces.inspectTargets", {
          paths: [...effectivePaths],
          mode: targetMode,
          ...(customStorage ? { storageParentDir: customStorage } : {}),
        });
        if (isStale()) return;
        const validInspect =
          Boolean(inspected) &&
          typeof inspected === "object" &&
          Array.isArray(inspected.normalizedTargets) &&
          Array.isArray(inspected.errors) &&
          Array.isArray(inspected.warnings);
        if (!validInspect) {
          const invalidMsg = t("library.create.invalidInspect", "无法校验目标目录状态，请稍后重试。");
          commitPendingIntoDraft();
          setTargetInspection({ loading: false, result: null, error: invalidMsg });
          setSubmitError(invalidMsg);
          toast.push({ tone: "error", text: invalidMsg });
          focusFormField(targetsFieldId);
          return;
        }
        const nextInspectState: WorkspaceTargetsInspectionState = {
          loading: false,
          result: inspected,
          error: null,
        };
        const blockingMsg = getTargetsBlockingError(nextInspectState, effectivePaths.length);
        if (blockingMsg) {
          commitPendingIntoDraft();
          setTargetInspection(nextInspectState);
          setSubmitError(blockingMsg);
          toast.push({ tone: "error", text: blockingMsg });
          focusFormField(targetsFieldId);
          return;
        }
        effectiveInspection = inspected;
      }

      const trimmedId = wsId.trim();
      const targets = buildWorkspaceCreateTargetsPayload(effectivePaths);
      const { isDirectSingleInPlace } = resolveEffectiveTargetPreview(
        effectivePaths,
        effectiveInspection,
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
      if (isStale()) return;
      if (addedPending) setPendingTargetInput("");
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
      if (isStale()) return;
      commitPendingIntoDraft();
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
      if (mountedRef.current && submitSeqRef.current === submitSeq) setBusy(false);
    }
  };

  const createAdvSummary: AdvancedSummaryItem[] = [
    ...(wsId.trim() ? [{ key: "id", label: t("library.adv.sum.customId", "自定 ID") }] : []),
    ...(userTags.length > 0 ? [{ key: "tags", label: t("library.adv.sum.tags", "标签 {count}", { count: userTags.length }) }] : []),
  ];
  const createAdvHasError = validationIssues.some((issue) => issue.tabId === "advanced");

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
        actions={
          <PaperSegmented<"new" | "existing">
            size="small"
            ariaLabel={t("library.create.title", "新建工作区")}
            value={createMode}
            disabled={busy || exiting}
            onChange={(next) => {
              if (busy || exiting) return;
              submitSeqRef.current += 1;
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
        <ConfigSectionCard
          dirty={dirty}
          title={t("library.create.targetsCard", "目标项目与工作区配置")}
        >
          <div className="library-config-form">
            <div data-field-id={targetsFieldId}>
              <WorkspaceTargetsEditor
                id={targetsFieldId}
                paths={targetPaths}
                onPathsChange={(next) => {
                  pageDraft.patchDraft(
                    next.length === 0
                      ? { targetPaths: next, targetMode: "isolated-copy" }
                      : { targetPaths: next },
                  );
                }}
                inputValue={pendingTargetInput}
                onInputValueChange={setPendingTargetInput}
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
                  if (!nameEdited && !nameManuallyCleared && suggested) {
                    pageDraft.patchDraft({ name: suggested });
                  }
                }}
                disabled={busy}
              />
              {pendingTargetError && (
                <Notice tone="error" text={pendingTargetError} />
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
                placeholder={t("library.create.namePh", "例如：官网改版")}
                onChange={(event) => {
                  const val = event.target.value;
                  pageDraft.patchDraft({ name: val });
                  const hasVal = Boolean(val.trim());
                  setNameEdited(hasVal);
                  setNameManuallyCleared(!hasVal);
                }}
              />
            </Field>
          </div>
        </ConfigSectionCard>

        <AdvancedSection
          id="ws-create-advanced"
          title={t("library.adv.createMore", "自定义 ID 与标签")}
          summaryItems={createAdvSummary}
          open={createAdvOpen}
          onOpenChange={setCreateAdvOpen}
          hasError={createAdvHasError}
        >
          <div className="library-config-form">
            <ResourceIdField
              id={`${idPrefix}-id`}
              name="id"
              label={t("library.create.idLabelShort", "工作区 ID")}
              value={wsId}
              onChange={(nextId) => pageDraft.patchDraft({ wsId: nextId })}
              sourceName={name}
              fallbackPrefix="ws"
              existingIds={existingWorkspaceIds}
              required={false}
              disabled={busy}
              placeholder="my-workspace"
              hint=""
            />

            <UserTagEditor
              itemKey="new-workspace"
              userTags={userTags}
              suggestions={allUserTags}
              onChange={(nextTags) => pageDraft.patchDraft({ userTags: nextTags })}
            />
          </div>
        </AdvancedSection>
        </>
        )}
      </form>

      <PageSaveBar
        mode="create"
        dirty={dirty}
        saving={busy}
        canSave={!busy && !exiting}
        validationIssues={validationIssues}
        onValidationBlocked={() => setSubmitAttempted(true)}
        onSwitchTab={(tabId) => {
          if (tabId === "advanced") setCreateAdvOpen(true);
        }}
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
