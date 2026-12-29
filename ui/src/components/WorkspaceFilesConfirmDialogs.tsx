import { ConfirmDialog } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import type { WorkspaceDirtyGitConfirmation, WorkspaceFileEntry } from "../library-types.js";
import { findEntryByPath, type DirectoryListingMeta } from "../../../src/workspace-files-selection.js";
import type { ConfirmTargetDisplay } from "../workspace-files-model.js";

export interface PendingTrashState {
  paths: string[];
  dirtyConfirm?: WorkspaceDirtyGitConfirmation;
  filterScoped?: boolean;
}

export interface PendingDiscardAction {
  fileName: string;
  run: () => void;
}

function renderSourceTag(isExternal: boolean, hasExternalTargets: boolean) {
  if (!hasExternalTargets && !isExternal) return null;
  return (
    <span className={`library-confirm-source-tag${isExternal ? " is-external" : ""}`}>
      {isExternal
        ? t("library.files.badgeExternalTarget", "外部目标")
        : t("library.files.sectionWorkspaceRoot", "本工作区")}
    </span>
  );
}

function renderConfirmPathList(
  paths: readonly string[],
  selectionCtx: {
    dirEntries: Record<string, WorkspaceFileEntry[]>;
    dirMeta: Record<string, DirectoryListingMeta>;
    showHidden: boolean;
    onlyChanged: boolean;
  },
  describeTarget?: (relativePath: string) => ConfirmTargetDisplay,
  hasExternalTargets = false,
) {
  return (
    <span className="library-confirm-path-list sp-mono" role="list">
      {paths.slice(0, 8).map((p) => {
        const isDir = findEntryByPath(p, selectionCtx)?.kind === "dir";
        const target = describeTarget ? describeTarget(p) : { isExternal: false, primaryPath: p };
        const label = isDir ? `${target.primaryPath}/` : target.primaryPath;
        const fullLabel = target.fullPath ? (isDir ? `${target.fullPath}/` : target.fullPath) : undefined;
        return (
          <span key={p} className="library-confirm-path-item" role="listitem">
            <span className="library-confirm-path-main">
              {renderSourceTag(target.isExternal, hasExternalTargets)}
              <span>{label}</span>
            </span>
            {fullLabel && <span className="library-confirm-path-full">{fullLabel}</span>}
          </span>
        );
      })}
      {paths.length > 8 && <span role="listitem">+{paths.length - 8} …</span>}
    </span>
  );
}

export function WorkspaceFilesConfirmDialogs({
  pendingDiscard,
  pendingTrash,
  trashing,
  selectionCtx,
  describeTarget,
  hasExternalTargets = false,
  onCancelDiscard,
  onConfirmDiscard,
  onCancelTrash,
  onConfirmTrash,
}: {
  pendingDiscard: PendingDiscardAction | null;
  pendingTrash: PendingTrashState | null;
  trashing: boolean;
  selectionCtx: {
    dirEntries: Record<string, WorkspaceFileEntry[]>;
    dirMeta: Record<string, DirectoryListingMeta>;
    showHidden: boolean;
    onlyChanged: boolean;
  };
  describeTarget?: (relativePath: string) => ConfirmTargetDisplay;
  hasExternalTargets?: boolean;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
  onCancelTrash: () => void;
  onConfirmTrash: () => void;
}) {
  return (
    <>
      <ConfirmDialog
        open={Boolean(pendingDiscard)}
        title={t("library.files.discardConfirmTitle", "放弃「{name}」的未保存改动？", {
          name: pendingDiscard?.fileName ?? "",
        })}
        text={t("library.files.discardConfirmText", "继续切换将丢失当前未保存的编辑内容，确定放弃吗？")}
        confirmLabel={t("library.action.discardLeave", "放弃并离开")}
        cancelLabel={t("library.action.cancel", "取消")}
        danger
        onCancel={onCancelDiscard}
        onConfirm={onConfirmDiscard}
      />

      <ConfirmDialog
        open={Boolean(pendingTrash)}
        title={
          pendingTrash?.dirtyConfirm
            ? t("library.files.dirtyTrashTitle", "检测到未提交或未推送的 Git 改动")
            : t("library.files.trashConfirmTitle", "将 {count} 项移入系统废纸篓？", {
                count: pendingTrash?.paths.length ?? 0,
              })
        }
        text={
          pendingTrash?.dirtyConfirm ? (
            <span className="library-confirm-risk-box">
              <span className="library-confirm-risk-lead">
                {t(
                  "library.files.dirtyTrashLead",
                  "以下 Git 仓库存在尚未保存或推送到远端的内容，仍要移入系统废纸篓吗？",
                )}
              </span>
              <span className="library-confirm-risk-list" role="list">
                {pendingTrash.dirtyConfirm.dirtyRepos.map((repo) => {
                  const target = describeTarget
                    ? describeTarget(repo.relativePath)
                    : { isExternal: false, primaryPath: repo.relativePath };
                  return (
                    <span key={repo.relativePath} className="library-confirm-risk-item" role="listitem">
                      <span className="library-confirm-risk-repo">
                        {renderSourceTag(target.isExternal, hasExternalTargets)}
                        <span className="sp-mono">{target.primaryPath}</span>
                        {repo.branch && <span className="library-confirm-risk-branch sp-mono">{repo.branch}</span>}
                      </span>
                      {target.fullPath && (
                        <span className="library-confirm-path-full sp-mono">{target.fullPath}</span>
                      )}
                      <span className="library-confirm-risk-stats">
                        {repo.dirtyCount > 0 && (
                          <span>
                            {t("library.cleanup.riskDirtyDetail", "{dirty} 处未提交改动", {
                              dirty: repo.dirtyCount,
                            })}
                          </span>
                        )}
                        {repo.unpushedCount > 0 && (
                          <span>
                            {t("library.cleanup.riskUnpushedDetail", "{unpushed} 个未推送提交", {
                              unpushed: repo.unpushedCount,
                            })}
                          </span>
                        )}
                        {repo.hasStash && (
                          <span>{t("library.cleanup.riskHasStash", "存在未清理的 Git Stash 暂存")}</span>
                        )}
                        {repo.gitStatusUnknown ? (
                          <span>{t("library.files.repoGitUnknown", "Git 状态未知")}</span>
                        ) : (
                          !repo.hasUpstream && (
                            <span>{t("library.cleanup.riskNoUpstream", "未关联远程 upstream 分支")}</span>
                          )
                        )}
                      </span>
                      {repo.sampleFiles && repo.sampleFiles.length > 0 && (
                        <span className="library-confirm-risk-samples sp-mono">
                          {repo.sampleFiles.slice(0, 5).join(", ")}
                        </span>
                      )}
                    </span>
                  );
                })}
              </span>
              {pendingTrash.paths.length > 0 &&
                renderConfirmPathList(pendingTrash.paths, selectionCtx, describeTarget, hasExternalTargets)}
            </span>
          ) : (
            <span className="library-confirm-paths">
              <span className="library-confirm-risk-lead">
                {t("library.files.trashConfirmBody", "所选内容将安全移入系统废纸篓，必要时可在系统废纸篓中恢复。")}
              </span>
              {pendingTrash &&
                renderConfirmPathList(pendingTrash.paths, selectionCtx, describeTarget, hasExternalTargets)}
            </span>
          )
        }
        confirmLabel={
          pendingTrash?.dirtyConfirm
            ? t("library.files.dirtyTrashAction", "确认移入废纸篓")
            : t("library.files.trashConfirmAction", "移入废纸篓")
        }
        cancelLabel={t("library.action.cancel", "取消")}
        danger
        busy={trashing}
        onCancel={() => {
          if (!trashing) onCancelTrash();
        }}
        onConfirm={onConfirmTrash}
      />
    </>
  );
}
