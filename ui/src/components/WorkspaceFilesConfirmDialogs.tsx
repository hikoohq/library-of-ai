import { ConfirmDialog } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import type { WorkspaceDirtyGitConfirmation } from "../library-types.js";
import { findEntryByPath, type DirectoryListingMeta } from "../../../src/workspace-files-selection.js";
import type { WorkspaceFileEntry } from "../library-types.js";

export interface PendingTrashState {
  paths: string[];
  dirtyConfirm?: WorkspaceDirtyGitConfirmation;
  filterScoped?: boolean;
}

export interface PendingDiscardAction {
  fileName: string;
  run: () => void;
}

function renderConfirmPathList(
  paths: readonly string[],
  selectionCtx: {
    dirEntries: Record<string, WorkspaceFileEntry[]>;
    dirMeta: Record<string, DirectoryListingMeta>;
    showHidden: boolean;
    onlyChanged: boolean;
  },
  formatPath?: (relativePath: string) => string,
) {
  return (
    <ul className="library-confirm-path-list sp-mono">
      {paths.slice(0, 8).map((p) => {
        const isDir = findEntryByPath(p, selectionCtx)?.kind === "dir";
        const label = formatPath ? formatPath(p) : p;
        return <li key={p}>{isDir ? `${label}/` : label}</li>;
      })}
      {paths.length > 8 && <li>+{paths.length - 8} …</li>}
    </ul>
  );
}

export function WorkspaceFilesConfirmDialogs({
  pendingDiscard,
  pendingTrash,
  trashing,
  selectionCtx,
  formatPath,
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
  formatPath?: (relativePath: string) => string;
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
            <div className="library-confirm-risk-box">
              <p className="library-confirm-risk-lead">
                {t(
                  "library.files.dirtyTrashLead",
                  "以下 Git 仓库存在尚未保存或推送到远端的内容，仍要移入系统废纸篓吗？",
                )}
              </p>
              <ul className="library-confirm-risk-list">
                {pendingTrash.dirtyConfirm.dirtyRepos.map((repo) => (
                  <li key={repo.relativePath} className="library-confirm-risk-item">
                    <div className="library-confirm-risk-repo">
                      <span className="sp-mono">{formatPath ? formatPath(repo.relativePath) : repo.relativePath}</span>
                      {repo.branch && <span className="library-confirm-risk-branch sp-mono">{repo.branch}</span>}
                    </div>
                    <div className="library-confirm-risk-stats">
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
                    </div>
                    {repo.sampleFiles && repo.sampleFiles.length > 0 && (
                      <div className="library-confirm-risk-samples sp-mono">
                        {repo.sampleFiles.slice(0, 5).join(", ")}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {pendingTrash.paths.length > 0 && renderConfirmPathList(pendingTrash.paths, selectionCtx, formatPath)}
            </div>
          ) : (
            <div className="library-confirm-paths">
              <p>{t("library.files.trashConfirmBody", "所选内容将安全移入系统废纸篓，必要时可在系统废纸篓中恢复。")}</p>
              {pendingTrash && renderConfirmPathList(pendingTrash.paths, selectionCtx, formatPath)}
            </div>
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
