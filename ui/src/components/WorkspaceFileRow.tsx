import { memo, useEffect, useRef, type CSSProperties, type RefObject } from "react";
import { StatusBadge } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import {
  formatByteSize,
  shortTime,
  type WorkspaceFileEntry,
  type WorkspaceRepoGitSummary,
} from "../library-types.js";
import {
  buildFileEntryRowClassName,
  getFileEntryIconHref,
  gitStatusTone,
  gitStatusTooltipSpec,
  hasFileEntryBadges,
  splitEntryPath,
} from "../workspace-files-model.js";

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

export interface WorkspaceFileRowActions {
  select: (entry: WorkspaceFileEntry) => void;
  toggleCheck: (relativePath: string, checked: boolean) => void;
  reveal: (relativePath?: string) => void;
  trash: (paths: string[]) => void;
}

interface WorkspaceFileRowProps {
  entry: WorkspaceFileEntry;
  depth: number;
  onlyChanged: boolean;
  batchMode: boolean;
  canReveal: boolean;
  isMac: boolean;
  isActive: boolean;
  isExpanded: boolean;
  checked: boolean;
  indeterminate: boolean;
  coveredByParent: boolean;
  /** Folder sizes of this level are still being computed. */
  sizePending: boolean;
  repoInfo?: WorkspaceRepoGitSummary;
  displayPath?: string;
  fullPath?: string;
  isExternal?: boolean;
  /** Only redraws the row when the language changes. */
  locale: string;
  /** Always the newest handlers; the ref itself never changes, so typing in the editor leaves the tree alone. */
  actions: RefObject<WorkspaceFileRowActions | null>;
}

export const WorkspaceFileRow = memo(function WorkspaceFileRow({
  entry,
  depth,
  onlyChanged,
  batchMode,
  canReveal,
  isMac,
  isActive,
  isExpanded,
  checked,
  indeterminate,
  coveredByParent,
  sizePending,
  repoInfo,
  displayPath,
  fullPath,
  isExternal = false,
  actions,
}: WorkspaceFileRowProps) {
  const isDir = entry.kind === "dir";
  const isDeleted = entry.gitStatus === "D";
  const resolvedDisplayPath = displayPath ?? entry.relativePath;
  const resolvedFullPath = fullPath ?? entry.relativePath;
  const checkDisabled = Boolean(entry.protected || isDeleted);
  const checkTitle = isDeleted
    ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
    : entry.protected
      ? t("library.files.badgeProtected", "受保护")
      : coveredByParent
        ? t("library.files.coveredByParentTip", "已随上级目录勾选，取消勾选将保留此项")
        : indeterminate
          ? t("library.files.partialSelectedTip", "已勾选部分子项，点击全选该目录")
          : undefined;
  const isPendingDirSize = isDir && entry.size === 0 && Boolean(entry.sizePartial);
  const displaySize = isDeleted
    ? ""
    : isPendingDirSize
      ? (sizePending ? t("library.files.sizeCalculating", "计算中…") : "")
      : formatByteSize(entry.size, entry.sizePartial);
  const { fileName, dirPath } = onlyChanged
    ? splitEntryPath(resolvedDisplayPath)
    : { fileName: entry.name, dirPath: "" };
  const hasBadges = hasFileEntryBadges(entry, onlyChanged, repoInfo, isExternal);
  const gitTipSpec = gitStatusTooltipSpec(entry.gitStatus);

  return (
    <div
      role="treeitem"
      aria-expanded={isDir ? isExpanded : undefined}
      aria-selected={batchMode ? checked : isActive}
      data-file-path={entry.relativePath}
      className={`${buildFileEntryRowClassName({
        batchMode,
        isActive,
        checked,
        coveredByParent,
        indeterminate,
        hidden: entry.hidden,
        protectedEntry: entry.protected,
        isDeleted,
      })}${onlyChanged ? " is-changed-row" : ""}`}
      style={{ "--file-depth": depth } as CSSProperties}
    >
      {batchMode && (
        <TriStateCheckbox
          checked={checked}
          indeterminate={indeterminate}
          covered={coveredByParent}
          disabled={checkDisabled}
          ariaLabel={resolvedDisplayPath}
          title={checkTitle}
          onChange={(nextChecked) => actions.current?.toggleCheck(entry.relativePath, nextChecked)}
        />
      )}

      <button
        type="button"
        className="library-file-main"
        onClick={() => actions.current?.select(entry)}
        title={resolvedFullPath}
      >
        {!onlyChanged && (
          <span className={`library-file-chevron-slot${isDir ? "" : " is-spacer"}`} aria-hidden="true">
            {isDir && (
              <svg className={`library-file-chevron${isExpanded ? " is-open" : ""}`}>
                <use href="#i-chevron-right" />
              </svg>
            )}
          </span>
        )}

        <span className="library-file-icon" aria-hidden="true">
          <svg className="icon">
            <use href={getFileEntryIconHref(entry)} />
          </svg>
        </span>

        <span className="library-file-label">
          {onlyChanged ? (
            <>
              <span className="library-file-changed-head">
                <span className="library-file-name">{fileName}</span>
                {hasBadges && (
                  <span className="library-file-badges">
                    {isExternal && (
                      <span className="library-file-tag library-file-tag--external">
                        {t("library.files.badgeExternalTarget", "外部目标")}
                      </span>
                    )}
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
                    {entry.changeReason === "recent" && !entry.gitStatus && (
                      <span className="library-file-tag">{t("library.files.badgeRecent", "最近")}</span>
                    )}
                  </span>
                )}
              </span>
              {dirPath && (
                <span className="library-file-dir sp-mono" title={dirPath}>
                  {dirPath}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="library-file-name-wrap">
                <span className="library-file-name">{fileName}</span>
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
                </span>
              )}
            </>
          )}
        </span>
      </button>

      <span className="library-file-size sp-mono" title={entry.mtime ? shortTime(entry.mtime) : undefined}>
        {displaySize || "—"}
      </span>

      {!batchMode && (
        <span className="library-file-row-actions">
          {canReveal && (
            <button
              type="button"
              className="library-file-icon-btn"
              disabled={isDeleted}
              title={
                isDeleted
                  ? t("library.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                  : entry.kind === "symlink"
                    ? isMac
                      ? t("shared.localMedia.revealParentFinder", "在访达中打开所在目录")
                      : t("shared.localMedia.revealParentFileManager", "在文件管理器中打开所在目录")
                    : isMac
                      ? t("shared.localMedia.revealFinder", "在访达中显示")
                      : t("shared.localMedia.revealFileManager", "在文件管理器中显示")
              }
              aria-label={`${
                entry.kind === "symlink"
                  ? isMac
                    ? t("shared.localMedia.revealParentFinder", "在访达中打开所在目录")
                    : t("shared.localMedia.revealParentFileManager", "在文件管理器中打开所在目录")
                  : isMac
                    ? t("shared.localMedia.revealFinder", "在访达中显示")
                    : t("shared.localMedia.revealFileManager", "在文件管理器中显示")
              } ${entry.name}`}
              onClick={() =>
                actions.current?.reveal(
                  entry.kind === "symlink"
                    ? splitEntryPath(entry.relativePath).dirPath || undefined
                    : entry.relativePath,
                )
              }
            >
              <svg className="icon"><use href="#i-external" /></svg>
            </button>
          )}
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
            onClick={() => actions.current?.trash([entry.relativePath])}
          >
            <svg className="icon"><use href="#i-trash" /></svg>
          </button>
        </span>
      )}
    </div>
  );
});
