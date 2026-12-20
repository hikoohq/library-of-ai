import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isHistorianFeatureEnabled, type WorkspaceTargetMode } from "@hikoo-core/ai-law-contracts";
import {
  ConfigSectionCard,
  CreateGuideBanner,
  DetailBar,
  Field,
  LockedPreviewGrid,
  PageSaveBar,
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
  validateHikooIdInput,
  type PageSaveValidationIssue,
  type WorkspaceTargetsInspectionState,
} from "@hikoo-core/ai-weaver-ui/react";
import { shouldIgnoreFormEsc, type DraftPreview } from "../draft-motion.js";
import { t } from "../i18n.js";
import { errorText } from "../library-types.js";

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
}) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const shellRef = useRef<HTMLDivElement | null>(null);

  const pageDraft = usePageDraftState(EMPTY_CREATE_DRAFT, {
    entityKey: "workspace-create",
    isEqual: sameCreateDraft,
  });
  const { targetPaths, targetMode, storageParentDir, wsId, name, userTags } = pageDraft.draft;
  const [targetInspection, setTargetInspection] = useState<WorkspaceTargetsInspectionState>({
    loading: false,
    result: null,
    error: null,
  });
  const [nameEdited, setNameEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const dirty = pageDraft.dirty;

  useEffect(() => {
    setSubmitError(null);
  }, [pageDraft.changeToken, targetInspection]);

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

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    const issues: PageSaveValidationIssue[] = [];
    const blockingMsg = getTargetsBlockingError(targetInspection, targetPaths.length);
    if (blockingMsg) {
      issues.push({
        fieldId: `${idPrefix}-targets`,
        label: t("library.create.targetsCard", "目标项目与工作区配置"),
        message: blockingMsg,
      });
    }
    if (!name.trim()) {
      issues.push({
        fieldId: `${idPrefix}-name`,
        label: t("library.detail.fieldName", "工作区名称"),
        message: t("library.create.nameRequired", "请填写工作区名称。"),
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
  }, [existingWorkspaceIds, idPrefix, locale, name, targetInspection, targetPaths.length, wsId]);

  useEffect(() => {
    if (shellRef.current) shellRef.current.inert = Boolean(exiting);
  }, [exiting]);

  const handleSubmit = async () => {
    if (!bridge || busy || exiting) return;
    setSubmitAttempted(true);
    setSubmitError(null);
    const blockingMsg = getTargetsBlockingError(targetInspection, targetPaths.length);
    if (blockingMsg) {
      setSubmitError(blockingMsg);
      toast.push({ tone: "error", text: blockingMsg });
      focusFormField(`${idPrefix}-targets`);
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      const msg = t("library.create.nameRequired", "请填写工作区名称。");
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
    try {
      const trimmedId = wsId.trim();
      const targets = buildWorkspaceCreateTargetsPayload(targetPaths);
      const { isDirectSingleInPlace } = resolveEffectiveTargetPreview(
        targetPaths,
        targetInspection.result,
        targetMode,
      );
      const effectiveStorageParentDir = !isDirectSingleInPlace ? storageParentDir.trim() : "";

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
      setSubmitError(msg);
      toast.push({ tone: "error", text: msg });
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
        title={t("library.create.title", "新建工作区")}
        subtitle={t(
          "library.create.subInverted",
          "选择目标项目目录（或留空建空白工作区），默认在托管目录创建零拷贝隔离副本，不改动原始代码目录。",
        )}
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
        <CreateGuideBanner>
          {isHistorianFeatureEnabled()
            ? t(
                "library.create.guideInverted",
                "先选择 1 个或多个目标项目/代码目录（也可留空直接创建空白工作区）。默认通过系统零拷贝在 Hikoo 托管目录创建隔离副本，安全保护原目录；创建后即可使用并行分支副本、安全导出与 AI 忆庭。",
              )
            : t(
                "library.create.guideNoHistorianInverted",
                "先选择 1 个或多个目标项目/代码目录（也可留空直接创建空白工作区）。默认通过系统零拷贝在 Hikoo 托管目录创建隔离副本，安全保护原目录；创建后即可使用并行分支副本与安全导出。",
              )}
        </CreateGuideBanner>

        <ConfigSectionCard
          dirty={dirty}
          title={t("library.create.targetsCard", "目标项目与工作区配置")}
          footHint={t("library.detail.footHint", "按 Esc 取消编辑，未保存改动会弹出确认。")}
        >
          <div className="library-config-form">
            <div data-field-id={`${idPrefix}-targets`}>
              <WorkspaceTargetsEditor
                id={`${idPrefix}-targets`}
                paths={targetPaths}
                onPathsChange={(next) => {
                  pageDraft.patchDraft({ targetPaths: next });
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
            </div>

            <div className="sp-form-row">
              <Field
                label={t("library.detail.fieldName", "工作区名称")}
                htmlFor={`${idPrefix}-name`}
                fieldId={`${idPrefix}-name`}
                required
                reserveMessageSlot
                error={submitAttempted && !name.trim() ? t("library.create.nameRequired", "请填写工作区名称。") : undefined}
              >
                <input
                  id={`${idPrefix}-name`}
                  className="sp-input"
                  name="name"
                  value={name}
                  required
                  aria-invalid={submitAttempted && !name.trim() ? "true" : undefined}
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
                    title: t("library.create.locked3Title", "AI 忆庭与三层知识库"),
                    description: t(
                      "library.create.locked3Desc",
                      "从项目讨论与提交提炼结构化 Markdown 知识文档，按工作区/仓库/全局三层沉淀。",
                    ),
                  },
                ]
              : []),
          ]}
        />
      </form>

      <PageSaveBar
        mode="create"
        dirty={dirty}
        saving={busy}
        canSave={!busy && !exiting}
        validationIssues={validationIssues}
        changeToken={pageDraft.changeToken}
        errorText={submitError}
        saveLabel={t("library.action.createWorkspace", "创建工作区")}
        cancelLabel={t("library.action.cancel", "取消")}
        onCancel={onCancel}
        onSave={() => void handleSubmit()}
      />
    </div>
  );
}
