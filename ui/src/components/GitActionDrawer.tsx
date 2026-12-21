import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  LightDialog,
  Field,
  Notice,
  PaperSelect,
  ResourceIdField,
  focusFormField,
  resolveReadableName,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
  type PaperSelectOption,
} from "@hikoo-core/ai-weaver-ui/react";

const RESERVED_MEMBER_IDS = ["user", "system", "secretary"] as const;
import { t } from "../i18n.js";
import {
  cowPolicyLabel,
  errorText,
  parsePathList,
  type BranchesListResult,
  type WorkspaceDetailData,
  type WorktreeCreateResult,
  type WorktreeLaunchTree,
} from "../library-types.js";
import { validateCloneRelativePath, validateGitBranchName } from "../library-validation.js";

export function GitActionDrawer({
  open,
  openSeq,
  worktree,
  detail,
  onClose,
  onSwitchToCreateBranch,
  onDone,
}: {
  open: boolean;
  openSeq: number;
  worktree: boolean;
  detail?: WorkspaceDetailData;
  onClose: () => void;
  onSwitchToCreateBranch?: () => void;
  onDone: (workspaceId: string, wasWorktree: boolean, result?: WorktreeCreateResult, createdTree?: WorktreeLaunchTree) => void;
}) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const branchesSeqRef = useRef(0);
  const [repoId, setRepoId] = useState("");
  const [memberId, setMemberId] = useState("");
  const [branch, setBranch] = useState("");
  const [from, setFrom] = useState("");
  const [clonePathsText, setClonePathsText] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [checkedOutBranches, setCheckedOutBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [manualBranch, setManualBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRepoId(detail?.workspace.repos[0]?.id ?? "");
    setMemberId("");
    setBranch("");
    setFrom("");
    setClonePathsText((detail?.workspace.defaultClonePaths ?? []).join(", "));
    setBranches([]);
    setCheckedOutBranches([]);
    setManualBranch(false);
    setSubmitAttempted(false);
    setBusy(false);
    // Reset only on drawer open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openSeq]);

  useEffect(() => {
    if (!open || !worktree || !bridge || !detail?.id || !repoId) {
      branchesSeqRef.current += 1;
      setBranches([]);
      setCheckedOutBranches([]);
      setLoadingBranches(false);
      return;
    }
    const seq = ++branchesSeqRef.current;
    setBranches([]);
    setCheckedOutBranches([]);
    setBranch("");
    setLoadingBranches(true);
    void bridge
      .invoke<BranchesListResult>("branches.list", { workspaceId: detail.id, repoId })
      .then((res) => {
        if (seq !== branchesSeqRef.current) return;
        const list = Array.isArray(res?.branches) ? res.branches : [];
        const occupied = Array.isArray(res?.checkedOutBranches)
          ? res.checkedOutBranches
          : res?.currentBranch
            ? [res.currentBranch]
            : [];
        const occupiedSet = new Set(occupied);
        const available = list.filter((name) => !occupiedSet.has(name));
        setBranches(list);
        setCheckedOutBranches(occupied);
        const preferred =
          (res.defaultBranch && available.includes(res.defaultBranch) ? res.defaultBranch : undefined) ??
          available[0] ??
          "";
        setBranch(preferred);
      })
      .catch(() => {
        if (seq === branchesSeqRef.current) {
          setBranches([]);
          setCheckedOutBranches([]);
        }
      })
      .finally(() => {
        if (seq === branchesSeqRef.current) setLoadingBranches(false);
      });
  }, [bridge, detail?.id, open, repoId, worktree]);

  const repoOptions = useMemo<PaperSelectOption[]>(
    () =>
      (detail?.workspace.repos ?? []).map((r) => ({
        value: r.id,
        label: resolveReadableName((r as { name?: string }).name, r.path),
        description: r.path,
      })),
    [detail?.workspace.repos],
  );

  const checkedOutSet = useMemo(() => new Set(checkedOutBranches), [checkedOutBranches]);
  const availableBranchCount = useMemo(
    () => branches.filter((name) => !checkedOutSet.has(name)).length,
    [branches, checkedOutSet],
  );
  const allBranchesOccupied = !loadingBranches && branches.length > 0 && availableBranchCount === 0;

  const branchOptions = useMemo<PaperSelectOption[]>(
    () =>
      branches.map((name) => {
        const occupied = checkedOutSet.has(name);
        return {
          value: name,
          label: occupied ? `${name}${t("library.git.occupiedSuffix", "（已被检出）")}` : name,
          disabled: occupied,
        };
      }),
    [branches, checkedOutSet, locale],
  );

  const memberSuggestions = useMemo(() => {
    const ids = new Set<string>();
    if (detail?.group?.leadMemberId) ids.add(detail.group.leadMemberId);
    for (const wt of detail?.worktrees ?? []) ids.add(wt.memberId);
    return [...ids];
  }, [detail?.group?.leadMemberId, detail?.worktrees]);

  const worktreeSubmitBlocked =
    worktree && (!branch.trim() || (!manualBranch && checkedOutSet.has(branch.trim())));

  const branchValidationError = useMemo(() => {
    void locale;
    if (worktree) {
      return submitAttempted && !branch.trim()
        ? t("library.git.branchRequired", "请选择或填写检出分支。")
        : undefined;
    }
    const issue = validateGitBranchName(branch);
    if (issue === "empty") {
      return submitAttempted ? t("library.git.newBranchRequired", "请填写新分支名称。") : undefined;
    }
    if (issue === "invalid") {
      return t(
        "library.git.invalidBranchName",
        "Git 分支名称不合法：不能包含空格、「..」、「@{」或特殊符号，也不能以「-」/「/」/「.」开头或结尾。",
      );
    }
    return undefined;
  }, [branch, locale, submitAttempted, worktree]);

  const clonePathsValidationError = useMemo(() => {
    void locale;
    if (!worktree) return undefined;
    const list = parsePathList(clonePathsText);
    for (const item of list) {
      const issue = validateCloneRelativePath(item);
      if (issue) {
        return t(
          "library.git.invalidClonePath",
          "缓存目录「{path}」无效：必须是工作区内相对路径，且不能包含「..」或指向 .hikoo / .git。",
          { path: item },
        );
      }
    }
    return undefined;
  }, [clonePathsText, locale, worktree]);

  const handleSubmit = async () => {
    if (!bridge || !detail || busy || worktreeSubmitBlocked) return;
    setSubmitAttempted(true);
    const trimmedBranch = branch.trim();
    if (worktree) {
      const idCheck = validateHikooIdInput(memberId, {
        required: true,
        reservedIds: RESERVED_MEMBER_IDS,
      });
      if (!idCheck.valid) {
        toast.push({ tone: "error", text: idCheck.message });
        focusFormField(`${idPrefix}-member`);
        return;
      }
      if (clonePathsValidationError) {
        toast.push({ tone: "error", text: clonePathsValidationError });
        focusFormField(`${idPrefix}-clone-paths`);
        return;
      }
    }
    if (!trimmedBranch) {
      toast.push({
        tone: "error",
        text: worktree
          ? t("library.git.branchRequired", "请选择或填写检出分支。")
          : t("library.git.newBranchRequired", "请填写新分支名称。"),
      });
      focusFormField(`${idPrefix}-branch`);
      return;
    }
    if (!worktree && validateGitBranchName(trimmedBranch) === "invalid") {
      const msg = t(
        "library.git.invalidBranchName",
        "Git 分支名称不合法：不能包含空格、「..」、「@{」或特殊符号，也不能以「-」/「/」/「.」开头或结尾。",
      );
      toast.push({ tone: "error", text: msg });
      focusFormField(`${idPrefix}-branch`);
      return;
    }
    const targetWorkspaceId = detail.id;
    setBusy(true);
    try {
      const trimmedFrom = from.trim();
      const clonePaths = parsePathList(clonePathsText);
      const res = await bridge.invoke<WorktreeCreateResult | undefined>(
        worktree ? "worktrees.create" : "branches.create",
        {
          workspaceId: targetWorkspaceId,
          repoId,
          ...(worktree
            ? {
                memberId: memberId.trim(),
                branch: trimmedBranch,
                ...(clonePaths.length ? { clonePaths } : {}),
              }
            : { name: trimmedBranch, ...(trimmedFrom ? { from: trimmedFrom } : {}) }),
        },
      );
      const createdTree: WorktreeLaunchTree | undefined =
        worktree && res
          ? {
              memberId: memberId.trim(),
              repoId,
              branch: trimmedBranch,
              path: res.path,
            }
          : undefined;
      onDone(targetWorkspaceId, worktree, worktree ? res : undefined, createdTree);
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const defaultClonePathsText = (detail?.workspace.defaultClonePaths ?? []).join(", ");
  const hasDraft = worktree
    ? Boolean(memberId.trim() || (manualBranch && branch.trim()) || clonePathsText !== defaultClonePathsText)
    : Boolean(branch.trim() || from.trim());

  return (
    <LightDialog
      open={open && Boolean(detail)}
      onClose={onClose}
      size="sm"
      busy={busy}
      closeOnBackdrop={!hasDraft}
      eyebrow={detail ? t("library.git.eyebrow", "{name} · Git 操作", { name: detail.name }) : undefined}
      title={worktree ? t("library.git.titleWorktree", "新建成员 worktree") : t("library.git.titleBranch", "创建 Git 分支")}
      footer={
        <>
          <Button size="small" disabled={busy} onClick={onClose}>
            {t("library.action.cancel", "取消")}
          </Button>
          <Button size="small" variant="primary" type="submit" form="git-drawer-form" busy={busy} disabled={busy || worktreeSubmitBlocked}>
            {t("library.git.create", "创建")}
          </Button>
        </>
      }
    >
      <div className="library-drawer-form">
        <form
          className="sp-form"
          id="git-drawer-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          {worktree && detail && (
            <Notice
              tone="info"
              text={
                detail.workspace.cowPolicy === "copy"
                  ? t(
                      "library.git.cowCopyNotice",
                      "当前工作区 CoW 策略：{policy}。本次将使用标准 Git 检出与标准复制。",
                      { policy: cowPolicyLabel(detail.workspace.cowPolicy) },
                    )
                  : t(
                      "library.git.cowAutoNotice",
                      "当前工作区 CoW 策略：{policy}。已跟踪源码优先写时复制零拷贝，不支持时自动降级。",
                      { policy: cowPolicyLabel(detail.workspace.cowPolicy) },
                    )
              }
            />
          )}
          <Field label={t("library.git.targetRepo", "目标仓库")} htmlFor={`${idPrefix}-repo`} required>
            <PaperSelect
              label={t("library.git.targetRepo", "目标仓库")}
              hideLabel
              options={repoOptions}
              values={repoId ? [repoId] : []}
              allowEmpty={false}
              onChange={(vals) => {
                if (vals[0]) setRepoId(vals[0]);
              }}
            />
          </Field>
          {worktree ? (
            <>
              <div className="sp-form-row">
                <div className="sp-field">
                  <ResourceIdField
                    id={`${idPrefix}-member`}
                    name="memberId"
                    label={t("library.git.memberId", "成员 ID")}
                    value={memberId}
                    onChange={setMemberId}
                    required
                    reservedIds={RESERVED_MEMBER_IDS}
                    showEmptyError={submitAttempted}
                    resetKey={`${openSeq}:${detail?.id ?? ""}`}
                    placeholder={t("library.git.memberPh", "例如 author")}
                  />
                  {memberSuggestions.length > 0 && (
                    <div className="paper-chips">
                      {memberSuggestions.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className="paper-chip"
                          aria-pressed={memberId === id}
                          onClick={() => setMemberId(id)}
                        >
                          {id}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <Field
                  label={t("library.git.checkoutBranch", "检出已有分支")}
                  htmlFor={`${idPrefix}-branch`}
                  required
                  reserveMessageSlot
                  error={
                    submitAttempted && !branch.trim()
                      ? t("library.git.branchRequired", "请选择或填写检出分支。")
                      : undefined
                  }
                  hint={
                    branchOptions.length > 0
                      ? manualBranch
                        ? t("library.git.hintManual", "已切换为手填分支名。")
                        : allBranchesOccupied
                          ? t("library.git.hintAllOccupied", "当前所有本地分支均已被工作树检出，请先创建新分支。")
                          : t("library.git.hintLoaded", "已按所选仓库实时读取本地分支，已占用分支已置灰标注。")
                      : loadingBranches
                        ? t("library.git.hintLoading", "正在读取仓库本地分支…")
                        : undefined
                  }
                >
                  {!manualBranch && branchOptions.length > 0 ? (
                    <PaperSelect
                      label={t("library.git.checkoutBranch", "检出已有分支")}
                      hideLabel
                      allowEmpty={false}
                      options={branchOptions}
                      values={branch ? [branch] : []}
                      placeholder={
                        loadingBranches
                          ? t("library.git.phLoading", "正在读取分支…")
                          : allBranchesOccupied
                            ? t("library.git.phAllOccupied", "暂无未检出分支，请先创建分支")
                            : t("library.git.phChooseBranch", "选择本地可用分支")
                      }
                      onChange={(vals) => {
                        if (vals[0] && !checkedOutSet.has(vals[0])) setBranch(vals[0]);
                      }}
                    />
                  ) : (
                    <input
                      id={`${idPrefix}-branch`}
                      className="sp-input sp-input--mono"
                      name="branch"
                      value={branch}
                      required
                      placeholder={t("library.git.phBranch", "例如 feature/home")}
                      onChange={(e) => setBranch(e.target.value)}
                    />
                  )}
                  {!manualBranch && allBranchesOccupied && (
                    <Notice
                      tone="info"
                      text={t("library.git.allOccupiedNotice", "所有本地分支均已被工作树占用，Git 不允许重复检出同一分支，请先创建新分支。")}
                      actions={
                        onSwitchToCreateBranch ? (
                          <Button size="small" onClick={onSwitchToCreateBranch}>
                            {t("library.git.switchCreateBranch", "去创建分支")}
                          </Button>
                        ) : undefined
                      }
                    />
                  )}
                  {branchOptions.length > 0 && (
                    <div className="library-branch-mode-toggle">
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => setManualBranch((v) => !v)}
                      >
                        {manualBranch
                          ? t("library.git.pickExisting", "从已有分支选择")
                          : t("library.git.enterManually", "改为手填分支名")}
                      </Button>
                    </div>
                  )}
                </Field>
              </div>
              <Field
                label={t("library.git.clonePaths", "零拷贝同步缓存目录（可选）")}
                htmlFor={`${idPrefix}-clone-paths`}
                reserveMessageSlot
                error={clonePathsValidationError}
                hint={t("library.git.clonePathsHint", "已自动预填工作区默认缓存目录；可按需微调未跟踪构建缓存（逗号分隔，如 node_modules, .venv）。")}
              >
                <input
                  id={`${idPrefix}-clone-paths`}
                  className="sp-input sp-input--mono"
                  name="clonePaths"
                  value={clonePathsText}
                  aria-invalid={clonePathsValidationError ? "true" : undefined}
                  placeholder={t("library.git.clonePathsPh", "例如 node_modules, .venv")}
                  onChange={(e) => setClonePathsText(e.target.value)}
                />
              </Field>
            </>
          ) : (
            <div className="sp-form-row">
              <Field
                label={t("library.git.newBranchName", "新分支名称")}
                htmlFor={`${idPrefix}-branch`}
                required
                reserveMessageSlot
                error={branchValidationError}
              >
                <input
                  id={`${idPrefix}-branch`}
                  className="sp-input sp-input--mono"
                  name="branch"
                  value={branch}
                  required
                  aria-invalid={branchValidationError ? "true" : undefined}
                  placeholder={t("library.git.phBranch", "例如 feature/home")}
                  onChange={(event) => setBranch(event.target.value)}
                />
              </Field>
              <Field label={t("library.git.startRef", "起点分支或提交（可选）")} htmlFor={`${idPrefix}-from`}>
                <input
                  id={`${idPrefix}-from`}
                  className="sp-input sp-input--mono"
                  name="from"
                  value={from}
                  placeholder={t("library.git.startRefPh", "留空沿用默认分支")}
                  onChange={(event) => setFrom(event.target.value)}
                />
              </Field>
            </div>
          )}
        </form>
      </div>
    </LightDialog>
  );
}
