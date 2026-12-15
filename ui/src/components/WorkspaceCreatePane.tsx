import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isHistorianFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  CardSaveBar,
  ConfigSectionCard,
  CreateGuideBanner,
  DetailBar,
  DirectoryPickerField,
  Field,
  LockedPreviewGrid,
  Notice,
  SaveBoundaryPill,
  UserTagEditor,
  WorkspaceRootDirField,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { shouldIgnoreFormEsc, type DraftPreview } from "../draft-motion.js";
import { t } from "../i18n.js";
import { errorText } from "../library-types.js";

interface RepoDraftRow {
  uid: number;
  id: string;
  path: string;
  defaultBranch: string;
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
  onBack,
  onCancel,
  onDirtyChange,
  onPreviewChange,
  onCreated,
}: {
  exiting?: boolean;
  allUserTags?: readonly string[];
  existingRootPaths?: readonly string[];
  onBack?: () => void;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onPreviewChange: (preview: DraftPreview) => void;
  onCreated: (meta: WorkspaceCreatedMeta) => Promise<void> | void;
}) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const shellRef = useRef<HTMLDivElement | null>(null);
  const nextUidRef = useRef(1);

  const [wsId, setWsId] = useState("");
  const [name, setName] = useState("");
  const [rootAutoMode, setRootAutoMode] = useState(true);
  const [rootPath, setRootPath] = useState("");
  const [userTags, setUserTags] = useState<string[]>([]);
  const [repos, setRepos] = useState<RepoDraftRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = useMemo(
    () =>
      Boolean(
        wsId.trim() ||
          name.trim() ||
          (!rootAutoMode && rootPath.trim()) ||
          userTags.length > 0 ||
          repos.length > 0,
      ),
    [name, repos.length, rootAutoMode, rootPath, userTags.length, wsId],
  );

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  useEffect(() => {
    const title = name.trim() || t("library.ws.untitled", "未命名工作区");
    const idLabel = wsId.trim() || t("library.ws.autoId", "自动生成 ID");
    onPreviewChange({
      title,
      meta: `${idLabel} · ${t("library.ws.reposCount", "{count} 仓", { count: repos.length })}`,
    });
  }, [locale, name, onPreviewChange, repos.length, wsId]);

  const addRepo = () => {
    setRepos((prev) => [...prev, { uid: nextUidRef.current++, id: "", path: "", defaultBranch: "" }]);
  };

  const updateRepo = (uid: number, patch: Partial<RepoDraftRow>) => {
    setRepos((prev) => prev.map((row) => (row.uid === uid ? { ...row, ...patch } : row)));
  };

  const removeRepo = (uid: number) => {
    setRepos((prev) => prev.filter((row) => row.uid !== uid));
  };

  const handleSubmit = async () => {
    if (!bridge || busy) return;
    setBusy(true);
    setError(null);
    const sourceRect = shellRef.current?.getBoundingClientRect() ?? null;
    try {
      const trimmedName = name.trim();
      const trimmedId = wsId.trim();
      const normalizedRepos = repos.map((row) => {
        const defaultBranch = row.defaultBranch.trim();
        return {
          id: row.id.trim(),
          path: row.path.trim(),
          ...(defaultBranch ? { defaultBranch } : {}),
        };
      });
      const explicitRoot = rootAutoMode ? "" : rootPath.trim();
      const result = await bridge.invoke<{ id: string; rootPath?: string }>("workspaces.create", {
        ...(trimmedId ? { id: trimmedId } : {}),
        name: trimmedName,
        ...(explicitRoot ? { rootPath: explicitRoot } : {}),
        repos: normalizedRepos,
        ...(userTags.length ? { tags: userTags } : {}),
      });
      onDirtyChange(false);
      await onCreated({
        id: result.id,
        title: trimmedName || result.id,
        meta: `${result.id} · ${t("library.ws.reposCount", "{count} 仓", { count: normalizedRepos.length })}`,
        ...(result.rootPath ? { rootPath: result.rootPath } : {}),
        sourceRect,
      });
    } catch (err) {
      setError(errorText(err));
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
        subtitle={t("library.create.sub", "原始 Git 仓库保持原位，仅在工作区根目录写入声明式登记。")}
        onBack={onBack}
        actions={
          <>
            <SaveBoundaryPill state="pending" />
            <Button size="small" disabled={busy} onClick={onCancel}>
              {t("library.action.cancel", "取消")}
            </Button>
            <Button size="small" variant="primary" busy={busy} data-action="submit-create-workspace" onClick={() => void handleSubmit()}>
              {t("library.action.createWorkspace", "创建工作区")}
            </Button>
          </>
        }
      />

      <form
        className="spc-panel library-detail-cards library-create-form"
        id="workspace-inline-create-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <CreateGuideBanner>
          {isHistorianFeatureEnabled()
            ? t("library.create.guide", "选择工作区根目录并可顺手挂载代码仓库（保留原有代码文件，仅在根目录写入 .hikoo 登记信息）；创建后即可使用并行分支副本、安全导出与 AI 忆庭。")
            : t("library.create.guideNoHistorian", "选择工作区根目录并可顺手挂载代码仓库（保留原有代码文件，仅在根目录写入 .hikoo 登记信息）；创建后即可使用并行分支副本与安全导出。")}
        </CreateGuideBanner>

        <ConfigSectionCard
          dirty={dirty}
          title={t("library.detail.basicCard", "基础与根目录配置")}
          badge={<SaveBoundaryPill state="pending" />}
        >
          <div className="library-config-form">
            <div className="sp-form-row">
              <Field label={t("library.detail.fieldName", "工作区名称")} htmlFor={`${idPrefix}-name`} required>
                <input
                  id={`${idPrefix}-name`}
                  className="sp-input"
                  name="name"
                  value={name}
                  required
                  placeholder="Website Redesign"
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field
                label={t("library.create.idLabel", "工作区 ID（可选）")}
                htmlFor={`${idPrefix}-id`}
                hint={t("library.create.idHint", "留空时由名称自动生成")}
              >
                <input
                  id={`${idPrefix}-id`}
                  className="sp-input sp-input--mono"
                  name="id"
                  value={wsId}
                  placeholder="my-workspace"
                  onChange={(event) => setWsId(event.target.value)}
                />
              </Field>
            </div>

            <div className="sp-field">
              <WorkspaceRootDirField
                id={`${idPrefix}-root`}
                label={t("library.create.rootLabel", "工作区根目录")}
                autoMode={rootAutoMode}
                manualPath={rootPath}
                nameOrIdSeed={wsId.trim() || name.trim()}
                existingPaths={existingRootPaths}
                title={t("library.create.rootTitle", "选择工作区根目录")}
                chooseLabel={t("library.action.chooseDir", "选择目录…")}
                autoHint={t(
                  "library.create.rootAutoHint",
                  "将自动在默认工作区目录下新建子目录（可在「设置 → 常规与对话」自定义）；也可随时点击「选择目录…」指定其他路径。",
                )}
                manualHint={t(
                  "library.create.rootManualHint",
                  "已指定自定义目录；清空或点击「使用默认目录」可恢复自动推导。",
                )}
                disabled={busy}
                onManualChange={(nextPath) => {
                  setRootAutoMode(false);
                  setRootPath(nextPath);
                }}
                onUseDefault={() => {
                  setRootAutoMode(true);
                  setRootPath("");
                }}
              />
            </div>

            <UserTagEditor
              itemKey="new-workspace"
              userTags={userTags}
              suggestions={allUserTags}
              hint={t("library.ws.tagsHint", "仅本机生效，同步出现在工作区选择器与项目组/多身份工作台，升级不覆盖、导出不外泄。")}
              onChange={setUserTags}
            />
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          dirty={dirty}
          title={t("library.detail.reposCard", "登记 Git 仓库")}
          subtitle={t("library.create.reposSub", "可先创建空工作区，稍后再补充 Git 仓库。")}
          count={repos.length}
          actions={
            <Button size="small" data-action="add-repo" onClick={addRepo}>
              {t("library.action.addRepo", "添加仓库")}
            </Button>
          }
          footHint={t("library.detail.footHint", "按 Esc 取消编辑，未保存改动会弹出确认。")}
          footActions={
            <CardSaveBar
              mode="create"
              dirty={dirty}
              saving={busy}
              saveLabel={t("library.action.createWorkspace", "创建工作区")}
              cancelLabel={t("library.action.cancel", "取消")}
              onCancel={onCancel}
              onSave={() => void handleSubmit()}
            />
          }
        >
          <div className="library-repo-list">
            {repos.length === 0 ? (
              <p className="sp-meta" style={{ margin: 0 }}>
                {t("library.create.reposEmpty", "可稍后在详情页添加，也可点击右上角「添加仓库」立即关联。")}
              </p>
            ) : (
              repos.map((row, idx) => (
                <div className="library-repo-card" data-repo-row="" key={row.uid}>
                  <div className="library-repo-head">
                    <span className="library-repo-title">{row.id || `Repo #${idx + 1}`}</span>
                    <Button
                      size="small"
                      variant="quiet"
                      className="sp-button--danger"
                      onClick={() => removeRepo(row.uid)}
                    >
                      {t("library.action.remove", "移除")}
                    </Button>
                  </div>
                  <div className="sp-form-row">
                    <Field label={t("library.detail.colRepoId", "仓库 ID")} required>
                      <input
                        className="sp-input sp-input--mono"
                        name="repoId"
                        value={row.id}
                        placeholder="web / api"
                        onChange={(event) => updateRepo(row.uid, { id: event.target.value })}
                      />
                    </Field>
                    <Field label={t("library.detail.repoBranchOpt", "默认分支（可选）")}>
                      <input
                        className="sp-input sp-input--mono"
                        name="defaultBranch"
                        value={row.defaultBranch}
                        placeholder="HEAD"
                        onChange={(event) => updateRepo(row.uid, { defaultBranch: event.target.value })}
                      />
                    </Field>
                  </div>
                  <Field label={t("library.detail.repoPathReq", "原始 Git 仓库目录")} required>
                    <DirectoryPickerField
                      value={row.path}
                      title={t("library.detail.repoPathReq", "原始 Git 仓库目录")}
                      placeholder="/path/to/git-repo"
                      chooseLabel={t("library.action.chooseDir", "选择目录…")}
                      onChange={(chosen) => updateRepo(row.uid, { path: chosen })}
                    />
                  </Field>
                </div>
              ))
            )}
          </div>
        </ConfigSectionCard>

        {error && (
          <div role="alert">
            <Notice tone="error" text={error} />
          </div>
        )}

        <LockedPreviewGrid
          lockedLabel={t("library.pill.afterCreate", "创建后可配置")}
          items={[
            {
              id: "worktrees",
              title: t("library.create.locked1Title", "并行分支独立副本"),
              description: t("library.create.locked1Desc", "为多位 AI 成员检出互不干扰的独立分支目录，支持快速克隆与一键启动终端或桌面端。"),
            },
            {
              id: "cow-export",
              title: t("library.create.locked2Title", "缓存加速与安全导出"),
              description: t("library.create.locked2Desc", "自定义依赖缓存复用目录与导出排除规则，始终自动隔离登录凭据与浏览器资料。"),
            },
            ...(isHistorianFeatureEnabled()
              ? [
                  {
                    id: "historian",
                    title: t("library.create.locked3Title", "AI 忆庭与三层知识库"),
                    description: t("library.create.locked3Desc", "从项目讨论与提交提炼结构化 Markdown 知识文档，按工作区/仓库/全局三层沉淀。"),
                  },
                ]
              : []),
          ]}
        />
      </form>
    </div>
  );
}
