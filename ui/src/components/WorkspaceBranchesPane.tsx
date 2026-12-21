import { memo, useEffect, useMemo, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  ConfigSectionCard,
  EmptyState,
  FactList,
  StatusBadge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import {
  cowPolicyLabel,
  libraryErrorOverrides,
  type Tree,
  type WorkspaceDetailData,
  type WorkspaceExternalWorktree,
} from "../library-types.js";

export interface WorkspaceBranchesPaneProps {
  detail: WorkspaceDetailData;
  externWorktrees?: readonly WorkspaceExternalWorktree[];
  /** True while the async workspace inspection (external worktrees) is still loading. */
  externLoading?: boolean;
  externError?: string;
  onGoRebindRoot?: () => void;
  onGoOverviewRepos?: () => void;
  onRefresh: () => void;
  onBranch: () => void;
  onWorktree: () => void;
  onClone: () => void;
  onLaunchWorktree: (workspaceId: string, workspaceName: string, tree: Tree) => void;
  onRemoveWorktree: (workspaceId: string, memberId: string, repoId: string, subagent?: boolean) => void;
  onOpenRelay?: (workspaceId: string) => void;
}

type TreeStateFilter = "all" | "clean" | "dirty";

const isSubagentWorktree = (tree: Tree) => tree.origin === "subagent" || tree.memberId.startsWith("subagent-");
const treeKey = (tree: Tree) => `${tree.memberId}/${tree.repoId}`;

export const WorkspaceBranchesPane = memo(function WorkspaceBranchesPane({
  detail,
  externWorktrees = [],
  externLoading = false,
  externError,
  onGoRebindRoot,
  onGoOverviewRepos,
  onRefresh,
  onBranch,
  onWorktree,
  onClone,
  onLaunchWorktree,
  onRemoveWorktree,
  onOpenRelay,
}: WorkspaceBranchesPaneProps) {
  useUiLocale();
  const [stateFilter, setStateFilter] = useState<TreeStateFilter>("all");
  const [query, setQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [externOpen, setExternOpen] = useState(false);

  useEffect(() => {
    setExternOpen(false);
  }, [detail.id]);

  const worktrees = detail.worktrees ?? [];
  const hasRepos = !detail.rootMissing && detail.workspace.repos.length > 0;
  const dirtyCount = useMemo(() => worktrees.filter((tr) => tr.changes.length > 0).length, [worktrees]);
  const cleanCount = worktrees.length - dirtyCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return worktrees.filter((tree) => {
      if (stateFilter === "dirty" && tree.changes.length === 0) return false;
      if (stateFilter === "clean" && tree.changes.length > 0) return false;
      if (!q) return true;
      const originLabel = isSubagentWorktree(tree) ? "subagent" : "member";
      return `${tree.memberId} ${tree.repoId} ${tree.branch} ${tree.path} ${originLabel}`.toLowerCase().includes(q);
    });
  }, [query, stateFilter, worktrees]);

  if (detail.rootMissing) {
    const missingText = t(
      "library.detail.rootMissingView",
      "原目录不存在或无法访问（{path}），可在「概览与清理」原地重绑至已迁移目录，或直接「移除失效登记」（不删本机文件）。",
      { path: detail.rootPath },
    );
    return (
      <ActionableErrorNotice
        error={{
          code: "FAILED_PRECONDITION",
          message: detail.rootError || missingText,
          details: { code: "LOCATION_REMOVED", path: detail.rootPath },
        }}
        title={t("library.detail.rootMissingTitle", "工作区根目录异常")}
        overrides={{ ...libraryErrorOverrides(), LOCATION_REMOVED: missingText }}
        onPickDirectory={onGoRebindRoot}
      />
    );
  }

  return (
    <ConfigSectionCard
      title={t("library.branches.listTitle", "成员工作树与零拷贝副本")}
      subtitle={t("library.branches.subtabSub", "当前工作区 CoW 策略：{policy} · 为成员拉出独立 Git worktree 或对大资料执行零拷贝。", {
        policy: cowPolicyLabel(detail.workspace.cowPolicy),
      })}
      count={worktrees.length}
      actions={
        <>
          <Button
            size="small"
            disabled={!hasRepos}
            title={!hasRepos ? t("library.branches.needRepoTip", "请先在「概览与清理」登记至少一个 Git 仓库") : undefined}
            onClick={onBranch}
          >
            {t("library.action.createBranch", "创建分支")}
          </Button>
          <Button
            size="small"
            variant="primary"
            disabled={!hasRepos}
            title={!hasRepos ? t("library.branches.needRepoTip", "请先在「概览与清理」登记至少一个 Git 仓库") : undefined}
            onClick={onWorktree}
          >
            {t("library.action.createWorktree", "新建 worktree")}
          </Button>
          <Button size="small" onClick={onClone}>
            {t("library.action.cloneCow", "大资料零拷贝…")}
          </Button>
          <Button size="small" variant="quiet" onClick={onRefresh}>
            {t("library.action.refresh", "刷新")}
          </Button>
        </>
      }
    >
      <div className="library-branches-subtab" data-branches-pane="">
        {worktrees.length > 0 && (
          <div className="library-history-toolbar">
            <div className="library-history-filters" role="group" aria-label={t("library.filter.state", "状态")}>
              {(
                [
                  { id: "all", label: t("library.history.filterAll", "全部"), count: worktrees.length },
                  { id: "clean", label: t("library.filter.clean", "干净"), count: cleanCount },
                  { id: "dirty", label: t("library.filter.dirty", "有未提交改动"), count: dirtyCount },
                ] as const
              ).map((chip) => {
                const selected = stateFilter === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    className={`library-filter-pill${selected ? " is-active" : ""}`}
                    aria-pressed={selected}
                    onClick={() => setStateFilter(chip.id)}
                  >
                    <span>{chip.label}</span>
                    <span className="library-filter-pill-count">{chip.count}</span>
                  </button>
                );
              })}
            </div>
            <input
              type="search"
              className="sp-input library-history-search"
              value={query}
              placeholder={t("library.branches.searchPh", "搜索成员、仓库或分支…")}
              aria-label={t("library.branches.searchPh", "搜索成员、仓库或分支…")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}

        {filtered.length === 0 ? (
          externLoading && worktrees.length === 0 ? (
            <EmptyState
              center
              loading
              loadingText={t("library.branches.loadingWorktrees", "正在读取成员工作树…")}
            />
          ) : (
          <EmptyState
            center
            title={
              worktrees.length > 0
                ? t("library.branches.emptyMatch", "没有匹配的 worktree")
                : t("library.branches.emptyNone", "暂无成员工作树")
            }
            text={
              detail.workspace.repos.length === 0
                ? t(
                    "library.branches.emptyNoReposSubtab",
                    "该工作区尚未登记 Git 仓库，请先在「概览与清理」添加仓库；大资料目录可直接点击右上角「大资料零拷贝…」。",
                  )
                : worktrees.length > 0
                  ? t("library.ws.emptyMatchText", "试试调整筛选条件或清空搜索词。")
                  : t(
                      "library.branches.emptyHint",
                      "点击右上角「新建 worktree」为成员检出隔离分支，系统会按当前 CoW 策略优先写时复制。",
                    )
            }
            actions={
              worktrees.length > 0 ? (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    setStateFilter("all");
                    setQuery("");
                  }}
                >
                  {t("library.action.resetFilter", "重置筛选")}
                </Button>
              ) : hasRepos ? (
                <Button size="small" variant="primary" onClick={onWorktree}>
                  {t("library.action.createWorktree", "新建 worktree")}
                </Button>
              ) : onGoOverviewRepos ? (
                <Button size="small" variant="primary" onClick={onGoOverviewRepos}>
                  {t("library.branches.goAddRepo", "前往「概览与清理」添加仓库")}
                </Button>
              ) : undefined
            }
          />
          )
        ) : (
          <div className="library-worktree-list" role="list" aria-label={t("library.branches.listAria", "成员工作树列表")}>
            {filtered.map((tree) => {
              const key = treeKey(tree);
              const subagent = isSubagentWorktree(tree);
              const expanded = expandedKey === key;
              return (
                <article key={key} role="listitem" className="library-worktree-card">
                  <div className="library-worktree-head">
                    <div className="library-worktree-ident">
                      <strong className="library-worktree-title" title={`${tree.memberId} / ${tree.repoId}`}>
                        {tree.memberId} / {tree.repoId}
                      </strong>
                      <span className="library-history-meta-pill sp-mono" title={tree.branch}>
                        {tree.branch}
                      </span>
                      {subagent && (
                        <StatusBadge tone="idle">{t("library.filter.subagent", "多身份子 Agent")}</StatusBadge>
                      )}
                      {tree.changes.length > 0 ? (
                        <StatusBadge tone="waiting">
                          {t("library.pill.dirtyTree", "{count} 处未提交改动", { count: tree.changes.length })}
                        </StatusBadge>
                      ) : (
                        <StatusBadge tone="ok">{t("library.filter.clean", "干净")}</StatusBadge>
                      )}
                    </div>
                    <div className="library-worktree-actions">
                      <Button
                        size="small"
                        variant="primary"
                        data-action="launch-worktree"
                        onClick={() => onLaunchWorktree(detail.id, detail.name, tree)}
                      >
                        {t("library.action.launch", "启动…")}
                      </Button>
                      {subagent && onOpenRelay && (
                        <Button size="small" onClick={() => onOpenRelay(detail.id)}>
                          {t("library.action.openRelay", "前往接力工作台")}
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => setExpandedKey(expanded ? null : key)}
                      >
                        {expanded
                          ? t("library.history.collapseDetail", "收起详情")
                          : t("library.branches.inspectPath", "详情")}
                      </Button>
                      <Button
                        size="small"
                        variant="danger"
                        onClick={() => onRemoveWorktree(detail.id, tree.memberId, tree.repoId, subagent)}
                      >
                        {t("library.action.removeWorktree", "移除工作树")}
                      </Button>
                    </div>
                  </div>

                  <div className="library-worktree-path sp-mono" title={tree.path}>
                    {tree.path}
                  </div>

                  {tree.changes.length > 0 && (
                    <div className="library-entries-chips">
                      {tree.changes.slice(0, expanded ? tree.changes.length : 6).map((file) => (
                        <span className="library-entry-chip" key={file}>
                          {file}
                        </span>
                      ))}
                      {!expanded && tree.changes.length > 6 && (
                        <button
                          type="button"
                          className="library-entry-chip library-entry-chip--more"
                          onClick={() => setExpandedKey(key)}
                        >
                          +{tree.changes.length - 6}
                        </button>
                      )}
                    </div>
                  )}

                  {expanded && (
                    <div className="library-history-detail">
                      <FactList
                        items={[
                          {
                            label: t("library.branches.factMember", "成员 / 来源"),
                            value: `${tree.memberId} · ${
                              subagent
                                ? t("library.filter.subagent", "多身份子 Agent")
                                : t("library.filter.member", "项目组成员")
                            }`,
                          },
                          { label: t("library.branches.factRepo", "所属仓库"), value: tree.repoId, mono: true },
                          { label: t("library.branches.factBranch", "当前分支"), value: tree.branch, mono: true },
                          { label: t("library.branches.factPath", "工作树目录"), value: tree.path, mono: true },
                          { label: t("library.detail.propCow", "CoW 策略"), value: cowPolicyLabel(detail.workspace.cowPolicy) },
                        ]}
                      />
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {externLoading && worktrees.length > 0 && (
          <div className="library-extern-worktrees" role="status" aria-busy="true" data-loading="true">
            <span className="sp-skeleton-line is-mid" aria-hidden="true" />
            <span className="sp-meta">{t("library.branches.loadingWorktrees", "正在读取成员工作树…")}</span>
          </div>
        )}

        {!externLoading && externError && externWorktrees.length === 0 && (
          <p className="sp-meta" role="status">{t("library.branches.externLoadFailed", "关联仓库工作树读取失败，可点击「刷新」重试。")}</p>
        )}

        {externWorktrees.length > 0 && (
          <div className="library-extern-worktrees" data-extern-worktrees="">
            <button
              type="button"
              className="library-extern-toggle"
              aria-expanded={externOpen}
              onClick={() => setExternOpen((prev) => !prev)}
            >
              <span className="library-extern-toggle-main">
                <svg
                  className={`library-disclosure-chevron${externOpen ? " is-open" : ""}`}
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M4 6l4 4 4-4" vectorEffect="non-scaling-stroke" />
                </svg>
                <span className="library-extern-title">
                  {t("library.branches.externTitle", "关联仓库外部孤儿 Worktree")}
                </span>
                <span className="library-filter-pill-count">{externWorktrees.length}</span>
              </span>
              <span className="library-extern-readonly-tag">
                {t("library.branches.externReadOnly", "只读 · 不自动删除")}
              </span>
            </button>

            {externOpen && (
              <div className="library-disclosure-panel library-extern-body">
                <p className="library-extern-hint">
                  {t(
                    "library.branches.externHint",
                    "以下 worktree 位于当前工作区外且不属于其他已登记工作区，此处仅只读提示路径，工作区绝不会擅自删除外部目录。",
                  )}
                </p>
                <div className="library-extern-list" role="list">
                  {externWorktrees.map((item) => (
                    <div key={`${item.repoId}:${item.path}`} role="listitem" className="library-extern-row">
                      <div className="library-extern-row-meta">
                        <span className="library-extern-repo sp-mono" title={item.repoId}>
                          {item.repoId}
                        </span>
                        {item.branch && (
                          <span className="library-history-meta-pill sp-mono" title={item.branch}>
                            {item.branch}
                          </span>
                        )}
                      </div>
                      <div className="library-extern-path sp-mono" title={item.path}>
                        {item.path}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </ConfigSectionCard>
  );
});
